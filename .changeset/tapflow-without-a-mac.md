---
"@tapflowio/agent-core": minor
"@tapflowio/android-agent": minor
"@tapflowio/relay": patch
"tapflow": minor
---

tapflow installs and runs on Linux and Windows, with no Mac in the picture.

`npm install -g tapflow` failed on both with `EBADPLATFORM`: the iOS agent is a macOS-only package and was a required dependency. It is optional now, and the CLI imports it only on a Mac, so npm skips it elsewhere and Android, the relay and the dashboard install and run.

Android emulators on those hosts stream through scrcpy from the start rather than failing to spawn the Mac's encoder and falling back; the emulator's gRPC port is looked up in the directory each platform writes it to; the emulator process probe has a Windows path and the GPU mode a Linux one; machine id, keep-awake and memory pressure work on both; and the rathole tunnel client runs on Windows.
