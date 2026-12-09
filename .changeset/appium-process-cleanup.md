---
'@tulip/appwright': patch
---

Appium is found by looking for `node_modules/appium` on disk, at or above the working directory and then in appwright's own install, and runs from its `bin.appium` entry. Node's global folders (`NODE_PATH`, `~/.node_modules`) can no longer supply it, and a package `exports` map does not get in the way. A copy whose entry file is missing, for example after an interrupted install, is skipped with a warning. Installs without `node_modules` folders (Yarn PnP) fall back to Node's resolver for appwright's own Appium. When none is found, the error says where it looked.

Once the server is up, its output is only logged. Before, a later `EADDRINUSE` line, for example from a session's chromedriver, killed the running shared server. Startup output is now matched line by line, so a ready line split across two output chunks no longer leads to a 60 s timeout and a killed server.

On exit, a still-running Appium is now SIGKILLed even after it was sent SIGTERM, for example a second Ctrl+C during teardown's 5 s grace. That frees the port, but Appium does not get to delete its sessions, so WebDriverAgent's `xcodebuild` or chromedriver can outlive it.

If global setup fails after Appium started or an emulator booted, for example a later `--project` failing validation, both are now stopped before the error is reported. Before, they kept running.
