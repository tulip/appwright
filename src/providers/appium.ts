import { ChildProcess, exec, execFile, spawn } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import { promisify } from 'util';

import { logger } from '../logger';
import { errorMessage, getLatestBuildToolsVersions } from '../utils';

const execPromise = promisify(exec);
const execFilePromise = promisify(execFile);

// ---------------------------------------------------------------------------
// Shared Appium server lifecycle (one server per run, started in globalSetup).
// ---------------------------------------------------------------------------

const APPIUM_READY_MARKER = 'Appium REST http interface listener started';
const APPIUM_STARTUP_TIMEOUT_MS = 60_000;
const APPIUM_STOP_GRACE_MS = 5_000;
/** Address Appium listens on by default; the free-port probe must bind the same one. */
const APPIUM_BIND_ADDRESS = '0.0.0.0';

/** Thrown when the Appium server could not bind its port because another process holds it. */
export class AppiumPortInUseError extends Error {
  constructor(public readonly port: number) {
    super(`Port ${port} is already in use. Stop the process listening on it before running tests.`);
    this.name = 'AppiumPortInUseError';
  }
}

/**
 * Folder of the first `node_modules/appium` found walking up from `from`, checked on disk.
 * Deliberately not `require.resolve`: with `paths` it also searches Node's global folders
 * (`NODE_PATH`, `~/.node_modules`, …) before the next path, and it throws instead of moving on
 * when a package's `exports` map hides `package.json`.
 */
export function findAppiumPackage(
  from: string,
  exists: (file: string) => boolean = existsSync,
): string | undefined {
  let dir = path.resolve(from);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'appium');
    if (exists(path.join(candidate, 'package.json'))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** The CLI entry (`bin.appium`, else `index.js`) of the Appium package in `packageDir`. */
function appiumBinOf(packageDir: string): string {
  const { bin } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
    bin?: string | Record<string, string>;
  };
  const entry = typeof bin === 'string' ? bin : (bin?.appium ?? 'index.js');
  return path.resolve(packageDir, entry);
}

/**
 * appwright's own Appium through Node's resolver: the last resort, for installs without
 * `node_modules` folders (Yarn PnP, where Appium's postinstall gets it unplugged into
 * `.yarn/unplugged/`). Not tried first because of the global-folder and `exports` issues above.
 */
function resolveOwnAppiumPackage(): string | undefined {
  try {
    return path.dirname(require.resolve('appium/package.json', { paths: [__dirname] }));
  } catch {
    return undefined;
  }
}

export type ResolveAppiumOptions = {
  /** File-exists check; injectable for tests. */
  exists?: (file: string) => boolean;
  /** Last-resort lookup when neither walk finds a usable Appium. */
  resolvePackage?: () => string | undefined;
};

/**
 * Appium's CLI entry point (`bin.appium` in its package.json), first found of:
 * 1. the project's own `appium` at or above `cwd`, so a pinned version and the drivers installed
 *    for it keep working;
 * 2. appwright's, walking up from `ownDir`;
 * 3. appwright's through Node's resolver (Yarn PnP).
 * A copy whose entry file is missing (for example after an interrupted install) is skipped with a
 * warning. Found on disk rather than with `npx appium`, which finds it only when the install
 * hoists Appium's bin into node_modules/.bin, and whose `npm exec` wrapper does not pass SIGKILL
 * on to Appium.
 */
export function resolveAppiumEntry(
  cwd: string = process.cwd(),
  ownDir: string = __dirname,
  { exists = existsSync, resolvePackage = resolveOwnAppiumPackage }: ResolveAppiumOptions = {},
): string {
  const tried = new Set<string>();
  const candidates = [
    () => findAppiumPackage(cwd, exists),
    () => findAppiumPackage(ownDir, exists),
    resolvePackage,
  ];
  for (const find of candidates) {
    const packageDir = find();
    if (!packageDir || tried.has(packageDir)) {
      continue;
    }
    tried.add(packageDir);
    const entry = appiumBinOf(packageDir);
    if (exists(entry)) {
      return entry;
    }
    logger.warn(`Skipping Appium in ${packageDir}: its entry ${entry} is missing.`);
  }
  throw new Error(
    `Appium: could not find a usable appium package above ${cwd} or in appwright's install ` +
      `(${ownDir}). Reinstall dependencies so the appium package is present.`,
  );
}

let appiumEntry: string | undefined;

function resolveAppium(): string {
  if (appiumEntry === undefined) {
    // A failure is not logged here: the error says what is missing and reaches the user once,
    // through global setup.
    appiumEntry = resolveAppiumEntry();
    logger.log(`Using Appium from ${appiumEntry}`);
  }
  return appiumEntry;
}

/** Appium's CLI, run with this Node. */
function appiumCommand(
  args: string[],
  nodeArgs: string[] = [],
): { command: string; args: string[] } {
  return { command: process.execPath, args: [...nodeArgs, resolveAppium(), ...args] };
}

// Appium 3 leaves a session-cleanup rejection unhandled when adb times out, and Node's default
// exits on it, killing the shared server. Fixed in @appium/base-driver 11 (Appium 4).
export const APPIUM_NODE_ARGS = ['--unhandled-rejections=warn'];

/** The Appium server spawned by this process, killed by the single `process.on('exit')` guard. */
let trackedAppiumProcess: ChildProcess | undefined;
let exitGuardRegistered = false;

/**
 * The `process.on('exit')` guard: SIGKILLs the tracked Appium server if it is still running.
 * Exported only so tests can call it directly.
 *
 * It acts when the process exits before teardown stopped Appium, or during `stopAppiumServer`'s
 * SIGTERM grace (for example a second Ctrl+C forcing Playwright out while Appium shuts down).
 * `proc.killed` is set by any delivered signal, so it does not mean Appium is gone. An 'exit'
 * listener cannot wait, so this always kills: the port is freed, but an Appium still shutting
 * down does not get to delete its sessions, and WDA's xcodebuild, or chromedriver and adb
 * forwards, can outlive it.
 */
export function killAppiumOnExit() {
  const proc = trackedAppiumProcess;
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    logger.log('Main process exiting. Killing Appium server...');
    // Reaches Appium itself because it is spawned directly (see resolveAppiumEntry).
    proc.kill('SIGKILL');
  }
}

function registerExitGuard() {
  if (exitGuardRegistered) {
    return;
  }
  exitGuardRegistered = true;
  process.on('exit', killAppiumOnExit);
}

/**
 * What a chunk of Appium output means for startup: the port was taken, the server is ready, or
 * neither. Matches on Appium's log text, so a change to those messages turns a port clash into
 * the startup timeout and a missed ready line into the same timeout.
 */
export function classifyAppiumOutput(output: string): 'port-in-use' | 'ready' | undefined {
  if (
    output.includes('EADDRINUSE') ||
    output.includes('The requested port may already be in use')
  ) {
    return 'port-in-use';
  }
  if (output.includes(APPIUM_READY_MARKER)) {
    return 'ready';
  }
  return undefined;
}

function listenOn(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => {
      server.close();
      reject(error);
    });
    // Appium binds the IPv4 wildcard (0.0.0.0). Probe the same address: on macOS/BSD a bind to
    // 127.0.0.1 (or Node's default ::) succeeds even while another process holds 0.0.0.0:port,
    // which made this check pass when the port was in fact taken.
    server.listen(port, APPIUM_BIND_ADDRESS, () => {
      const address = server.address();
      const assigned = typeof address === 'object' && address ? address.port : port;
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
        } else {
          resolve(assigned);
        }
      });
    });
  });
}

/**
 * Returns a free TCP port on 0.0.0.0 (what Appium binds), preferring `preferred` when available.
 */
export async function findFreePort(preferred: number = 4723): Promise<number> {
  try {
    return await listenOn(preferred);
  } catch (error: any) {
    if (error?.code !== 'EADDRINUSE') {
      throw error;
    }
    logger.warn(`Port ${preferred} is in use; picking a free port for the Appium server.`);
    return listenOn(0);
  }
}

function forwardLines(prefix: string, data: Buffer, log: (...args: any[]) => void) {
  const lines = data
    .toString()
    .split('\n')
    .filter((line) => line.trim().length > 0);
  for (const line of lines) {
    log(`${prefix} ${line}`);
  }
}

let warnedNoBundledFfmpeg = false;

/**
 * Where `@ffmpeg-installer/ffmpeg` put its binary, or `undefined` when it cannot say. The package
 * throws (a string) when it is loaded on a platform it has no binary for, or when its per-platform
 * optional package was not installed (`--omit=optional`), so it is loaded only when ffmpeg is
 * needed (an Appium server starting, the reporter trimming a video) rather than whenever
 * `@tulip/appwright` or its reporter is imported. Warns once per process when it is missing.
 */
export function bundledFfmpegPath(): string | undefined {
  try {
    return (require('@ffmpeg-installer/ffmpeg') as { path: string }).path;
  } catch (error) {
    if (!warnedNoBundledFfmpeg) {
      warnedNoBundledFfmpeg = true;
      logger.warn(
        `The bundled ffmpeg is not available (${errorMessage(error)}); screen recording and ` +
          'video trimming use the ffmpeg on PATH.',
      );
    }
    return undefined;
  }
}

/**
 * `currentPath` with the folder of `ffmpegPath` appended. Both drivers look ffmpeg up on `PATH`
 * for screen recording (XCUITest always, uiautomator2 to join recordings longer than 180 s).
 * Appended rather than prepended so an ffmpeg the user installed wins. Entries are kept as they
 * are, empty ones included (on POSIX an empty entry means the current folder).
 */
export function pathWithBundledFfmpeg(currentPath: string, ffmpegPath: string): string {
  const ffmpegDir = path.dirname(ffmpegPath);
  if (currentPath.split(path.delimiter).includes(ffmpegDir)) {
    return currentPath;
  }
  return currentPath === '' ? ffmpegDir : `${currentPath}${path.delimiter}${ffmpegDir}`;
}

/**
 * The Appium server's environment: `env` with the bundled ffmpeg's folder appended to its `PATH`.
 * Windows spells the key `Path`, so whichever key `env` has is reused; adding a second would leave
 * the child with both. Returned unchanged when there is no bundled ffmpeg, or no `PATH` at all
 * (then the system's default search path applies, which setting `PATH` would replace).
 */
export function appiumEnv(
  env: NodeJS.ProcessEnv,
  ffmpegPath: string | undefined,
): NodeJS.ProcessEnv {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  const currentPath = pathKey === undefined ? undefined : env[pathKey];
  if (!ffmpegPath || pathKey === undefined || currentPath === undefined) {
    return env;
  }
  return { ...env, [pathKey]: pathWithBundledFfmpeg(currentPath, ffmpegPath) };
}

/**
 * Feeds a stream's output to `inspect` line by line, so a marker split across two `data` chunks
 * is still seen whole. The unterminated tail is inspected as well, so a last line without a
 * newline is not held back; `inspect` must tolerate seeing a growing tail more than once.
 */
export function lineInspector(inspect: (text: string) => void): (chunk: string) => void {
  let tail = '';
  return (chunk) => {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop()!;
    for (const line of lines) {
      inspect(line);
    }
    if (tail) {
      inspect(tail);
    }
  };
}

/**
 * Spawns one Appium server on `port` and resolves with the child process once the REST
 * listener is up. Rejects on EADDRINUSE, spawn errors, or if the process exits before it is ready.
 * Never passes `--session-override` (it would delete every other live session on a new session).
 */
export async function startAppiumServer(port: number): Promise<ChildProcess> {
  // https://github.com/appium/appium-uiautomator2-driver?tab=readme-ov-file#automatic-discovery-of-compatible-chromedriver
  // Resolved before spawning so that a missing Appium rejects with a logged, readable error.
  const { command, args } = appiumCommand(
    ['--port', String(port), '--allow-insecure=uiautomator2:chromedriver_autodownload'],
    APPIUM_NODE_ARGS,
  );
  return new Promise<ChildProcess>((resolve, reject) => {
    let settled = false;
    const appiumProcess = spawn(command, args, {
      stdio: 'pipe',
      env: appiumEnv(process.env, bundledFfmpegPath()),
    });
    trackedAppiumProcess = appiumProcess;
    registerExitGuard();

    const timeout = setTimeout(() => {
      const seconds = APPIUM_STARTUP_TIMEOUT_MS / 1000;
      fail(new Error(`Appium server did not start within ${seconds} s on port ${port}.`));
      appiumProcess.kill('SIGKILL');
    }, APPIUM_STARTUP_TIMEOUT_MS);

    function fail(error: Error) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      logger.error(`Appium: ${error.message}`);
      reject(error);
    }

    function succeed() {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      logger.log(`Appium server is up and running on port ${port}.`);
      resolve(appiumProcess);
    }

    function inspectOutput(output: string) {
      // Once started (or failed), later output is only logged: a session's own EADDRINUSE
      // (chromedriver, a forwarded port) must not kill the running shared server.
      if (settled) {
        return;
      }
      const state = classifyAppiumOutput(output);
      if (state === 'port-in-use') {
        fail(new AppiumPortInUseError(port));
        appiumProcess.kill('SIGKILL');
      } else if (state === 'ready') {
        succeed();
      }
    }

    const inspectStdout = lineInspector(inspectOutput);
    const inspectStderr = lineInspector(inspectOutput);
    appiumProcess.stdout?.on('data', (data: Buffer) => {
      forwardLines('[Appium]', data, logger.log.bind(logger));
      inspectStdout(data.toString());
    });
    appiumProcess.stderr?.on('data', (data: Buffer) => {
      forwardLines('[Appium]', data, logger.warn.bind(logger));
      inspectStderr(data.toString());
    });

    appiumProcess.on('error', (error) => {
      fail(new Error(`Failed to spawn Appium server: ${error.message}`));
    });

    appiumProcess.on('exit', (code, signal) => {
      if (trackedAppiumProcess === appiumProcess) {
        trackedAppiumProcess = undefined;
      }
      logger.log(`Appium server exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
      fail(new Error(`Appium server exited before it was ready (code ${code}, signal ${signal}).`));
    });
  });
}

export type AppiumServerHandle = { process: ChildProcess; port: number };

/**
 * Picks a free port and starts the Appium server on it. If the server still fails to bind
 * because another process grabbed the port in between (or the probe was fooled), a fresh
 * ephemeral port is picked and the start is retried, `retries` times (default once).
 */
export async function startAppiumServerOnFreePort(
  preferred: number = 4723,
  options: {
    retries?: number;
    start?: (port: number) => Promise<ChildProcess>;
    pickPort?: (preferred: number) => Promise<number>;
  } = {},
): Promise<AppiumServerHandle> {
  const { retries = 1, start = startAppiumServer, pickPort = findFreePort } = options;
  let port = await pickPort(preferred);
  for (let attempt = 0; ; attempt++) {
    try {
      const process = await start(port);
      return { process, port };
    } catch (error) {
      if (!(error instanceof AppiumPortInUseError) || attempt >= retries) {
        throw error;
      }
      logger.warn(
        `Appium could not bind port ${port} (taken by another process); retrying on a new port ` +
          `(${attempt + 1}/${retries}).`,
      );
      // 0 asks the OS for an ephemeral port, guaranteeing a different one than `port`.
      port = await pickPort(0);
    }
  }
}

/**
 * Stops the given Appium server process: SIGTERM, wait up to 5 s, then SIGKILL.
 * Always resolves; failures are logged.
 */
export async function stopAppiumServer(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    logger.log('Appium server already stopped.');
    return;
  }
  await new Promise<void>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(killTimer);
      resolve();
    };
    const killTimer = setTimeout(() => {
      const seconds = APPIUM_STOP_GRACE_MS / 1000;
      logger.warn(`Appium server did not exit within ${seconds} s; sending SIGKILL.`);
      try {
        proc.kill('SIGKILL');
      } catch (error: any) {
        logger.error(`Error killing Appium server: ${error?.message ?? error}`);
        finish();
      }
    }, APPIUM_STOP_GRACE_MS);
    proc.once('exit', () => {
      logger.log('Appium server stopped successfully.');
      finish();
    });
    try {
      proc.kill('SIGTERM');
    } catch (error: any) {
      logger.error(`Error stopping Appium server: ${error?.message ?? error}`);
      finish();
    }
  });
  if (trackedAppiumProcess === proc) {
    trackedAppiumProcess = undefined;
  }
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`No JSON object found in output: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(raw.slice(start, end + 1));
}

/**
 * Installs the Appium driver only if `appium driver list --installed --json` does not list it.
 * Never uninstalls.
 */
export async function ensureDriverInstalled(driver: 'uiautomator2' | 'xcuitest'): Promise<void> {
  let installed: Record<string, unknown> = {};
  // Resolved outside the try, so a missing Appium fails here once instead of reading as a
  // `driver list` failure followed by the same error from the install.
  const list = appiumCommand(['driver', 'list', '--installed', '--json']);
  try {
    const { stdout } = await execFilePromise(list.command, list.args);
    installed = extractJsonObject(stdout);
  } catch (error: any) {
    logger.warn(
      `Could not read installed Appium drivers (${error?.message ?? error}); attempting install.`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(installed, driver)) {
    logger.log(`Appium driver "${driver}" is already installed.`);
    return;
  }
  logger.log(`Installing Appium driver "${driver}"...`);
  await new Promise<void>((resolve, reject) => {
    const { command, args } = appiumCommand(['driver', 'install', driver]);
    const installProcess = spawn(command, args, {
      stdio: 'pipe',
    });
    installProcess.stdout?.on('data', (data: Buffer) => {
      forwardLines('[Appium driver]', data, logger.log.bind(logger));
    });
    installProcess.stderr?.on('data', (data: Buffer) => {
      forwardLines('[Appium driver]', data, logger.warn.bind(logger));
    });
    installProcess.on('error', (error) => {
      reject(new Error(`Failed to run appium driver install: ${error.message}`));
    });
    installProcess.on('exit', (code) => {
      if (code === 0) {
        logger.log(`Appium driver "${driver}" installed.`);
        resolve();
      } else {
        reject(new Error(`appium driver install ${driver} exited with code ${code}.`));
      }
    });
  });
}

/**
 * GET /status on the server; true when it answers 200 with `value.ready`.
 */
export async function isAppiumHealthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`);
    if (!response.ok) {
      return false;
    }
    const body: any = await response.json();
    return body?.value?.ready === true;
  } catch {
    return false;
  }
}

export function getAppBundleId(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let command: string;

    const absolutePath = path.resolve(filePath);

    if (filePath.endsWith('.ipa')) {
      readIpaInfoPlist(absolutePath)
        .then((plist) =>
          runCommand('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '-'], plist),
        )
        .then((stdout) => {
          const bundleId = stdout.toString().trim();
          bundleId ? resolve(bundleId) : reject(new Error('Bundle ID empty'));
        })
        .catch((error) => reject(new Error(`Failed to get ID: ${errorMessage(error)}`)));
      return;
    } else if (filePath.endsWith('.app')) {
      // Use plutil -extract for .app folders
      const plistPath = path.join(absolutePath, 'Info.plist');
      command = `plutil -extract CFBundleIdentifier raw "${plistPath}"`;
    } else {
      return reject(new Error('Unsupported file type. Use .app or .ipa'));
    }

    exec(command, (error, stdout, stderr) => {
      if (error) return reject(new Error(`Failed to get ID: ${error.message} : ${stderr}`));
      const bundleId = stdout.trim();
      bundleId ? resolve(bundleId) : reject(new Error('Bundle ID empty'));
    });
  });
}

export async function getConnectedIOSDeviceUDID(deviceName?: string): Promise<string> {
  try {
    const { stdout } = await execPromise(`xcrun xctrace list devices`);
    const lines = stdout.split('\n');

    const realDevices: Array<{ name: string; udid: string }> = [];
    let inDevicesSection = false;

    for (const line of lines) {
      // Start of "== Devices ==" section (online devices only)
      if (line.includes('== Devices ==')) {
        inDevicesSection = true;
        continue;
      }

      // Stop when we hit another section
      if (line.includes('==') && inDevicesSection) {
        break;
      }

      // Only process lines in the Devices section
      if (!inDevicesSection) {
        continue;
      }

      // the output from above looks like this: User’s iPhone (18.0) (00003110-002A304e3A53C41E)
      // where `00003110-000A304e3A53C41E` is the UDID of the device
      const match = line.match(/^(.+?)\s+\([\d.]+\)(?:\s+-\s+\w+)?\s+\(([0-9A-Fa-f-]+)\)\s*$/);

      if (match) {
        const name = match[1]!.trim();
        const udid = match[2]!;

        realDevices.push({ name, udid });
      }
    }

    if (realDevices.length === 0) {
      throw new Error(
        `No connected iOS devices detected. Please ensure your device is connected and try again.`,
      );
    }

    // If deviceName provided, find exact match
    if (deviceName) {
      const device = realDevices.find((d) => d.name === deviceName);
      if (!device) {
        throw new Error(
          `No iOS device found with name "${deviceName}". Available devices: ${realDevices
            .map((d) => d.name)
            .join(', ')}`,
        );
      }
      return device.udid;
    }

    // Return first available device
    return realDevices[0]!.udid;
  } catch (error) {
    //@ts-ignore
    throw new Error(`getConnectedIOSDeviceUDID: ${error.message}`);
  }
}

export async function getActiveAndroidDevices(): Promise<number> {
  try {
    const { stdout } = await execPromise('adb devices');

    const lines = stdout.trim().split('\n');

    const deviceLines = lines.filter((line) => line.includes('\tdevice'));

    return deviceLines.length;
  } catch (error) {
    throw new Error(
      //@ts-ignore
      `getActiveAndroidDevices: ${error.message}`,
    );
  }
}
async function getLatestBuildToolsVersion(): Promise<string | undefined> {
  const androidHome = process.env.ANDROID_HOME;
  const buildToolsPath = path.join(androidHome!, 'build-tools');
  try {
    const files = await fs.readdir(buildToolsPath);

    const versions = files.filter((file) => /^\d+\.\d+\.\d+(-rc\d+)?$/.test(file));

    if (versions.length === 0) {
      throw new Error(
        `No valid build-tools found in ${buildToolsPath}. Please download from Android Studio: https://developer.android.com/studio/intro/update#required`,
      );
    }

    return getLatestBuildToolsVersions(versions);
  } catch (err) {
    logger.error(`getLatestBuildToolsVersion: ${err}`);
    throw new Error(
      `Error reading ${buildToolsPath}. Ensure it exists or download from Android Studio: https://developer.android.com/studio/intro/update#required`,
    );
  }
}

export async function getApkDetails(buildPath: string): Promise<{
  packageName: string | undefined;
  launchableActivity: string | undefined;
}> {
  const androidHome = process.env.ANDROID_HOME;
  const buildToolsVersion = await getLatestBuildToolsVersion();

  if (!buildToolsVersion) {
    throw new Error(
      `No valid build-tools found in ${buildToolsVersion}. Please download from Android Studio: https://developer.android.com/studio/intro/update#required`,
    );
  }

  const aaptPath = path.join(androidHome!, 'build-tools', buildToolsVersion!, 'aapt');
  const command = `${aaptPath} dump badging ${buildPath}`;

  try {
    const { stdout, stderr } = await execPromise(command);

    if (stderr) {
      logger.error(`getApkDetails: ${stderr}`);
      throw new Error(`Error executing aapt: ${stderr}`);
    }

    const packageMatch = stdout.match(/package: name='(\S+)'/);
    const activityMatch = stdout.match(/launchable-activity: name='(\S+)'/);

    if (!packageMatch || !activityMatch) {
      throw new Error(
        `Unable to retrieve package or launchable activity from the APK. Please verify that the provided file is a valid APK.`,
      );
    }

    const packageName = packageMatch[1];
    const launchableActivity = activityMatch[1];

    return { packageName, launchableActivity };
  } catch (error: any) {
    throw new Error(`getApkDetails: ${error.message}`);
  }
}

/** Runs `command` without a shell, feeding `input` to its stdin, and returns stdout. */
function runCommand(command: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString().trim() || error.message;
          reject(new Error(`${command} ${args.join(' ')} failed: ${detail}`));
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin?.end(input);
  });
}

/**
 * The main app's `Info.plist` among an `.ipa`'s entries. Nested bundles (a Watch app, an App
 * Clip, extensions) carry their own one further down, and unzip's `*` matches `/` too, so a
 * `Payload/*.app/Info.plist` pattern would pick those up as well.
 */
export function findIpaInfoPlist(entries: string[]): string | undefined {
  return entries.find((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry));
}

async function readIpaInfoPlist(ipa: string): Promise<Buffer> {
  const entries = (await runCommand('unzip', ['-Z1', ipa])).toString().split('\n');
  const entry = findIpaInfoPlist(entries);
  if (!entry) {
    throw new Error(`${ipa} has no Payload/<name>.app/Info.plist.`);
  }
  return await runCommand('unzip', ['-p', ipa, entry]);
}

/** The fields of the `package:` line of `aapt dump badging`. */
export function parseApkBadging(badging: string): {
  packageName?: string;
  versionCode?: string;
  versionName?: string;
} {
  const line = /^package: (.*)$/m.exec(badging)?.[1] ?? '';
  const field = (name: string) => new RegExp(`\\b${name}='([^']*)'`).exec(line)?.[1];
  return {
    packageName: field('name'),
    versionCode: field('versionCode'),
    versionName: field('versionName'),
  };
}

/**
 * What an `.app`, `.ipa` or `.apk` declares about itself, read on the host: `Info.plist`
 * through `plutil` (out of the archive with `unzip` for an `.ipa`), or `aapt dump badging` from
 * the newest build-tools under `ANDROID_HOME`.
 */
export async function readBuildInfo(buildPath: string): Promise<{
  bundleId: string;
  version: string;
  buildNumber: string;
  path: string;
}> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(buildPath)) {
    throw new Error(
      `Cannot read build info from ${buildPath}: it is read on this host, so it needs a local ` +
        '.app, .ipa or .apk rather than a cloud upload id or URL. Pass one to getBuildInfo().',
    );
  }
  const absolute = path.resolve(buildPath);

  if (absolute.endsWith('.apk')) {
    if (!process.env.ANDROID_HOME) {
      throw new Error(
        `Cannot read build info from ${absolute}: set ANDROID_HOME, whose build-tools hold aapt.`,
      );
    }
    const buildToolsVersion = await getLatestBuildToolsVersion();
    const aapt = path.join(process.env.ANDROID_HOME, 'build-tools', buildToolsVersion!, 'aapt');
    const badging = (await runCommand(aapt, ['dump', 'badging', absolute])).toString();
    const { packageName, versionCode, versionName } = parseApkBadging(badging);
    if (!packageName || versionName == null || versionCode == null) {
      throw new Error(`${absolute} declares no package name, versionName or versionCode.`);
    }
    return {
      bundleId: packageName,
      version: versionName,
      buildNumber: versionCode,
      path: absolute,
    };
  }

  if ((absolute.endsWith('.app') || absolute.endsWith('.ipa')) && process.platform !== 'darwin') {
    throw new Error(
      `Cannot read build info from ${absolute}: an iOS build's Info.plist is read with plutil, ` +
        'which only macOS has.',
    );
  }
  let plist: Buffer;
  if (absolute.endsWith('.app')) {
    plist = await fs.readFile(path.join(absolute, 'Info.plist'));
  } else if (absolute.endsWith('.ipa')) {
    plist = await readIpaInfoPlist(absolute);
  } else {
    throw new Error(`Cannot read build info from ${absolute}: use an .app, .ipa or .apk.`);
  }
  const value = async (key: string) =>
    (await runCommand('plutil', ['-extract', key, 'raw', '-o', '-', '-'], plist)).toString().trim();
  return {
    bundleId: await value('CFBundleIdentifier'),
    version: await value('CFBundleShortVersionString'),
    buildNumber: await value('CFBundleVersion'),
    path: absolute,
  };
}
