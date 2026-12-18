import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const spawned = vi.hoisted(() => [] as any[]);

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[]) => {
      const proc: any = new EventEmitter();
      proc.command = command;
      proc.args = args;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = vi.fn(() => true);
      spawned.push(proc);
      return proc;
    }),
  };
});

import {
  AppiumPortInUseError,
  classifyAppiumOutput,
  killAppiumOnExit,
  lineInspector,
  resolveAppiumEntry,
  startAppiumServer,
} from '../providers/appium';

const READY = '[Appium] Appium REST http interface listener started on http://0.0.0.0:4723';

const tempDirs: string[] = [];

beforeEach(() => {
  spawned.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function lastSpawned(): EventEmitter & {
  command: string;
  args: string[];
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
} {
  return spawned[spawned.length - 1];
}

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/**
 * A project dir whose node_modules/appium has this package.json and, unless `writeEntry` is
 * false, the file its `bin` names, as an installed Appium would.
 */
function fakeProject(packageJson: Record<string, unknown>, writeEntry = true): string {
  const root = tempDir('appwright-appium-');
  const pkgDir = path.join(root, 'node_modules', 'appium');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'appium', ...packageJson }),
  );
  const bin = packageJson.bin as string | Record<string, string> | undefined;
  const entry = typeof bin === 'string' ? bin : (bin?.appium ?? 'index.js');
  if (writeEntry) {
    fs.mkdirSync(path.dirname(path.join(pkgDir, entry)), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, entry), '');
  }
  return root;
}

/** Starts a server against a fake child and emits the ready line. */
async function startReady() {
  const started = startAppiumServer(4723);
  const proc = lastSpawned() as any;
  proc.stdout.emit('data', Buffer.from(READY));
  await started;
  return proc;
}

test('classifyAppiumOutput recognises the port clash and the ready line', () => {
  expect(classifyAppiumOutput('Error: listen EADDRINUSE: address already in use')).toBe(
    'port-in-use',
  );
  expect(classifyAppiumOutput('The requested port may already be in use.')).toBe('port-in-use');
  expect(classifyAppiumOutput(READY)).toBe('ready');
  expect(classifyAppiumOutput('[Appium] Welcome to Appium v3.2.0')).toBeUndefined();
});

test('resolveAppiumEntry prefers the Appium installed at or above the working directory', () => {
  const project = fakeProject({ bin: { appium: 'cli.js' } });
  const nested = path.join(project, 'e2e', 'tests');
  fs.mkdirSync(nested, { recursive: true });
  expect(resolveAppiumEntry(nested, __dirname)).toBe(
    path.join(project, 'node_modules', 'appium', 'cli.js'),
  );
});

test('resolveAppiumEntry accepts a string bin and ignores an exports map', () => {
  const project = fakeProject({ bin: 'bin/appium.js', exports: { '.': './index.js' } });
  expect(resolveAppiumEntry(project, __dirname)).toBe(
    path.join(project, 'node_modules', 'appium', 'bin', 'appium.js'),
  );
});

test("resolveAppiumEntry falls back to appwright's own Appium", () => {
  const empty = tempDir('appwright-empty-');
  const own = resolveAppiumEntry(empty, __dirname);
  expect(path.basename(own)).toBe('index.js');
  expect(fs.existsSync(own)).toBe(true);
});

test('resolveAppiumEntry skips a project copy whose entry file is missing', () => {
  const project = fakeProject({ bin: { appium: 'index.js' } }, false);
  const own = resolveAppiumEntry(project, __dirname);
  expect(own.startsWith(project)).toBe(false);
  expect(fs.existsSync(own)).toBe(true);
});

test("resolveAppiumEntry tries Node's resolver last, for installs without node_modules", () => {
  const unplugged = fakeProject({ bin: { appium: 'index.js' } });
  const pkgDir = path.join(unplugged, 'node_modules', 'appium');
  // Neither walk sees a node_modules/appium (as under Yarn PnP); only this file exists.
  const exists = (file: string) => file === path.join(pkgDir, 'index.js');
  expect(
    resolveAppiumEntry('/project', '/appwright/dist/providers', {
      exists,
      resolvePackage: () => pkgDir,
    }),
  ).toBe(path.join(pkgDir, 'index.js'));
});

test('resolveAppiumEntry says what is missing when nothing is found', () => {
  expect(() =>
    resolveAppiumEntry('/project', '/appwright/dist/providers', {
      exists: () => false,
      resolvePackage: () => undefined,
    }),
  ).toThrow(/could not find a usable appium package above \/project/);
});

test('spawns Appium with this Node binary, not through npx, so signals reach it', async () => {
  const started = startAppiumServer(4723);
  const proc = lastSpawned();
  expect(proc.command).toBe(process.execPath);
  expect(proc.args.slice(0, 4)).toEqual([
    '--unhandled-rejections=warn',
    resolveAppiumEntry(),
    '--port',
    '4723',
  ]);
  proc.stdout.emit('data', Buffer.from(READY));
  await expect(started).resolves.toBe(proc);
});

test('a port clash before the server is ready rejects and kills the process', async () => {
  const started = startAppiumServer(4723);
  const proc = lastSpawned();
  proc.stderr.emit('data', Buffer.from('Error: listen EADDRINUSE: address already in use'));
  await expect(started).rejects.toBeInstanceOf(AppiumPortInUseError);
  expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
});

test('a server that never becomes ready is SIGKILLed after the startup timeout', async () => {
  vi.useFakeTimers();
  const started = startAppiumServer(4723);
  const rejected = expect(started).rejects.toThrow('did not start within 60 s on port 4723');
  const proc = lastSpawned();
  vi.advanceTimersByTime(59_999);
  expect(proc.kill).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await rejected;
  expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
});

test('output after the server is ready never kills the running server', async () => {
  const proc = await startReady();
  proc.stderr.emit('data', Buffer.from('[Chromedriver] listen EADDRINUSE: address already in use'));
  proc.stdout.emit('data', Buffer.from('The requested port may already be in use'));
  expect(proc.kill).not.toHaveBeenCalled();
  proc.emit('exit', 0, null);
});

test('the exit guard kills a server still shutting down after a delivered SIGTERM', async () => {
  const proc = await startReady();
  // A delivered SIGTERM sets `killed` while the process may still be running.
  proc.killed = true;
  killAppiumOnExit();
  expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  proc.emit('exit', null, 'SIGKILL');
});

test('the exit guard leaves a server that already exited alone', async () => {
  const proc = await startReady();
  // Node sets exitCode/signalCode before it emits 'exit', which is what clears the tracked server.
  proc.signalCode = 'SIGTERM';
  killAppiumOnExit();
  proc.signalCode = null;
  proc.exitCode = 0;
  killAppiumOnExit();
  expect(proc.kill).not.toHaveBeenCalled();
  proc.emit('exit', 0, null);
});

test('a ready line split across two output chunks is still recognised', async () => {
  const started = startAppiumServer(4723);
  const proc = lastSpawned();
  const cut = READY.indexOf('listener') + 3;
  proc.stdout.emit('data', Buffer.from(`[Appium] Welcome\n${READY.slice(0, cut)}`));
  proc.stdout.emit('data', Buffer.from(`${READY.slice(cut)}\n`));
  await expect(started).resolves.toBe(proc);
  proc.emit('exit', 0, null);
});

test('lineInspector passes whole lines and the unterminated tail', () => {
  const seen: string[] = [];
  const feed = lineInspector((text) => seen.push(text));
  feed('one\ntw');
  feed('o\nthree');
  expect(seen).toEqual(['one', 'tw', 'two', 'three']);
});
