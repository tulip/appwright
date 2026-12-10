import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { defineConfig, mergeUseOptions } from '../config';
import { OUTPUT_DIR_ENV, RUN_NAME_ENV } from '../run-name';

describe('mergeUseOptions', () => {
  test('keeps top-level use options such as video', () => {
    expect(mergeUseOptions({ video: 'retain-on-failure', expectTimeout: 5_000 })).toMatchObject({
      video: 'retain-on-failure',
      expectTimeout: 5_000,
      actionTimeout: 20_000,
    });
  });

  test('falls back to the default expectTimeout', () => {
    expect(mergeUseOptions(undefined)).toEqual({ actionTimeout: 20_000, expectTimeout: 20_000 });
    expect(mergeUseOptions({ actionTimeout: 1_000 })).toEqual({
      actionTimeout: 1_000,
      expectTimeout: 20_000,
    });
  });
});

describe('defineConfig', () => {
  // defineConfig publishes the run name and output folder in the environment for the workers.
  beforeEach(() => {
    vi.stubEnv(RUN_NAME_ENV, 'unit-test-run');
    vi.stubEnv(OUTPUT_DIR_ENV, '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('passes the top-level use through to Playwright', () => {
    const config = defineConfig({ use: { video: 'on', trace: 'on-first-retry' } });
    expect(config.use).toMatchObject({
      video: 'on',
      trace: 'on-first-retry',
      expectTimeout: 20_000,
      actionTimeout: 20_000,
    });
  });

  test('points globalSetup and the video reporter at the files next to config', () => {
    const config = defineConfig({});
    const folder = path.resolve(__dirname, '..');
    expect(config.globalSetup).toBe(path.join(folder, 'global-setup.js'));
    expect(config.reporter?.[0]).toEqual([path.join(folder, 'reporter.js')]);
  });
});
