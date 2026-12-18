---
'@tulip/appwright': patch
---

The shared Appium server now runs with `node --unhandled-rejections=warn`. With Appium 3, an Android device that stops answering `adb shell` makes a session's cleanup throw from base-driver's `newCommandTimeout` timer, where nothing catches it, and Node exited. That took the server down, and every remaining test failed with "Appium server on port 4723 is not responding". Appium now logs the rejection and keeps serving. `@appium/base-driver` 11 (Appium 4) catches it itself.

Before each Android session, the `emulator` and `local-device` providers check that `adb shell` answers on the device. If it does not, Appwright runs `adb reconnect` for that device. If that does not help, it saves a screenshot of an emulator's display from its console, then restarts the adb server when no other device is connected. If the device still does not answer, Appwright, for emulators, stops it through the emulator console and boots the same AVD on the same port again. A new optional `emulatorArgs` on a `device.devices` entry gives the flags to boot it with. Appwright uses them for its own boots too. Physical devices that do not answer now fail with a clear error instead of an adb timeout from inside Appium.
