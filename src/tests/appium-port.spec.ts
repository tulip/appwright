import net from 'net';
import path from 'path';

import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { afterEach, describe, expect, test } from 'vitest';

import {
  AppiumPortInUseError,
  appiumEnv,
  bundledFfmpegPath,
  findFreePort,
  pathWithBundledFfmpeg,
  startAppiumServerOnFreePort,
} from '../providers/appium';

const blockers: net.Server[] = [];

function hold(port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, host, () => {
      blockers.push(server);
      resolve();
    });
  });
}

afterEach(async () => {
  await Promise.all(
    blockers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

test('returns the preferred port when it is free', async () => {
  const preferred = 47231;
  expect(await findFreePort(preferred)).toBe(preferred);
});

test('falls back when the port is held on the wildcard address, as Appium binds it', async () => {
  const preferred = 47232;
  await hold(preferred, '0.0.0.0');
  const port = await findFreePort(preferred);
  expect(port).not.toBe(preferred);
  expect(port).toBeGreaterThan(0);
});

test('startAppiumServerOnFreePort retries once on a new port when the port is taken', async () => {
  const attempts: number[] = [];
  const picked = [4723, 50123];
  const handle = await startAppiumServerOnFreePort(4723, {
    pickPort: async () => picked.shift()!,
    start: async (port) => {
      attempts.push(port);
      if (attempts.length === 1) {
        throw new AppiumPortInUseError(port);
      }
      return { pid: 1 } as any;
    },
  });
  expect(attempts).toEqual([4723, 50123]);
  expect(handle.port).toBe(50123);
});

test('startAppiumServerOnFreePort gives up after the retry budget', async () => {
  let calls = 0;
  await expect(
    startAppiumServerOnFreePort(4723, {
      pickPort: async () => 4723 + calls,
      start: async (port) => {
        calls++;
        throw new AppiumPortInUseError(port);
      },
    }),
  ).rejects.toBeInstanceOf(AppiumPortInUseError);
  expect(calls).toBe(2);
});

test('startAppiumServerOnFreePort does not retry other start failures', async () => {
  let calls = 0;
  await expect(
    startAppiumServerOnFreePort(4723, {
      pickPort: async () => 4723,
      start: async () => {
        calls++;
        throw new Error('spawn failed');
      },
    }),
  ).rejects.toThrow('spawn failed');
  expect(calls).toBe(1);
});

describe('pathWithBundledFfmpeg', () => {
  const ffmpeg = path.join(path.sep, 'pkg', '@ffmpeg-installer', 'darwin-arm64', 'ffmpeg');
  const ffmpegDir = path.dirname(ffmpeg);
  const bin = path.join(path.sep, 'usr', 'bin');
  const local = path.join(path.sep, 'usr', 'local', 'bin');

  test('appends the bundled ffmpeg folder so an installed ffmpeg wins', () => {
    expect(pathWithBundledFfmpeg([local, bin].join(path.delimiter), ffmpeg)).toBe(
      [local, bin, ffmpegDir].join(path.delimiter),
    );
  });

  test('does not add the folder twice', () => {
    const current = [bin, ffmpegDir].join(path.delimiter);
    expect(pathWithBundledFfmpeg(current, ffmpeg)).toBe(current);
  });

  test('works with an empty PATH', () => {
    expect(pathWithBundledFfmpeg('', ffmpeg)).toBe(ffmpegDir);
  });

  test('keeps empty entries, which mean the current folder on POSIX', () => {
    const current = ['', bin, ''].join(path.delimiter);
    expect(pathWithBundledFfmpeg(current, ffmpeg)).toBe(
      ['', bin, '', ffmpegDir].join(path.delimiter),
    );
  });
});

describe('appiumEnv', () => {
  const ffmpeg = path.join(path.sep, 'pkg', '@ffmpeg-installer', 'win32-x64', 'ffmpeg');
  const ffmpegDir = path.dirname(ffmpeg);
  const bin = path.join(path.sep, 'usr', 'bin');

  test('reuses a Windows-style `Path` key instead of adding `PATH`', () => {
    const env = appiumEnv({ Path: bin, HOME: '/home/me' }, ffmpeg);
    expect(env).toEqual({ Path: [bin, ffmpegDir].join(path.delimiter), HOME: '/home/me' });
  });

  test('leaves an environment with no PATH as it is', () => {
    const original = { HOME: '/home/me' };
    expect(appiumEnv(original, ffmpeg)).toBe(original);
  });

  test('leaves the environment as it is when there is no bundled ffmpeg', () => {
    const original = { PATH: bin };
    expect(appiumEnv(original, undefined)).toBe(original);
  });
});

describe('bundledFfmpegPath', () => {
  test('is the binary shipped with @ffmpeg-installer/ffmpeg', () => {
    expect(bundledFfmpegPath()).toBe(ffmpegInstaller.path);
  });
});
