// ─────────────────────────────────────────────────────────────
// SECRETS.SAMPLE.H — credential template (COMMITTED).
// Rename this file to `secrets.h` in the `include/` folder, then fill in
// ─────────────────────────────────────────────────────────────

#ifndef TSIX_SECRETS_SAMPLE_H
#define TSIX_SECRETS_SAMPLE_H

#define TSIX_WIFI_SSID "Your WiFi SSID"
#define TSIX_WIFI_PASSWORD "Your WiFi Password"
#define TSIX_MQTT_SERVER "MQTT Broker Address"
#define TSIX_MQTT_PORT 1883
#define TSIX_API_KEY "<64 char hex key>"

// ── MQTNL2 (lapisan jaringan terenkripsi) ──
// Kode bergabung jaringan, dari node TSIX: `sudo tsix-net show`.
// Setara password jaringan: jangan di-commit. Didefinisikan = device memakai
// MQTNL2 (semua kanal); tidak didefinisikan = MQTNL 1.x.
// ID device (NODE_ID / TSIX_DEVICE_ID) harus 1-63 huruf kecil, angka, '.', '_', '-'.
// #define TSIX_NETWORK_CODE "tsixnet2-..."

// ── Lantana V2 ──
// AccessKey diterbitkan Lantana: `lantana-ctl account key-issue <akun>`.
// deviceId diterbitkan saat `lantana-ctl device add <akun>`.
#define TSIX_ACCOUNT_ID    "juragan"
#define TSIX_DEVICE_ID     "7f352db1-c787-4976-b441-d1bf7387fe49"
#define TSIX_ACCESS_KEY    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Fingerprint public key server (16 hex char, HURUF BESAR) untuk pinning di
// ESP32 (mode RSA). Lihat: `lantana-ctl server fingerprint`.
// Kosongkan "" untuk sekadar mencetak peringatan tanpa menolak.
#define TSIX_LANTANA_FINGERPRINT ""

#endif // TSIX_SECRETS_SAMPLE_H
