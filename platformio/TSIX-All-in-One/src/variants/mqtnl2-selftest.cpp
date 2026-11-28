// ─────────────────────────────────────────────────────────────
// VARIAN: mqtnl2-selftest — jalankan vektor uji MQTNL2 di device.
//
// Tidak butuh WiFi/MQTT. Hasil dicetak di Serial (115200):
//   PASS/FAIL per pemeriksaan, lalu "MQTNL2 SELFTEST: ALL PASS" atau
//   "MQTNL2 SELFTEST: N FAILED".
// Vektor = src/common/mqtnl2/test-vectors.json (sama dengan uji node), lewat
// mqtnl2_vectors.h (scripts/mqtnl2-vectors-c.ts).
// ─────────────────────────────────────────────────────────────
#include <Arduino.h>
#include <string.h>
#include "mqtnl2.h"
#include "mqtnl2_vectors.h"

static int failures = 0;
static int checks = 0;

static void check(bool ok, const char *what)
{
  checks++;
  if (!ok)
    failures++;
  Serial.printf("%s  %s\n", ok ? "PASS" : "FAIL", what);
}

static void printHex(const char *label, const uint8_t *b, size_t n)
{
  Serial.printf("      %s: ", label);
  for (size_t i = 0; i < n; i++)
    Serial.printf("%02x", b[i]);
  Serial.println();
}

static void vectorKey(void *ctx, const char *src, uint8_t out[mqtnl2::KEY_BYTES])
{
  mqtnl2::senderKey((const uint8_t *)ctx, src, out);
}

static void runSelftest()
{
  using namespace mqtnl2;
  Serial.println("\n== MQTNL2 SELFTEST ==");

  // 1. Kode bergabung
  uint8_t secret[SECRET_BYTES];
  check(decodeJoinCode(V_JOIN_CODE, secret) && memcmp(secret, V_SECRET, 32) == 0, "join code -> secret");
  char typo[sizeof(V_JOIN_CODE)];
  strcpy(typo, V_JOIN_CODE);
  typo[strlen(typo) - 1] = typo[strlen(typo) - 1] == 'a' ? 'b' : 'a';
  uint8_t dummy[SECRET_BYTES];
  check(!decodeJoinCode(typo, dummy), "join code typo rejected (checksum)");
  check(!decodeJoinCode("tsixnet1-aaaa", dummy), "join code wrong prefix rejected");

  // 2. Turunan kunci
  Network net;
  deriveNetwork(V_SECRET, net);
  check(memcmp(net.id, V_NETWORK_ID, 16) == 0, "networkId (HKDF)");
  check(strcmp(net.idText, V_NETWORK_ID_TEXT) == 0, "networkId base32 text");
  check(memcmp(net.key, V_NETWORK_KEY, 32) == 0, "networkKey (HKDF)");
  for (size_t i = 0; i < V_SENDER_KEY_COUNT; i++)
  {
    uint8_t k[KEY_BYTES];
    senderKey(net.key, V_SENDER_KEYS[i].src, k);
    char what[96];
    snprintf(what, sizeof(what), "senderKey(%s)", V_SENDER_KEYS[i].src);
    bool ok = memcmp(k, V_SENDER_KEYS[i].key, 32) == 0;
    check(ok, what);
    if (!ok)
      printHex("got", k, 32);
  }

  // 3. Frame: seal == wire, open == payload, tamper -> AEAD, replay
  for (size_t i = 0; i < V_FRAME_COUNT; i++)
  {
    const VFrame &f = V_FRAMES[i];
    Header h;
    memset(&h, 0, sizeof(h));
    h.type = f.type;
    h.fmt = f.fmt;
    h.flags = f.flags;
    h.instanceId = f.instanceId;
    h.counter = f.counter;
    strcpy(h.src, f.src);
    strcpy(h.dst, f.dst);
    h.srcPort = f.srcPort;
    h.dstPort = f.dstPort;
    h.fragCount = f.fragCount;
    h.fragIndex = f.fragIndex;
    h.totalSize = f.totalSize;

    uint8_t key[KEY_BYTES];
    senderKey(net.key, f.src, key);
    static uint8_t buf[512];
    size_t n = seal(h, f.payload, f.payloadLen, key, f.topic, buf, sizeof(buf));
    char what[96];
    snprintf(what, sizeof(what), "seal %s == wire", f.name);
    bool sameWire = n == f.wireLen && memcmp(buf, f.wire, n) == 0;
    check(sameWire, what);
    if (!sameWire)
      printHex("got", buf, n);

    memcpy(buf, f.wire, f.wireLen);
    Header got;
    uint8_t *payload = nullptr;
    size_t plen = 0;
    OpenResult r = open(buf, f.wireLen, f.topic, vectorKey, net.key, got, payload, plen);
    snprintf(what, sizeof(what), "open %s == payload", f.name);
    check(r == OPEN_OK && plen == f.payloadLen && memcmp(payload, f.payload, plen) == 0 &&
              got.counter == f.counter && strcmp(got.src, f.src) == 0,
          what);

    // Setiap byte diubah → tidak boleh lolos.
    int leaked = 0;
    for (size_t b = 0; b < f.wireLen; b++)
    {
      memcpy(buf, f.wire, f.wireLen);
      buf[b] ^= 0x01;
      if (open(buf, f.wireLen, f.topic, vectorKey, net.key, got, payload, plen) == OPEN_OK)
        leaked++;
    }
    snprintf(what, sizeof(what), "%s: every flipped byte rejected", f.name);
    check(leaked == 0, what);

    // Topik lain → AEAD gagal.
    memcpy(buf, f.wire, f.wireLen);
    snprintf(what, sizeof(what), "%s: other topic rejected", f.name);
    check(open(buf, f.wireLen, "mqtnl2/aaaaaaaaaaaaaaaaaaaaaaaaaa/kebun", vectorKey, net.key, got, payload, plen) != OPEN_OK,
          what);
  }

  // 4. Anti-replay
  ReplayWindow w;
  check(w.checkAndAccept("rumah", 1, 10), "replay: first counter accepted");
  check(!w.checkAndAccept("rumah", 1, 10), "replay: same counter rejected");
  check(w.checkAndAccept("rumah", 1, 8), "replay: older unseen counter accepted");
  check(w.checkAndAccept("rumah", 2, 10), "replay: other instanceId is a separate window");
  check(w.checkAndAccept("rumah", 1, 200), "replay: jump forward accepted");
  check(!w.checkAndAccept("rumah", 1, 100), "replay: older than window rejected");

  // 5. Alamat
  check(isValidAddress("7f352db1-c787-4976-b441-d1bf7387fe49", false), "address: UUID device id accepted");
  check(!isValidAddress("Kebun", false), "address: uppercase rejected");
  check(!isValidAddress("*", false) && isValidAddress("*", true), "address: broadcast only where allowed");

  if (failures == 0)
    Serial.printf("\nMQTNL2 SELFTEST: ALL PASS (%d checks)\n", checks);
  else
    Serial.printf("\nMQTNL2 SELFTEST: %d FAILED of %d\n", failures, checks);
}

void setup()
{
  Serial.begin(115200);
  delay(1500);
  runSelftest();
}

void loop()
{
  static uint32_t last = 0;
  if (millis() - last > 10000)
  {
    last = millis();
    Serial.printf("MQTNL2 SELFTEST: %s (%d checks) — reset to run again\n", failures ? "FAILED" : "ALL PASS", checks);
  }
}
