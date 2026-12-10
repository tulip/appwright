import { describe, expect, test, vi } from 'vitest';

// The package throws like this on a platform it has no binary for, or after `--omit=optional`.
vi.mock('@ffmpeg-installer/ffmpeg', () => {
  throw 'Unsupported platform/architecture: test';
});

describe('reporter without the bundled ffmpeg', () => {
  test('loads, so a run is not aborted before Appium starts', async () => {
    const reporter = await vi.importActual<typeof import('../reporter')>('../reporter');
    expect(typeof reporter.default).toBe('function');
  });
});
