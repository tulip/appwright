---
'@tulip/appwright': minor
---

`local-device` and `emulator` projects record the device screen for each test that uses the `device` fixture when Playwright's `video` option is set (`on`, `retain-on-failure` or `on-first-retry`), and attach it to the test as `video` so it plays in the html report. `beforeAll`/`afterAll` hooks such as `useCleanDevice()` are not recorded. A recording that fails to start or stop logs a warning without failing the test; every test still tries, and a failure that repeats is reported once per worker. Recordings stop after 10 minutes, and Android records at 1.5 Mbps, so a full recording can still be returned in one piece. With `video` set, `persistentDevice` tests are still not recorded on local providers, and each worker logs that once.

The Appium server appwright starts now has the bundled ffmpeg at the end of its `PATH`, which both drivers need for screen recording. It is looked up only when the server starts, so importing `@tulip/appwright` does not load it; where it is not installed, appwright warns and leaves `PATH` as it is.

Top-level `use` options in `defineConfig` now apply to every project, as they do in Playwright. Previously everything there except `expectTimeout` was dropped.

**Migration.** Two kinds of config record or behave differently after upgrading, with no change on your side:

- A `local-device` or `emulator` project that already sets `video` (in a project's `use`, where it had no effect on device tests, or at the top level) now records its tests. That adds a recording start and stop to every test, and iOS projects need ffmpeg with `libx264` (the bundled one has it). Remove `video` or set it to `"off"` to keep the old behaviour.
- Every key in the top-level `use` now reaches every project that does not set its own. A top-level `trace` (Playwright's template sets `'on-first-retry'`) now writes a trace for device tests too, and `screenshot` and `video` take effect. A leftover top-level `device`, `platform`, `buildPath`, `appBundleId` or `actionTimeout` now applies to those projects; move such keys into the projects that need them, or delete them.

Configs with no top-level `use` and no `video` are unaffected.
