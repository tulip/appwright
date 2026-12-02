---
'@tulip/appwright': patch
---

Appium is found on disk: the project's own `node_modules/appium` at or above the working directory, else appwright's. Node's global folders (`NODE_PATH`, `~/.node_modules`) are not searched, and a package `exports` map does not get in the way. The server and the driver commands run Appium's `bin.appium` with the current Node rather than through `npx`, so the startup-timeout, port-clash and exit-guard kills reach Appium itself and free its port. If no Appium is found, the error says where it looked.

Once the server is up, its output is only logged. Before, a later `EADDRINUSE` line, for example from a session's chromedriver, killed the running shared server. Startup output is now matched line by line, so a ready line split across two output chunks no longer leads to a 60 s timeout and a killed server.

On exit, a still-running Appium is now SIGKILLed even after it was sent SIGTERM, for example a second Ctrl+C during teardown's 5 s grace. That frees the port, but Appium does not get to delete its sessions, so WebDriverAgent's `xcodebuild` or chromedriver can outlive it.

If global setup fails after Appium started or an emulator booted, for example a later `--project` failing validation, both are now stopped before the error is reported. Before, they kept running.
