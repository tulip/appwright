import fs from 'fs';
import path from 'path';

import type { PlaywrightWorkerOptions, TestInfo, VideoMode } from '@playwright/test';

import type { Device } from '../device';
import { logger } from '../logger';
import { providerRecordsVideo } from '../providers';
import { Platform } from '../types';
import { errorMessage } from '../utils';

/**
 * Longest recording appwright asks for, in seconds; a test that runs longer keeps the first 10
 * minutes. The drivers allow more (uiautomator2 1800 s, XCUITest 4200 s), but the video comes back
 * as one base64 string, which Node caps at 536,870,888 characters (about 384 MiB of video), and the
 * shared Appium server briefly holds about three copies of that string while it logs and sends the
 * response. So the length is kept well inside the limit for both platforms (see the bit rates below).
 */
export const RECORDING_TIME_LIMIT_SEC = 600;

/**
 * Android `screenrecord` bit rate, in bits per second. Its own default goes up to 20 Mbps on recent
 * Android versions, which would pass the base64 limit after a few minutes of a moving screen. The
 * encoder overshoots its target: a minute of constant scrolling at 1.5 Mbps measured 2.35 Mbps,
 * about 176 MB over the full time limit. Text stayed sharp at 1080x2424.
 *
 * iOS has no bit-rate option. Its 10 fps H.264 stream measured about 0.6 Mbps on an app; a
 * synthetic worst case (the whole 1206x2622 screen in motion) measured 4.8 Mbps, about 360 MB over
 * the full time limit, which still fits.
 */
export const ANDROID_RECORDING_BIT_RATE = 1_500_000;

/** Same normalisation as Playwright's own `video` fixture, including the deprecated alias. */
export function normalizeVideoMode(video: PlaywrightWorkerOptions['video'] | undefined): VideoMode {
  if (!video) {
    return 'off';
  }
  const mode = typeof video === 'string' ? video : video.mode;
  return mode === 'retry-with-video' ? 'on-first-retry' : mode;
}

/** Whether to start recording this attempt, matching Playwright's browser videos. */
export function shouldRecordVideo(mode: VideoMode, retry: number): boolean {
  return (
    mode === 'on' || mode === 'retain-on-failure' || (mode === 'on-first-retry' && retry === 1)
  );
}

/** Whether to keep the recording once the attempt has finished, matching Playwright. */
export function shouldKeepVideo(
  mode: VideoMode,
  result: Pick<TestInfo, 'status' | 'expectedStatus' | 'retry'>,
): boolean {
  const failed = result.status !== result.expectedStatus;
  return (
    mode === 'on' ||
    (mode === 'retain-on-failure' && failed) ||
    (mode === 'on-first-retry' && result.retry === 1)
  );
}

/**
 * `startRecordingScreen` options per platform.
 *
 * - Android records with `adb shell screenrecord` (H.264, plays in the html report as is) at
 *   `ANDROID_RECORDING_BIT_RATE`. The driver restarts it every 180 s and joins the pieces with
 *   ffmpeg on the Appium host.
 * - iOS pipes WebDriverAgent's MJPEG stream through ffmpeg on the Appium host. The driver's default
 *   `mjpeg` codec does not play in browsers, so encode H.264 in yuv420p, which needs even
 *   dimensions.
 *
 * `forceRestart` skips the driver's attempt to stop an earlier recording of this session first;
 * every session starts with none. Whatever it is set to, uiautomator2 also kills every
 * `screenrecord` process on the device when a recording starts, including one started outside
 * Appium.
 */
export function recordingOptions(platform: Platform): Record<string, unknown> {
  const common = { timeLimit: RECORDING_TIME_LIMIT_SEC, forceRestart: true };
  if (platform === Platform.ANDROID) {
    return { ...common, bitRate: ANDROID_RECORDING_BIT_RATE };
  }
  return {
    ...common,
    videoType: 'libx264',
    pixelFormat: 'yuv420p',
    videoFilters: 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
  };
}

/**
 * Whether the fixture is being set up for a `beforeAll` / `afterAll` hook. Playwright gives such a
 * hook its own instance of every test-scoped fixture and tears it down when the hook ends, so a
 * `useCleanDevice()` reinstall would otherwise get a recording of its own. `beforeEach` shares the
 * test's instance, so it is not excluded.
 *
 * Playwright has no public API for this; `_currentHookType()` is internal (present in 1.58). If a
 * later version drops it, hooks are recorded again rather than tests going unrecorded. A hook's
 * fixture borrows a test's `testInfo`, so its video would land in that test's folder without
 * replacing the test's own. For `beforeAll` (first test) the hook is torn down before the test
 * runs, so the hook's video takes `video.mp4` and the test's becomes `video-1.mp4`; for `afterAll`
 * (last test) the test's video is already `video.mp4` and the hook's becomes `video-1.mp4`.
 */
export function isInsideAllHook(testInfo: TestInfo): boolean {
  const currentHookType = (testInfo as unknown as { _currentHookType?: () => string | undefined })
    ._currentHookType;
  if (typeof currentHookType !== 'function') {
    return false;
  }
  const hookType = currentHookType.call(testInfo);
  return hookType === 'beforeAll' || hookType === 'afterAll';
}

/**
 * Start failures this worker has already warned about. Every test still tries to record, since a
 * failure can be temporary (a slow emulator, a busy WebDriverAgent) and Playwright keeps a worker
 * through passing tests; but a failure that repeats on every test (no ffmpeg, an emulator below
 * API 27) is reported once per worker, not once per test.
 */
const reportedStartFailures = new Set<string>();

/** Whether this worker has logged that hooks are not recorded. */
let loggedHookSkip = false;

export type ScreenRecording = {
  /** Stops the recording and, when the video mode keeps it, attaches it to the test as `video`. */
  finish(): Promise<void>;
};

/**
 * Starts recording the device screen for one test when Playwright's `video` option asks for it.
 * Returns `undefined` when nothing is recorded: the mode is off for this attempt, the provider
 * records its own video, the fixture belongs to a `beforeAll` / `afterAll` hook, or the recording
 * failed to start. A recording that fails to start or stop is logged and the test carries on
 * without a video.
 */
export async function startScreenRecording(
  device: Device,
  testInfo: TestInfo,
  options: {
    video: PlaywrightWorkerOptions['video'] | undefined;
    providerName: string | undefined;
  },
): Promise<ScreenRecording | undefined> {
  const mode = normalizeVideoMode(options.video);
  if (!shouldRecordVideo(mode, testInfo.retry)) {
    return undefined;
  }
  if (options.providerName && providerRecordsVideo(options.providerName)) {
    return undefined;
  }
  if (isInsideAllHook(testInfo)) {
    // Once per worker: a suite with a `useCleanDevice()` in every block would otherwise log this
    // for each block. `testInfo` here belongs to a test next to the hook, so its title would name
    // the wrong thing.
    if (!loggedHookSkip) {
      loggedHookSkip = true;
      logger.log('Not recording the device sessions of beforeAll/afterAll hooks; only tests are.');
    }
    return undefined;
  }
  try {
    await device.startScreenRecording(recordingOptions(device.getPlatform()));
  } catch (error) {
    const reason = errorMessage(error);
    if (!reportedStartFailures.has(reason)) {
      reportedStartFailures.add(reason);
      logger.warn(
        `Screen recording did not start for "${testInfo.title}", which runs without a video. ` +
          `Later tests in this worker still try; this failure is not reported again. ${reason}`,
      );
    }
    return undefined;
  }

  return {
    async finish() {
      let base64: string;
      try {
        base64 = await device.stopScreenRecording();
      } catch (error) {
        logger.warn(
          `Screen recording for "${testInfo.title}" could not be stopped. ${errorMessage(error)}`,
        );
        return;
      }
      if (!shouldKeepVideo(mode, testInfo)) {
        return;
      }
      if (!base64) {
        logger.warn(`Screen recording for "${testInfo.title}" came back empty; no video attached.`);
        return;
      }
      let videoPath: string;
      try {
        videoPath = freeVideoPath(testInfo);
        fs.mkdirSync(path.dirname(videoPath), { recursive: true });
        fs.writeFileSync(videoPath, Buffer.from(base64, 'base64'));
      } catch (error) {
        logger.warn(`Video for "${testInfo.title}" could not be saved. ${errorMessage(error)}`);
        return;
      }
      // Pushed rather than `testInfo.attach()`, which would copy the file again; Playwright's own
      // browser videos are attached the same way.
      testInfo.attachments.push({ name: 'video', path: videoPath, contentType: 'video/mp4' });
    },
  };
}

/**
 * `video.mp4` in the test's output folder, or `video-1.mp4`, `video-2.mp4`… if a recording is
 * already there, as Playwright numbers its own browser videos. `outputPath` creates the folder, so
 * it can throw.
 */
function freeVideoPath(testInfo: TestInfo): string {
  for (let n = 0; ; n++) {
    const candidate = testInfo.outputPath(n === 0 ? 'video.mp4' : `video-${n}.mp4`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
}

/**
 * Says once, from the worker-scoped `persistentDevice` fixture, that its tests are not recorded on
 * a local provider even though `video` is set. Returns whether it logged.
 */
export function logPersistentDeviceNotRecorded(
  video: PlaywrightWorkerOptions['video'] | undefined,
  providerName: string | undefined,
): boolean {
  if (normalizeVideoMode(video) === 'off') {
    return false;
  }
  if (providerName && providerRecordsVideo(providerName)) {
    return false;
  }
  logger.log(
    '`video` is set, but tests that use `persistentDevice` are not recorded on local devices and ' +
      'emulators; only tests that use `device` are.',
  );
  return true;
}

/**
 * Stops the test's recording, runs `beforeClose` (the fixture's other teardown on the session),
 * then closes the session even if either threw, so a failed save never leaves the Appium session
 * holding the device until `newCommandTimeout`.
 */
export async function finishRecordingAndClose(
  device: Device,
  recording: ScreenRecording | undefined,
  beforeClose?: () => Promise<void>,
): Promise<void> {
  try {
    await recording?.finish();
    await beforeClose?.();
  } finally {
    await device.close();
  }
}
