120mm 0.3.0 — Yuwell BP-YE630CR support alongside Omron X1-G.

- Added Yuwell BP-YE630CR support over standard Bluetooth SIG Blood Pressure Service (`0x1810`), including RACP history sync, fast incremental sync, live cuff pressure (`0x2A36`), final measurement notifications (`0x2A35`), and battery level (`0x180F`).
- Added multi-device BLE discovery and Android adapter support (`writeValueWithResponse`, `manufacturer_name_string`, non-bonded YE630CR connection) while keeping the Omron X1-G / SI.W03.01.00 protocol guard and archive compatibility unchanged.
- Multi-device journal storage, export, and import preserve all existing archive field names.

**Download:** `120mm-0.3.0.apk` for installation on Android 7.0 or later. The `.aab` file is intended for Play Console, not direct installation. SHA-256 checksums are provided for both files.

**Supported devices:** Omron X1-G with firmware SI.W03.01.00 and Yuwell BP-YE630CR. Other models and firmware versions are not supported. Bluetooth LE is required; live measurement monitoring requires the app to remain open. This is an independent project, not an official manufacturer app.

No account or developer-operated cloud synchronization is required. Privacy policy: https://bruno-ntmr.github.io/120mm/

GitHub Actions runs tests, Android lint, release builds and signature verification. Yuwell BP-YE630CR has been verified via Web Bluetooth; this Android 0.3.0 build has not yet been tested on a physical Android phone.
