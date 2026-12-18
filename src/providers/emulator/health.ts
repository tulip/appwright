import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import { logger } from '../../logger';
import { emulatorPortFromUdid } from '../slots';
import { emulatorLaunchArgs, getEmulatorPath, isDeviceListed, waitForBootCompleted } from './boot';

const execFileAsync = promisify(execFile);

export const PROBE_TIMEOUT_MS = 15 * 1000;
const ADB_COMMAND_TIMEOUT_MS = 30 * 1000;
const SERVER_RESTART_WAIT_MS = 15 * 1000;
const KILL_TIMEOUT_MS = 45 * 1000;
const POLL_INTERVAL_MS = 1000;
const PROBE_TOKEN = 'appwright-adb-ok';

export type AndroidRecoveryOptions = {
  avd?: string;
  emulatorArgs?: string[];
  readOnly?: boolean;
};

export async function probeAndroidDevice(
  udid: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('adb', ['-s', udid, 'shell', 'echo', PROBE_TOKEN], {
      timeout: timeoutMs,
    });
    return stdout.trim() === PROBE_TOKEN;
  } catch {
    return false;
  }
}

export async function findOnlyAndroidSerial(): Promise<string | undefined> {
  const serials = await listAndroidSerials();
  return serials.length === 1 ? serials[0] : undefined;
}

async function listAndroidSerials(): Promise<string[]> {
  const { stdout } = await execFileAsync('adb', ['devices'], { timeout: ADB_COMMAND_TIMEOUT_MS });
  return stdout
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((serial): serial is string => !!serial);
}

export async function ensureAndroidDeviceResponsive(
  udid: string,
  options: AndroidRecoveryOptions = {},
): Promise<void> {
  if (await probeAndroidDevice(udid)) {
    return;
  }

  logger.warn(
    `Device "${udid}" did not answer adb shell within ${PROBE_TIMEOUT_MS / 1000} s; ` +
      'reconnecting adb to it.',
  );
  await runAdbQuietly(['-s', udid, 'reconnect']);
  await runAdbQuietly(['-s', udid, 'wait-for-device']);
  if (await probeAndroidDevice(udid)) {
    logger.log(`Device "${udid}" answers adb shell again after adb reconnect.`);
    return;
  }

  if (isEmulatorUdid(udid)) {
    await saveConsoleScreenshot(udid);
  }

  if (await restartAdbServer(udid)) {
    logger.log(`Device "${udid}" answers adb shell again after restarting the adb server.`);
    return;
  }

  if (!isEmulatorUdid(udid)) {
    throw new Error(
      `Device "${udid}" does not answer adb shell, even after adb reconnect. Appwright only ` +
        'restarts emulators; reconnect or reboot this device.',
    );
  }

  await restartAndroidEmulator(udid, options);
  if (!(await probeAndroidDevice(udid))) {
    throw new Error(`Emulator "${udid}" was restarted but still does not answer adb shell.`);
  }
  logger.log(`Emulator "${udid}" was restarted and answers adb shell.`);
}

export async function restartAndroidEmulator(
  udid: string,
  options: AndroidRecoveryOptions = {},
): Promise<void> {
  const port = emulatorPortFromUdid(udid);
  const avd = options.avd ?? (await readAvdName(udid));
  if (!avd) {
    throw new Error(
      `Emulator "${udid}" does not answer adb shell, and its console did not say which AVD it ` +
        'runs, so it cannot be restarted. Set `avd` on its `device.devices` entry.',
    );
  }

  logger.warn(`Restarting emulator "${udid}" (AVD "${avd}"): it stopped answering adb shell.`);
  await runAdbQuietly(['-s', udid, 'emu', 'kill']);
  if (!(await waitUntilUnlisted(udid, KILL_TIMEOUT_MS))) {
    throw new Error(
      `Emulator "${udid}" was still listed by adb ${KILL_TIMEOUT_MS / 1000} s after ` +
        '`adb emu kill`, so it cannot be restarted. Stop it by hand.',
    );
  }

  const args = emulatorLaunchArgs(avd, port, options.readOnly ?? false, options.emulatorArgs);
  const logPath = path.join(os.tmpdir(), `appwright-${udid}.log`);
  const logFd = fs.openSync(logPath, 'a');
  let child;
  try {
    child = spawn(getEmulatorPath(), args, { detached: true, stdio: ['ignore', logFd, logFd] });
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();
  logger.log(`Booting emulator "${udid}" again: emulator ${args.join(' ')} (log: ${logPath})`);

  const exited = new Promise<never>((_, reject) => {
    child.once('error', (error) => {
      reject(new Error(`Failed to restart emulator "${udid}": ${error.message}`));
    });
    child.once('exit', (code, signal) => {
      reject(
        new Error(
          `Restarted emulator "${udid}" exited before boot completed (code ${code}, signal ` +
            `${signal}); see ${logPath}.`,
        ),
      );
    });
  });
  exited.catch(() => {});

  try {
    await Promise.race([waitForBootCompleted(udid), exited]);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    throw error;
  }
  child.removeAllListeners();
  logger.log(`Emulator "${udid}" booted again.`);
}

async function saveConsoleScreenshot(udid: string): Promise<void> {
  const dir = path.join(os.tmpdir(), `appwright-${udid}-screenshots`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    await execFileAsync('adb', ['-s', udid, 'emu', 'screenrecord', 'screenshot', dir], {
      timeout: ADB_COMMAND_TIMEOUT_MS,
    });
    logger.log(`Saved a screenshot of "${udid}" from its emulator console in ${dir}.`);
  } catch (error) {
    logger.warn(
      `Could not take a screenshot of "${udid}" from its emulator console: ` +
        (error as Error).message,
    );
  }
}

async function restartAdbServer(udid: string): Promise<boolean> {
  const serials = await listAndroidSerials().catch(() => [udid]);
  const others = serials.filter((serial) => serial !== udid);
  if (others.length > 0) {
    logger.warn(
      `Not restarting the adb server for "${udid}": it would also disconnect ` +
        `${others.join(', ')}.`,
    );
    return false;
  }

  logger.warn(
    `Restarting the adb server for "${udid}"; this drops its adb forward and reverse rules.`,
  );
  await runAdbQuietly(['kill-server']);
  await runAdbQuietly(['start-server']);
  await runAdbQuietly(['-s', udid, 'wait-for-device'], SERVER_RESTART_WAIT_MS);
  return probeAndroidDevice(udid);
}

export async function readAvdName(udid: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('adb', ['-s', udid, 'emu', 'avd', 'name'], {
      timeout: ADB_COMMAND_TIMEOUT_MS,
    });
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && line !== 'OK');
  } catch (error) {
    logger.warn(`Could not read the AVD name of "${udid}": ${(error as Error).message}`);
    return undefined;
  }
}

function isEmulatorUdid(udid: string): boolean {
  return /^emulator-\d+$/.test(udid);
}

async function runAdbQuietly(args: string[], timeoutMs = ADB_COMMAND_TIMEOUT_MS): Promise<void> {
  try {
    await execFileAsync('adb', args, { timeout: timeoutMs });
  } catch (error) {
    logger.warn(`adb ${args.join(' ')} failed: ${(error as Error).message}`);
  }
}

async function waitUntilUnlisted(udid: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const listed = await isDeviceListed(udid).catch(() => true);
    if (!listed) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}
