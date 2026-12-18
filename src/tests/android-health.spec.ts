import os from 'os';
import path from 'path';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type AdbResult = { stdout: string } | Error;
type AdbHandler = (args: string[]) => AdbResult;

const state = vi.hoisted(() => ({
  handler: (() => ({ stdout: '' })) as (args: string[]) => { stdout: string } | Error,
  calls: [] as string[][],
  spawned: [] as any[],
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  return {
    ...actual,
    execFile: vi.fn((command: string, args: string[], _options: unknown, callback: any) => {
      state.calls.push([command, ...args]);
      const result = state.handler(args);
      setImmediate(() =>
        result instanceof Error
          ? callback(result)
          : callback(null, { stdout: result.stdout, stderr: '' }),
      );
    }),
    spawn: vi.fn((command: string, args: string[], options: unknown) => {
      const proc: any = new EventEmitter();
      Object.assign(proc, { command, args, options, exitCode: null, signalCode: null });
      proc.unref = vi.fn();
      proc.kill = vi.fn();
      state.spawned.push(proc);
      return proc;
    }),
  };
});

import { ensureAndroidDeviceResponsive, findOnlyAndroidSerial } from '../providers/emulator/health';

const timedOut = () => Object.assign(new Error('Command timed out'), { killed: true });

function adb(handler: AdbHandler) {
  state.handler = handler;
}

function adbCalls(): string[] {
  return state.calls
    .filter(([command]) => command === 'adb')
    .map((call) => call.slice(1).join(' '));
}

const originalAndroidHome = process.env.ANDROID_HOME;

beforeEach(() => {
  state.calls = [];
  state.spawned = [];
  process.env.ANDROID_HOME = '/sdk';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.ANDROID_HOME = originalAndroidHome;
});

test('a device that answers adb shell is left alone', async () => {
  adb(() => ({ stdout: 'appwright-adb-ok\n' }));

  await ensureAndroidDeviceResponsive('emulator-5554');

  expect(adbCalls()).toEqual(['-s emulator-5554 shell echo appwright-adb-ok']);
  expect(state.spawned).toHaveLength(0);
});

test('a device that answers again after adb reconnect is not restarted', async () => {
  let reconnected = false;
  adb((args) => {
    if (args.includes('reconnect')) {
      reconnected = true;
      return { stdout: '' };
    }
    if (args.includes('shell')) {
      return reconnected ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: '' };
  });

  await ensureAndroidDeviceResponsive('emulator-5554');

  expect(adbCalls()).toEqual([
    '-s emulator-5554 shell echo appwright-adb-ok',
    '-s emulator-5554 reconnect',
    '-s emulator-5554 wait-for-device',
    '-s emulator-5554 shell echo appwright-adb-ok',
  ]);
  expect(state.spawned).toHaveLength(0);
});

test('a device that answers again after an adb server restart is not restarted', async () => {
  let serverRestarted = false;
  adb((args) => {
    if (args[0] === 'start-server') {
      serverRestarted = true;
    }
    if (args[0] === 'devices') {
      return { stdout: 'List of devices attached\nemulator-5554\toffline\n' };
    }
    if (args.includes('shell')) {
      return serverRestarted ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: '' };
  });

  await ensureAndroidDeviceResponsive('emulator-5554');

  const screenshotDir = path.join(os.tmpdir(), 'appwright-emulator-5554-screenshots');
  expect(adbCalls()).toEqual([
    '-s emulator-5554 shell echo appwright-adb-ok',
    '-s emulator-5554 reconnect',
    '-s emulator-5554 wait-for-device',
    '-s emulator-5554 shell echo appwright-adb-ok',
    `-s emulator-5554 emu screenrecord screenshot ${screenshotDir}`,
    'devices',
    'kill-server',
    'start-server',
    '-s emulator-5554 wait-for-device',
    '-s emulator-5554 shell echo appwright-adb-ok',
  ]);
  expect(state.spawned).toHaveLength(0);
});

test('the adb server is not restarted while another device is connected', async () => {
  let killed = false;
  adb((args) => {
    const command = args.slice(2).join(' ');
    if (command === 'emu kill') {
      killed = true;
    }
    if (args[0] === 'devices') {
      return {
        stdout:
          'List of devices attached\nR5CT1234\tdevice\n' +
          (killed ? '' : 'emulator-5554\tdevice\n'),
      };
    }
    if (command === 'shell getprop sys.boot_completed') {
      return { stdout: '1' };
    }
    if (command.startsWith('shell echo')) {
      return state.spawned.length > 0 ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: '' };
  });

  await ensureAndroidDeviceResponsive('emulator-5554', { avd: 'Pixel' });

  expect(adbCalls()).not.toContain('kill-server');
  expect(adbCalls()).toContain('-s emulator-5554 emu kill');
  expect(state.spawned).toHaveLength(1);
});

test('a failed console screenshot does not stop the recovery', async () => {
  let serverRestarted = false;
  adb((args) => {
    if (args.includes('screenrecord')) {
      return timedOut();
    }
    if (args[0] === 'start-server') {
      serverRestarted = true;
    }
    if (args.includes('shell')) {
      return serverRestarted ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: 'List of devices attached\n' };
  });

  await ensureAndroidDeviceResponsive('emulator-5554');

  expect(adbCalls()).toContain('kill-server');
});

test('a hung emulator is killed through its console and booted again with its flags', async () => {
  let killed = false;
  adb((args) => {
    const command = args.slice(2).join(' ');
    if (command === 'emu avd name') {
      return { stdout: 'Pixel-8_Android-16\r\nOK\r\n' };
    }
    if (command === 'emu kill') {
      killed = true;
      return { stdout: 'OK' };
    }
    if (args[0] === 'devices') {
      return { stdout: 'List of devices attached\n' + (killed ? '' : 'emulator-5554\tdevice\n') };
    }
    if (command === 'shell getprop sys.boot_completed') {
      return { stdout: '1\n' };
    }
    if (command.startsWith('shell echo')) {
      return state.spawned.length > 0 ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: '' };
  });

  await ensureAndroidDeviceResponsive('emulator-5554', { emulatorArgs: ['-no-window'] });

  expect(adbCalls()).toContain('-s emulator-5554 emu kill');
  expect(state.spawned).toHaveLength(1);
  const [proc] = state.spawned;
  expect(proc.command).toBe(path.join('/sdk', 'emulator', 'emulator'));
  expect(proc.args).toEqual(['-avd', 'Pixel-8_Android-16', '-port', '5554', '-no-window']);
  expect(proc.options.detached).toBe(true);
  expect(proc.unref).toHaveBeenCalled();
  expect(adbCalls().at(-1)).toBe('-s emulator-5554 shell echo appwright-adb-ok');
});

test('a configured AVD is booted read-only when several entries share it', async () => {
  let killed = false;
  adb((args) => {
    const command = args.slice(2).join(' ');
    if (command === 'emu kill') {
      killed = true;
    }
    if (args[0] === 'devices') {
      return { stdout: 'List of devices attached\n' + (killed ? '' : 'emulator-5556\toffline\n') };
    }
    if (command === 'shell getprop sys.boot_completed') {
      return { stdout: '1' };
    }
    if (command.startsWith('shell echo')) {
      return state.spawned.length > 0 ? { stdout: 'appwright-adb-ok' } : timedOut();
    }
    return { stdout: '' };
  });

  await ensureAndroidDeviceResponsive('emulator-5556', { avd: 'Shared', readOnly: true });

  expect(adbCalls()).not.toContain('-s emulator-5556 emu avd name');
  expect(state.spawned[0].args).toEqual(['-avd', 'Shared', '-port', '5556', '-read-only']);
});

test('a physical device that stays unresponsive fails without a restart', async () => {
  adb((args) => (args.includes('shell') ? timedOut() : { stdout: '' }));

  await expect(ensureAndroidDeviceResponsive('R5CT1234')).rejects.toThrow(
    /"R5CT1234" does not answer adb shell, even after adb reconnect/,
  );
  expect(adbCalls()).toContain('kill-server');
  expect(adbCalls().some((call) => call.includes(' emu '))).toBe(false);
  expect(state.spawned).toHaveLength(0);
});

test('an emulator whose AVD cannot be read is not killed', async () => {
  adb((args) => {
    if (args.includes('shell') || args.includes('avd')) {
      return timedOut();
    }
    return { stdout: '' };
  });

  await expect(ensureAndroidDeviceResponsive('emulator-5554')).rejects.toThrow(
    /Set `avd` on its `device.devices` entry/,
  );
  expect(adbCalls()).not.toContain('-s emulator-5554 emu kill');
  expect(state.spawned).toHaveLength(0);
});

test('a restarted emulator that exits before booting fails with its log path', async () => {
  let killed = false;
  adb((args) => {
    const command = args.slice(2).join(' ');
    if (command === 'emu kill') {
      killed = true;
    }
    if (args[0] === 'devices') {
      return { stdout: 'List of devices attached\n' + (killed ? '' : 'emulator-5554\tdevice\n') };
    }
    if (command === 'wait-for-device' && state.spawned.length > 0) {
      state.spawned[0].exitCode = 1;
      state.spawned[0].emit('exit', 1, null);
      return timedOut();
    }
    return args.includes('shell') ? timedOut() : { stdout: '' };
  });

  await expect(ensureAndroidDeviceResponsive('emulator-5554', { avd: 'Pixel' })).rejects.toThrow(
    /exited before boot completed .*appwright-emulator-5554\.log/,
  );
});

test('findOnlyAndroidSerial names the device only when adb lists exactly one', async () => {
  adb(() => ({ stdout: 'List of devices attached\nemulator-5554\tdevice\n\n' }));
  expect(await findOnlyAndroidSerial()).toBe('emulator-5554');

  adb(() => ({ stdout: 'List of devices attached\nemulator-5554\tdevice\nR5CT1234\tdevice\n' }));
  expect(await findOnlyAndroidSerial()).toBeUndefined();

  adb(() => ({ stdout: 'List of devices attached\n\n' }));
  expect(await findOnlyAndroidSerial()).toBeUndefined();
});

test('the probe output is compared exactly', async () => {
  adb((args) =>
    args.includes('shell')
      ? { stdout: 'error: device offline' }
      : { stdout: 'List of devices attached\n' },
  );
  await expect(ensureAndroidDeviceResponsive('R5CT1234')).rejects.toThrow(/does not answer/);
});
