#ifndef TSIXLIB_H
#define TSIXLIB_H

#include <Arduino.h>
#if defined(ESP8266)
#include <ESP8266WiFi.h>
#else
#include <WiFi.h>
#endif
#include <WiFiClient.h>
#include <PubSubClient.h>
#include <ChaChaPoly.h>
#include "mqtnl2.h"

// ── MQTNL crypto constants (ChaCha20-Poly1305) ──
#define TSIX_KEY_SIZE    32   // session key (bytes) — apiKey hex = 64 chars
#define TSIX_NONCE_SIZE  12   // IV (bytes)
#define TSIX_TAG_SIZE    16   // auth tag (bytes)

// MQTNL protocol constants (1.x memakai DATA = 0x0A; MQTNL2 memakai 0x00, lihat mqtnl2.h)
#define TSIX_FLAG_DATA           0x0A
#define TSIX_FLAG_PING_REQUEST   0x01
#define TSIX_FLAG_PING_REPLY     0x02
#define TSIX_FLAG_BROADCAST_PING 0x03
#define TSIX_FLAG_BROADCAST_REPLY 0x04
#define TSIX_PING_PORT           65535
#define TSIX_BROADCAST_PORT      65534

// MQTNL wire magic bytes (deteksi protocol per-paket)
#define TSIX_MAGIC_JSON    0x5B  // '[' — JSON v1.0
#define TSIX_MAGIC_RAW     0x42  // 'B'  — biner OTA v1.1 (plain)
#define TSIX_MAGIC_BINFEO  0x66  // 'f'  — biner tersandi v1.2 (Binfeo)

// MQTNL2: blok counter (spec §5.1). Hanya urusan pengirim; besar = flash jarang ditulis.
#ifndef TSIX_MQTNL2_COUNTER_BLOCK
#define TSIX_MQTNL2_COUNTER_BLOCK 16384
#endif
// ESP8266: lokasi state MQTNL2 di EEPROM (24 byte). Aplikasi yang memakai EEPROM
// sendiri harus menghindari rentang ini.
#ifndef TSIX_MQTNL2_EEPROM_OFFSET
#define TSIX_MQTNL2_EEPROM_OFFSET 0
#endif
#ifndef TSIX_EEPROM_SIZE
#define TSIX_EEPROM_SIZE 512
#endif
// Payload terbesar per frame MQTNL2 yang dikirim/diterima device (tanpa fragmentasi).
#define TSIX_MQTNL2_MAX_PAYLOAD 5120

// Callback signatures
typedef void (*TSIXEncryptedCb)(const char *srcAddress, int srcPort, const char *payload);
/** Pesan JSON plaintext (pesan kontrol handshake). */
typedef void (*TSIXPlainCb)(const char *srcAddress, int srcPort, const char *json);
typedef void (*TSIXRawCb)(const char *srcAddress, int srcPort, const uint8_t *payload, size_t length);

/**
 * TSIX — library MQTNL terpadu untuk ESP8266 / ESP32.
 *
 * Menggabungkan (dan memperbaiki) `noslib` (kanal JSON terenkripsi MQTNL v1.0)
 * dan `TSIXSocket` (kanal biner MQTNL v1.1 untuk OTA/raw) jadi satu class:
 *
 *   - sendEncrypted() → publish ke "mqtnl@1.0/<dst>" (JSON + ChaCha20-Poly1305 hex)
 *   - sendBinfeo()    → publish ke "mqtnl@1.2/<dst>" (biner TERSANDI, magic 0x66)
 *   - sendRaw()       → publish ke "mqtnl@1.1/<dst>" (paket biner 0x42, plain)
 *   - onEncryptedMessage() / onBinfeoMessage() / onRawMessage() → callback sesuai kanal
 *   - Auto-respond PING & BROADCAST_SCAN (seperti kernel TSIX)
 *   - WiFi connect + MQTT reconnect + subscribe (1.0, 1.1, 1.2; id sendiri + "*")
 *
 * MQTNL2 (lapisan jaringan terenkripsi, wiki/mqtnl2-spec.md): panggil
 * `useNetwork(TSIX_NETWORK_CODE)` sebelum `begin()`. Setelah itu SEMUA kanal di
 * atas berjalan lewat frame MQTNL2 (dua topik: `mqtnl2/<networkId>/<id>` dan broadcast `*`);
 * API dan callback tidak berubah. Tanpa `useNetwork()` perilaku 1.x tetap.
 */
class TSIX
{
public:
  TSIX(const char *id, uint16_t port, const char *apiKeyHex, const char *mqttServer, int mqttPort);
  void init(const char *id, uint16_t port, const char *apiKeyHex, const char *mqttServer, int mqttPort);

  // ── WiFi ──
  bool connectWiFi(const char *ssid, const char *password, uint32_t timeoutMs = 20000);
  bool wifiConnected() { return WiFi.status() == WL_CONNECTED; }

  // ── MQTT / MQTNL ──
  bool begin();           // set server + buffer + connect + subscribe
  void loop();            // jaga koneksi + dispatch paket masuk
  bool mqttConnected() { return mqttClient.connected(); }

  // ── MQTNL2 ──
  /** Aktifkan MQTNL2 dengan kode bergabung ("tsixnet2-…"). Panggil sebelum begin(). */
  bool useNetwork(const char *joinCode);
  bool networkEnabled() const { return net != nullptr; }
  /** networkId (base32, 26 karakter) atau "" bila MQTNL 1.x. */
  const char *networkId() const;
  struct NetworkStats
  {
    uint32_t rx, tx, dropAead, dropReplay, dropMalformed, dropForeign, dropFragmented;
    bool addressConflict;
  };
  NetworkStats networkStats() const;

  // ── Kanal v1.0: JSON terenkripsi (ChaCha20-Poly1305) ──
  bool sendEncrypted(const char *dstAddress, int dstPort, const char *payload);
  bool encryptPayloadHex(const char *payload, char *out, size_t outCap);

  // ── Kanal v1.1: biner plain (untuk OTA / raw) ──
  bool sendRaw(const char *dstAddress, int dstPort, const uint8_t *payload, size_t length);
  bool sendRaw(const char *dstAddress, int dstPort, const char *payload)
  {
    return sendRaw(dstAddress, dstPort, (const uint8_t *)payload, strlen(payload));
  }

  // ── Kanal v1.2: biner TERSANDI (Binfeo) — payload dienkripsi oleh library,
  //    wire berisi nonce[12]+tag[16]+cipher; RX diterima sebagai byte mentah ──
  bool sendBinfeo(const char *dstAddress, int dstPort, const uint8_t *payload, size_t length);
  bool sendBinfeo(const char *dstAddress, int dstPort, const char *payload)
  {
    return sendBinfeo(dstAddress, dstPort, (const uint8_t *)payload, strlen(payload));
  }

  // ── Pesan kontrol plaintext (HELLO/CHALLENGE/KEYSET/AUTH/LANTANA_NACK) ──
  bool sendPlain(const char *dstAddress, int dstPort, const char *payload);

  // ── Ganti session key saat runtime (hasil handshake) ──
  void setSessionKey(const uint8_t *key);
  void setSessionKeyHex(const char *hex);

  // ── Callbacks ──
  void onPlainMessage(TSIXPlainCb cb) { plainCb = cb; }
  void onEncryptedMessage(TSIXEncryptedCb cb) { encCb = cb; }
  void onBinfeoMessage(TSIXRawCb cb) { binfeoCb = cb; }
  void onRawMessage(TSIXRawCb cb) { rawCb = cb; }

  // ── Helpers ──
  static bool hexToBytes(const char *hex, uint8_t *out, size_t outLen);
  static size_t bytesToHex(const uint8_t *in, size_t inLen, char *out, size_t outCap);
  /** Byte acak dari RNG HARDWARE (ESP32 esp_random, ESP8266 RANDOM_REG32), bukan random(). */
  static void randomBytes(uint8_t *out, size_t n);
  const char *getID() { return id.c_str(); }
  uint16_t getPort() { return port; }

private:
  String id;
  uint16_t port;
  const char *apiKey;      // string hex 64 char (kunci ChaCha20)
  const char *mqttServer;
  int mqttPort;

  uint8_t keyBytes[TSIX_KEY_SIZE];
  uint8_t tag[TSIX_TAG_SIZE];

  static TSIX *instance;
  WiFiClient espClient;
  PubSubClient mqttClient;

  TSIXEncryptedCb encCb;
  TSIXPlainCb plainCb;
  TSIXRawCb binfeoCb;
  TSIXRawCb rawCb;

  struct NetState;
  NetState *net = nullptr;
  bool sendFrame(const char *dst, uint16_t dstPort, uint8_t type, uint8_t fmt, uint8_t flags,
                 const uint8_t *payload, size_t len);
  void handleMqtnl2(const char *topic, const byte *payload, unsigned int length);
  void mqtnl2Loop();
  bool reserveCounterBlock();
  static void mqtnl2KeyFor(void *ctx, const char *src, uint8_t out[mqtnl2::KEY_BYTES]);
  void deliverEncryptedHex(const char *src, int srcPort, const char *message);
  void deliverBinfeo(const char *src, int srcPort, const uint8_t *body, size_t len);

  bool encrypt(const uint8_t *in, uint8_t *out, const uint8_t *nonce, size_t len);
  bool decrypt(const uint8_t *in, uint8_t *out, const uint8_t *nonce, const uint8_t *tagBytes, size_t len);

  static void mqttCallback(char *topic, byte *payload, unsigned int length);
  void handleV1(const char *topic, byte *payload, unsigned int length);   // JSON terenkripsi
  void handleV11(const char *topic, byte *payload, unsigned int length);  // biner plain OTA
  void handleV12(const char *topic, byte *payload, unsigned int length);  // biner tersandi (Binfeo)

  void connectMQTT();
  void sendPong(const char *dstAddress, int dstPort, uint8_t flag);
  void sendPongBinfeo(const char *dstAddress, int dstPort, uint8_t flag);
  void sendPongRaw(const char *dstAddress, int dstPort, uint8_t flag);
  bool publishBinary(const char *topicPrefix, uint8_t magic, const char *dstAddress,
                     int dstPort, uint8_t flag, const uint8_t *payload, size_t length);
};

#include "tsixota.h" // class TSIXOTA — state machine OTA (kanal biner v1.1)

#endif // TSIXLIB_H
