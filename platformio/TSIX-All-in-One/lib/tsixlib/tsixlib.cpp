#include "tsixlib.h"
#include <stdlib.h>
#include <string.h>
#if defined(ESP8266)
#include <EEPROM.h>
#else
#include <Preferences.h>
#include <esp_random.h>
#endif

TSIX *TSIX::instance = nullptr;

// ============================================================
// MQTNL2 state (dialokasikan hanya bila useNetwork() dipanggil)
// ============================================================
struct TSIX::NetState
{
  mqtnl2::Network keys;
  uint8_t ownKey[mqtnl2::KEY_BYTES]; // senderKey(id) — dipakai untuk setiap frame keluar
  uint32_t instanceId;
  uint64_t nextCounter;
  uint64_t blockEnd; // counter pertama yang BELUM dicadangkan
  mqtnl2::ReplayWindow replay;
  // Cache senderKey pengirim lain (HKDF per frame terlalu mahal di ESP8266).
  struct KeyCache
  {
    char src[mqtnl2::MAX_ADDRESS + 1];
    uint8_t key[mqtnl2::KEY_BYTES];
    uint32_t lastUse;
  } cache[4];
  uint32_t cacheTick;
  char topicSelf[8 + mqtnl2::NETWORK_ID_TEXT + mqtnl2::MAX_ADDRESS + 2];
  char topicAll[8 + mqtnl2::NETWORK_ID_TEXT + 3];
  NetworkStats stats;
  uint8_t probesSent;
  uint32_t nextProbeAt;
};

// ============================================================
// Constructor / init
// ============================================================
TSIX::TSIX(const char *id, uint16_t port, const char *apiKeyHex, const char *mqttServer, int mqttPort)
    : id(id), port(port), apiKey(apiKeyHex), mqttServer(mqttServer), mqttPort(mqttPort), plainCb(nullptr),
      mqttClient(espClient), encCb(nullptr), rawCb(nullptr)
{
  memset(keyBytes, 0, sizeof(keyBytes));
  if (apiKey)
    hexToBytes(apiKey, keyBytes, sizeof(keyBytes));
}

void TSIX::init(const char *id, uint16_t port, const char *apiKeyHex, const char *mqttServer, int mqttPort)
{
  this->id = id;
  this->port = port;
  this->apiKey = apiKeyHex;
  this->mqttServer = mqttServer;
  this->mqttPort = mqttPort;
  memset(keyBytes, 0, sizeof(keyBytes));
  if (apiKey)
    hexToBytes(apiKey, keyBytes, sizeof(keyBytes));
}

// ============================================================
// Helpers
// ============================================================
bool TSIX::hexToBytes(const char *hex, uint8_t *out, size_t outLen)
{
  if (!hex)
    return false;
  size_t len = strlen(hex);
  if (len != outLen * 2)
    return false;
  for (size_t i = 0; i < outLen; i++)
  {
    char hi = hex[i * 2], lo = hex[i * 2 + 1];
    auto nibble = [](char c) -> uint8_t
    {
      if (c >= '0' && c <= '9') return (uint8_t)(c - '0');
      if (c >= 'a' && c <= 'f') return (uint8_t)(c - 'a' + 10);
      if (c >= 'A' && c <= 'F') return (uint8_t)(c - 'A' + 10);
      return 0;
    };
    out[i] = (uint8_t)((nibble(hi) << 4) | nibble(lo));
  }
  return true;
}

size_t TSIX::bytesToHex(const uint8_t *in, size_t inLen, char *out, size_t outCap)
{
  static const char h[] = "0123456789abcdef";
  if (outCap < inLen * 2 + 1)
    return 0;
  for (size_t i = 0; i < inLen; i++)
  {
    out[i * 2] = h[(in[i] >> 4) & 0x0F];
    out[i * 2 + 1] = h[in[i] & 0x0F];
  }
  out[inLen * 2] = '\0';
  return inLen * 2;
}

void TSIX::randomBytes(uint8_t *out, size_t n)
{
  // RNG hardware langsung (spec §5.2). Jangan random(): di ESP8266 ia pindah ke
  // PRNG software begitu ada kode yang memanggil randomSeed(). Nonce sesi dan
  // instanceId bergantung pada ini.
  size_t i = 0;
  while (i < n)
  {
#if defined(ESP8266)
    uint32_t r = RANDOM_REG32;
#else
    uint32_t r = esp_random();
#endif
    for (int b = 0; b < 4 && i < n; b++, i++)
      out[i] = (uint8_t)(r >> (8 * b));
  }
}

// ============================================================
// WiFi
// ============================================================
bool TSIX::connectWiFi(const char *ssid, const char *password, uint32_t timeoutMs)
{
  if (WiFi.status() == WL_CONNECTED)
    return true;
  WiFi.disconnect();
  WiFi.begin(ssid, password);
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs)
    delay(200);
  return WiFi.status() == WL_CONNECTED;
}

// ============================================================
// MQTT
// ============================================================
bool TSIX::begin()
{
  instance = this;
  mqttClient.setServer(mqttServer, mqttPort);
  mqttClient.setCallback(mqttCallback);
  // Buffer besar untuk menerima chunk OTA biner (sampai ~6KB).
  mqttClient.setBufferSize(6144);
  connectMQTT();
  return mqttClient.connected();
}

void TSIX::loop()
{
  if (!mqttClient.connected())
  {
    static uint32_t lastTry = 0;
    uint32_t now = millis();
    if (now - lastTry > 5000)
    {
      lastTry = now;
      connectMQTT();
    }
    return;
  }
  mqttClient.loop();
  if (net)
    mqtnl2Loop();
}

void TSIX::connectMQTT()
{
  if (mqttClient.connected())
    return;
  if (!mqttClient.connect(id.c_str()))
    return;

  if (net)
  {
    // MQTNL2: tepat dua topik (spec §3.4). Kanal 1.x tidak didengar sama sekali.
    mqttClient.subscribe(net->topicSelf);
    mqttClient.subscribe(net->topicAll);
    return;
  }

  // Subscribe kanal v1.0 (JSON terenkripsi), v1.1 (biner/OTA), v1.2 (Binfeo)
  String t;
  t = "mqtnl@1.0/" + id;   mqttClient.subscribe(t.c_str());
  t = "mqtnl@1.0/*";       mqttClient.subscribe(t.c_str());
  t = "mqtnl@1.1/" + id;   mqttClient.subscribe(t.c_str());
  t = "mqtnl@1.1/*";       mqttClient.subscribe(t.c_str());
  t = "mqtnl@1.2/" + id;   mqttClient.subscribe(t.c_str());
  t = "mqtnl@1.2/*";       mqttClient.subscribe(t.c_str());
}

// ============================================================
// Crypto (ChaCha20-Poly1305)
// ============================================================
bool TSIX::encrypt(const uint8_t *in, uint8_t *out, const uint8_t *nonce, size_t len)
{
  ChaChaPoly chacha;
  chacha.clear();
  chacha.setKey(keyBytes, TSIX_KEY_SIZE);
  chacha.setIV(nonce, TSIX_NONCE_SIZE);
  chacha.encrypt(out, in, len);
  chacha.computeTag(tag, sizeof(tag));
  return true;
}

bool TSIX::decrypt(const uint8_t *in, uint8_t *out, const uint8_t *nonce, const uint8_t *tagBytes, size_t len)
{
  ChaChaPoly chacha;
  chacha.clear();
  chacha.setKey(keyBytes, TSIX_KEY_SIZE);
  chacha.setIV(nonce, TSIX_NONCE_SIZE);
  chacha.decrypt(out, in, len);
  // checkTag = perbandingan waktu-konstan (memcmp bocor lewat waktu).
  bool ok = chacha.checkTag(tagBytes, TSIX_TAG_SIZE);
  chacha.clear();
  return ok;
}

void TSIX::setSessionKey(const uint8_t *key)
{
  if (key)
    memcpy(keyBytes, key, TSIX_KEY_SIZE);
}

void TSIX::setSessionKeyHex(const char *hex)
{
  if (hex)
    hexToBytes(hex, keyBytes, sizeof(keyBytes));
}

bool TSIX::encryptPayloadHex(const char *payload, char *out, size_t outCap)
{
  if (!payload || !out)
    return false;

  size_t payloadLen = strlen(payload);
  size_t wireLen = TSIX_NONCE_SIZE + TSIX_TAG_SIZE + payloadLen;
  if (payloadLen > 4096 || outCap < wireLen * 2 + 1)
    return false;

  uint8_t nonce[TSIX_NONCE_SIZE];
  randomBytes(nonce, sizeof(nonce));

  uint8_t *cipher = (uint8_t *)malloc(payloadLen ? payloadLen : 1);
  if (!cipher)
    return false;
  encrypt((const uint8_t *)payload, cipher, nonce, payloadLen);

  size_t offset = bytesToHex(nonce, sizeof(nonce), out, outCap);
  offset += bytesToHex(tag, sizeof(tag), out + offset, outCap - offset);
  offset += bytesToHex(cipher, payloadLen, out + offset, outCap - offset);
  free(cipher);
  return offset == wireLen * 2;
}

// ============================================================
// Kanal v1.0 — JSON terenkripsi
// ============================================================

/**
 * sendPlain(): publish JSON MQTNL v1.0 TANPA enkripsi (pesan kontrol
 * handshake). Isi payload di-escape agar koma di dalam JSON tidak memecah
 * field wire protocol.
 */
bool TSIX::sendPlain(const char *dstAddress, int dstPort, const char *payload)
{
  if (!mqttClient.connected() || !payload || !dstAddress)
    return false;

  if (net) // MQTNL2: teks apa adanya (tidak perlu escape JSON), tanpa lapisan sesi
    return sendFrame(dstAddress, dstPort, mqtnl2::T_DATA, mqtnl2::FMT_TEXT, 0,
                     (const uint8_t *)payload, strlen(payload));

  size_t len = strlen(payload);
  char *escaped = (char *)malloc(len * 2 + 1);
  if (!escaped)
    return false;
  char *w = escaped;
  for (const char *r = payload; *r; r++)
  {
    if (*r == '"' || *r == '\\')
      *w++ = '\\';
    *w++ = *r;
  }
  *w = '\0';

  size_t cap = 64 + id.length() + strlen(dstAddress) + strlen(escaped);
  char *json = (char *)malloc(cap);
  if (!json)
  {
    free(escaped);
    return false;
  }
  snprintf(json, cap, "[\"%s\",%u,\"%s\",%d,1,0,%u,0,0,\"%s\"]",
           id.c_str(), (unsigned)port, dstAddress, dstPort,
           (unsigned)strlen(escaped), escaped);

  String topic = "mqtnl@1.0/";
  topic += dstAddress;
  bool ok = mqttClient.beginPublish(topic.c_str(), strlen(json), false) &&
            mqttClient.write((uint8_t *)json, strlen(json)) == strlen(json) &&
            mqttClient.endPublish();

  free(escaped);
  free(json);
  return ok;
}
bool TSIX::sendEncrypted(const char *dstAddress, int dstPort, const char *payload)
{
  if (!mqttClient.connected() || !payload)
    return false;

  size_t payloadLen = strlen(payload);
  if (payloadLen > 4096)
    return false; // guard — untuk data besar pakai sendRaw (biner)

  if (net)
  {
    // MQTNL2: isi sesi sama dengan 1.x (hex nonce||tag||cipher), dibawa frame TEXT.
    size_t cap = (TSIX_NONCE_SIZE + TSIX_TAG_SIZE + payloadLen) * 2 + 1;
    char *hex = (char *)malloc(cap);
    if (!hex)
      return false;
    bool ok = encryptPayloadHex(payload, hex, cap) &&
              sendFrame(dstAddress, dstPort, mqtnl2::T_DATA, mqtnl2::FMT_TEXT, mqtnl2::F_SESSION_ENCRYPTED,
                        (const uint8_t *)hex, strlen(hex));
    free(hex);
    return ok;
  }

  uint8_t nonce[TSIX_NONCE_SIZE];
  randomBytes(nonce, sizeof(nonce));

  uint8_t *cipher = (uint8_t *)malloc(payloadLen ? payloadLen : 1);
  if (!cipher)
    return false;
  encrypt((const uint8_t *)payload, cipher, nonce, payloadLen);

  // payloadHex = nonceHex(24) + tagHex(32) + cipherHex(2*len)
  size_t hexLen = TSIX_NONCE_SIZE * 2 + TSIX_TAG_SIZE * 2 + payloadLen * 2;
  char *payloadHex = (char *)malloc(hexLen + 1);
  if (!payloadHex)
  {
    free(cipher);
    return false;
  }
  char nonceHex[TSIX_NONCE_SIZE * 2 + 1];
  char tagHex[TSIX_TAG_SIZE * 2 + 1];
  bytesToHex(nonce, TSIX_NONCE_SIZE, nonceHex, sizeof(nonceHex));
  bytesToHex(tag, TSIX_TAG_SIZE, tagHex, sizeof(tagHex));
  char *p = payloadHex;
  memcpy(p, nonceHex, TSIX_NONCE_SIZE * 2); p += TSIX_NONCE_SIZE * 2;
  memcpy(p, tagHex, TSIX_TAG_SIZE * 2);     p += TSIX_TAG_SIZE * 2;
  bytesToHex(cipher, payloadLen, p, hexLen - TSIX_NONCE_SIZE * 2 - TSIX_TAG_SIZE * 2 + 1);
  free(cipher);

  // Format JSON MQTNL v1.0: [src,srcPort,dst,dstPort,count,idx,size,flag,fwd,"hex"]
  size_t jsonCap = 64 + id.length() + strlen(dstAddress) + hexLen;
  char *json = (char *)malloc(jsonCap);
  if (!json)
  {
    free(payloadHex);
    return false;
  }
  snprintf(json, jsonCap, "[\"%s\",%u,\"%s\",%d,1,0,%u,0,0,\"%s\"]",
           id.c_str(), (unsigned)port, dstAddress, dstPort, (unsigned)hexLen, payloadHex);

  String topic = "mqtnl@1.0/";
  topic += dstAddress;
  bool ok = mqttClient.beginPublish(topic.c_str(), strlen(json), false) &&
            mqttClient.write((uint8_t *)json, strlen(json)) == strlen(json) &&
            mqttClient.endPublish();

  free(payloadHex);
  free(json);
  return ok;
}

// ============================================================
// Kanal v1.1 — biner plain (OTA / raw) & v1.2 — biner tersandi (Binfeo)
// ============================================================
bool TSIX::sendRaw(const char *dstAddress, int dstPort, const uint8_t *payload, size_t length)
{
  if (net) // MQTNL2: byte persis (OTA), tanpa lapisan sesi
    return sendFrame(dstAddress, dstPort, mqtnl2::T_DATA, mqtnl2::FMT_BYTES, 0, payload, length);
  return publishBinary("mqtnl@1.1/", TSIX_MAGIC_RAW, dstAddress, dstPort, TSIX_FLAG_DATA, payload, length);
}

bool TSIX::sendBinfeo(const char *dstAddress, int dstPort, const uint8_t *payload, size_t length)
{
  if (!mqttClient.connected())
    return false;

  // Enkripsi payload → wire berisi nonce[12] + tag[16] + cipher (RAW bytes,
  // bukan hex) — format yang sama dgn server Binfeo (securePacketOutRaw).
  uint8_t nonce[TSIX_NONCE_SIZE];
  randomBytes(nonce, sizeof(nonce));
  uint8_t *cipher = (uint8_t *)malloc(length ? length : 1);
  if (!cipher)
    return false;
  encrypt(payload, cipher, nonce, length); // set member `tag`

  size_t bodyLen = TSIX_NONCE_SIZE + TSIX_TAG_SIZE + length;
  uint8_t *body = (uint8_t *)malloc(bodyLen ? bodyLen : 1);
  if (!body)
  {
    free(cipher);
    return false;
  }
  memcpy(body, nonce, TSIX_NONCE_SIZE);
  memcpy(body + TSIX_NONCE_SIZE, tag, TSIX_TAG_SIZE);
  if (length)
    memcpy(body + TSIX_NONCE_SIZE + TSIX_TAG_SIZE, cipher, length);
  free(cipher);

  bool ok = net ? sendFrame(dstAddress, dstPort, mqtnl2::T_DATA, mqtnl2::FMT_BYTES, mqtnl2::F_SESSION_ENCRYPTED,
                            body, bodyLen)
                : publishBinary("mqtnl@1.2/", TSIX_MAGIC_BINFEO, dstAddress, dstPort, TSIX_FLAG_DATA, body, bodyLen);
  free(body);
  return ok;
}

bool TSIX::publishBinary(const char *topicPrefix, uint8_t magic, const char *dstAddress,
                         int dstPort, uint8_t flag, const uint8_t *payload, size_t length)
{
  if (!mqttClient.connected())
    return false;

  size_t sAddrLen = id.length();
  size_t dAddrLen = strlen(dstAddress);
  size_t headerSize = 2 + 1 + sAddrLen + 2 + 1 + dAddrLen + 2 + 2 + 2 + 4 + 1 + 1;
  size_t totalLen = headerSize + length;

  String topic = topicPrefix;
  topic += dstAddress;

  if (!mqttClient.beginPublish(topic.c_str(), totalLen, false))
    return false;

  mqttClient.write(magic);                    // Magic (0x42 OTA / 0x66 Binfeo)
  mqttClient.write(0x01);                     // Proto ver
  mqttClient.write((uint8_t)sAddrLen);        // src len
  mqttClient.print(id);                       // src addr
  mqttClient.write((uint8_t)(port & 0xFF));   // src port LE
  mqttClient.write((uint8_t)((port >> 8) & 0xFF));
  mqttClient.write((uint8_t)dAddrLen);        // dst len
  mqttClient.print(dstAddress);               // dst addr
  mqttClient.write((uint8_t)(dstPort & 0xFF));// dst port LE
  mqttClient.write((uint8_t)((dstPort >> 8) & 0xFF));
  mqttClient.write(0x01); mqttClient.write(0x00); // packetCount=1, index=0
  mqttClient.write(0x00); mqttClient.write(0x00); // (index word, 2 byte)
  // dataSize (payload) 4 byte LE
  uint32_t ds = (uint32_t)length;
  mqttClient.write((uint8_t)(ds & 0xFF));
  mqttClient.write((uint8_t)((ds >> 8) & 0xFF));
  mqttClient.write((uint8_t)((ds >> 16) & 0xFF));
  mqttClient.write((uint8_t)((ds >> 24) & 0xFF));
  mqttClient.write(flag);                      // flag (DATA / PING_REPLY / dll)
  mqttClient.write(0x00);                     // forwarded
  if (length)
    mqttClient.write(payload, length);        // payload

  return mqttClient.endPublish();
}

void TSIX::sendPongBinfeo(const char *dstAddress, int dstPort, uint8_t flag)
{
  if (!mqttClient.connected())
    return;
  publishBinary("mqtnl@1.2/", TSIX_MAGIC_BINFEO, dstAddress, dstPort, flag, nullptr, 0);
}

void TSIX::sendPongRaw(const char *dstAddress, int dstPort, uint8_t flag)
{
  if (!mqttClient.connected())
    return;
  publishBinary("mqtnl@1.1/", TSIX_MAGIC_RAW, dstAddress, dstPort, flag, nullptr, 0);
}

// ============================================================
// Dispatch incoming
// ============================================================
void TSIX::mqttCallback(char *topic, byte *payload, unsigned int length)
{
  if (!instance)
    return;
  if (instance->net)
  {
    instance->handleMqtnl2(topic, payload, length);
    return;
  }
  if (strstr(topic, "mqtnl@1.2/"))
    instance->handleV12(topic, payload, length);
  else if (strstr(topic, "mqtnl@1.1/"))
    instance->handleV11(topic, payload, length);
  else
    instance->handleV1(topic, payload, length);
}

void TSIX::handleV1(const char *topic, byte *payload, unsigned int length)
{
  if (length < 4)
    return;
  if (payload[0] != '[')
    return; // bukan JSON MQTNL

  char *buf = (char *)malloc(length + 1);
  if (!buf)
    return;
  memcpy(buf, payload, length);
  buf[length] = '\0';

  // Bersihkan [ ]
  char *json = buf;
  if (json[0] == '[') json++;
  size_t l = strlen(json);
  if (l && json[l - 1] == ']') json[l - 1] = '\0';

  // Split array JSON dengan menghormati string berkutip: payload bisa berisi
  // koma (mis. {"type":"LANTANA_HELLO","accountId":"x"}).
  char *f[10];
  int nf = 0;
  {
    bool inQ = false, esc = false;
    char *start = json;
    for (char *p = json;; p++)
    {
      char ch = *p;
      if (esc)
        esc = false;
      else if (ch == '\\')
        esc = true;
      else if (ch == '"')
        inQ = !inQ;
      else if ((ch == ',' && !inQ) || ch == '\0')
      {
        if (nf < 10)
          f[nf++] = start;
        if (ch == '\0')
          break;
        *p = '\0';
        start = p + 1;
      }
    }
  }
  if (nf < 10)
  {
    free(buf);
    return;
  }
  for (int i = 0; i < 10; i++)
  {
    char *t = f[i];
    while (*t == ' ') t++;
    size_t tl = strlen(t);
    while (tl && t[tl - 1] == ' ') t[--tl] = '\0';
    if (tl >= 2 && t[0] == '"' && t[tl - 1] == '"')
    {
      memmove(t, t + 1, tl - 2);
      t[tl - 2] = '\0';
      char *w = t;
      for (char *r = t; *r; r++)
      {
        if (*r == '\\' && r[1])
        {
          r++;
          switch (*r)
          {
            case 'n': *w++ = '\n'; break;
            case 'r': *w++ = '\r'; break;
            case 't': *w++ = '\t'; break;
            default:  *w++ = *r;   break;
          }
        }
        else
          *w++ = *r;
      }
      *w = '\0';
    }
  }

  const char *srcAddress = f[0];
  int srcPort = atoi(f[1]);
  const char *dstAddress = f[2];
  int dstPort = atoi(f[3]);
  int flag = atoi(f[7]);
  const char *message = f[9];

  // PING / BROADCAST_SCAN → balas otomatis
  if (flag == TSIX_FLAG_PING_REQUEST && dstPort == TSIX_PING_PORT)
    sendPong(srcAddress ? srcAddress : "", srcPort, TSIX_FLAG_PING_REPLY);
  if (flag == TSIX_FLAG_BROADCAST_PING && dstPort == TSIX_BROADCAST_PORT)
    sendPong(srcAddress ? srcAddress : "", srcPort, TSIX_FLAG_BROADCAST_REPLY);

  // Hanya pesan untuk node ini yang diproses
  if (message && dstAddress && strcmp(dstAddress, id.c_str()) == 0 && dstPort == (int)port)
    deliverEncryptedHex(srcAddress, srcPort, message);
  free(buf);
}

/**
 * deliverEncryptedHex(): pesan teks kanal sesi (1.0 / MQTNL2 TEXT).
 * Bukan hex → pesan kontrol plaintext (plainCb). Hex → dekripsi kunci sesi
 * (nonce||tag||cipher) → encCb. Gagal tag → dibuang.
 */
void TSIX::deliverEncryptedHex(const char *srcAddress, int srcPort, const char *message)
{
  size_t hexLen = strlen(message);

  // Pesan kontrol handshake dikirim plaintext (bukan hex) → plainCb.
  bool looksHex = hexLen > 0 && (hexLen % 2 == 0);
  for (size_t i = 0; looksHex && i < hexLen; i++)
  {
    char ch = message[i];
    if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')))
      looksHex = false;
  }

  if (!looksHex)
  {
    if (plainCb)
      plainCb(srcAddress, srcPort, message);
    return;
  }

  if (hexLen < (TSIX_NONCE_SIZE + TSIX_TAG_SIZE) * 2)
    return;
  size_t rawLen = hexLen / 2;
  uint8_t *raw = (uint8_t *)malloc(rawLen);
  if (!raw)
    return;
  if (!hexToBytes(message, raw, rawLen))
  {
    free(raw);
    return;
  }
  size_t cipherLen = rawLen - TSIX_NONCE_SIZE - TSIX_TAG_SIZE;
  uint8_t *decrypted = (uint8_t *)malloc(cipherLen + 1);
  if (decrypted && decrypt(raw + TSIX_NONCE_SIZE + TSIX_TAG_SIZE, decrypted, raw, raw + TSIX_NONCE_SIZE, cipherLen))
  {
    decrypted[cipherLen] = '\0';
    if (encCb)
      encCb(srcAddress, srcPort, (char *)decrypted);
  }
  free(decrypted);
  free(raw);
}

/** deliverBinfeo(): body = nonce[12]||tag[16]||cipher → dekripsi kunci sesi → binfeoCb. */
void TSIX::deliverBinfeo(const char *srcAddress, int srcPort, const uint8_t *body, size_t dataLen)
{
  if (dataLen < TSIX_NONCE_SIZE + TSIX_TAG_SIZE)
    return;
  size_t cipherLen = dataLen - TSIX_NONCE_SIZE - TSIX_TAG_SIZE;
  uint8_t *plain = (uint8_t *)malloc(cipherLen + 1);
  if (!plain)
    return;
  bool ok = decrypt(body + TSIX_NONCE_SIZE + TSIX_TAG_SIZE, plain, body, body + TSIX_NONCE_SIZE, cipherLen);
  if (ok && binfeoCb)
  {
    plain[cipherLen] = '\0';
    binfeoCb(srcAddress, srcPort, plain, cipherLen);
  }
  free(plain);
}

void TSIX::handleV11(const char *topic, byte *payload, unsigned int length)
{
  // Deteksi paket biner MQTNL v1.1 (magic 0x42, ver 0x01)
  if (length < 2 || payload[0] != 0x42 || payload[1] != 0x01)
    return;

  size_t offset = 2;
  uint8_t sAddrLen = payload[offset++];
  if (offset + sAddrLen + 2 + 1 > length)
    return;
  char srcAddress[32] = {0};
  if (sAddrLen < sizeof(srcAddress))
  {
    memcpy(srcAddress, payload + offset, sAddrLen);
    offset += sAddrLen;
  }
  uint16_t srcPort = payload[offset] | (payload[offset + 1] << 8);
  offset += 2;

  uint8_t dAddrLen = payload[offset++];
  if (offset + dAddrLen + 2 + 4 + 4 + 1 + 1 > length)
    return;
  char dstAddress[32] = {0};
  if (dAddrLen < sizeof(dstAddress))
  {
    memcpy(dstAddress, payload + offset, dAddrLen);
    offset += dAddrLen;
  }
  uint16_t dstPort = payload[offset] | (payload[offset + 1] << 8);
  offset += 2;
  offset += 2; // packetCount(2)
  offset += 2; // packetIndex(2)
  offset += 4; // dataSize(4)
  if (offset + 2 > length)
    return;
  uint8_t pktFlag = payload[offset]; // flag
  offset += 2; // flag(1) + forwarded(1)

  size_t dataLen = length - offset;

  // PING / BROADCAST_SCAN → balas otomatis (kebutuhan dasar MQTNL, jangan diganggu)
  if (pktFlag == TSIX_FLAG_PING_REQUEST && dstPort == TSIX_PING_PORT)
  {
    sendPongRaw(srcAddress, srcPort, TSIX_FLAG_PING_REPLY);
    return;
  }
  if (pktFlag == TSIX_FLAG_BROADCAST_PING && dstPort == TSIX_BROADCAST_PORT)
  {
    sendPongRaw(srcAddress, srcPort, TSIX_FLAG_BROADCAST_REPLY);
    return;
  }

  // Hanya proses kalau paket untuk node ini (atau broadcast "*")
  if (dstAddress[0] && strcmp(dstAddress, id.c_str()) != 0 && strcmp(dstAddress, "*") != 0)
    return;

  if (rawCb)
    rawCb(srcAddress, srcPort, payload + offset, dataLen);
}

void TSIX::handleV12(const char *topic, byte *payload, unsigned int length)
{
  // Paket biner Binfeo (magic 0x66, ver 0x01) — payload = nonce[12]+tag[16]+cipher
  if (length < 2 || payload[0] != TSIX_MAGIC_BINFEO || payload[1] != 0x01)
    return;

  size_t offset = 2;
  uint8_t sAddrLen = payload[offset++];
  if (offset + sAddrLen + 2 + 1 > length)
    return;
  char srcAddress[32] = {0};
  if (sAddrLen < sizeof(srcAddress))
  {
    memcpy(srcAddress, payload + offset, sAddrLen);
    offset += sAddrLen;
  }
  uint16_t srcPort = payload[offset] | (payload[offset + 1] << 8);
  offset += 2;

  uint8_t dAddrLen = payload[offset++];
  if (offset + dAddrLen + 2 + 4 + 4 + 1 + 1 > length)
    return;
  char dstAddress[32] = {0};
  if (dAddrLen < sizeof(dstAddress))
  {
    memcpy(dstAddress, payload + offset, dAddrLen);
    offset += dAddrLen;
  }
  uint16_t dstPort = payload[offset] | (payload[offset + 1] << 8);
  offset += 2;
  offset += 2; // packetCount(2)
  offset += 2; // packetIndex(2)
  offset += 4; // dataSize(4)
  if (offset + 2 > length)
    return;
  uint8_t pktFlag = payload[offset]; // flag
  offset += 2; // flag(1) + forwarded(1)

  size_t dataLen = length - offset;

  // PING / BROADCAST_SCAN → balas otomatis (kebutuhan dasar MQTNL, jangan diganggu)
  if (pktFlag == TSIX_FLAG_PING_REQUEST && dstPort == TSIX_PING_PORT)
  {
    sendPongBinfeo(srcAddress, srcPort, TSIX_FLAG_PING_REPLY);
    return;
  }
  if (pktFlag == TSIX_FLAG_BROADCAST_PING && dstPort == TSIX_BROADCAST_PORT)
  {
    sendPongBinfeo(srcAddress, srcPort, TSIX_FLAG_BROADCAST_REPLY);
    return;
  }

  if (dstAddress[0] && strcmp(dstAddress, id.c_str()) != 0 && strcmp(dstAddress, "*") != 0)
    return;

  // Payload = nonce[12] + tag[16] + cipher → dekripsi → callback byte mentah
  deliverBinfeo(srcAddress, srcPort, payload + offset, dataLen);
}

void TSIX::sendPong(const char *dstAddress, int dstPort, uint8_t flag)
{
  if (!mqttClient.connected())
    return;
  char json[128];
  snprintf(json, sizeof(json), "[\"%s\",%u,\"%s\",%d,1,0,0,%u,0,\"\"]",
           id.c_str(), (unsigned)port, dstAddress, dstPort, (unsigned)flag);
  String topic = "mqtnl@1.0/";
  topic += dstAddress;
  mqttClient.beginPublish(topic.c_str(), strlen(json), false);
  mqttClient.write((uint8_t *)json, strlen(json));
  mqttClient.endPublish();
}

// ============================================================
// MQTNL2 (wiki/mqtnl2-spec.md)
// ============================================================

bool TSIX::useNetwork(const char *joinCode)
{
  uint8_t secret[mqtnl2::SECRET_BYTES];
  if (!mqtnl2::decodeJoinCode(joinCode, secret))
  {
    Serial.println("[TSIX] MQTNL2: invalid join code (TSIX_NETWORK_CODE) - network disabled");
    return false;
  }
  if (!mqtnl2::isValidAddress(id.c_str(), false))
  {
    Serial.printf("[TSIX] MQTNL2: address '%s' is not valid (1-63 lowercase letters, digits, '.', '_', '-')\n",
                  id.c_str());
    memset(secret, 0, sizeof(secret));
    return false;
  }
  NetState *s = new NetState(); // value-init: semua field nol
  if (!s)
    return false;
  mqtnl2::deriveNetwork(secret, s->keys);
  memset(secret, 0, sizeof(secret));
  mqtnl2::senderKey(s->keys.key, id.c_str(), s->ownKey);
  mqtnl2::unicastTopic(s->keys, id.c_str(), s->topicSelf, sizeof(s->topicSelf));
  mqtnl2::unicastTopic(s->keys, "*", s->topicAll, sizeof(s->topicAll));
  s->replay.reset();
  if (net)
    delete net;
  net = s;
  if (!reserveCounterBlock())
  {
    Serial.println("[TSIX] MQTNL2: cannot store the frame counter in flash - network disabled");
    delete net;
    net = nullptr;
    return false;
  }
  Serial.printf("[TSIX] MQTNL2 network %s, instance %08lx\n", s->keys.idText, (unsigned long)s->instanceId);
  // Sudah tersambung (useNetwork setelah begin): sambung ulang agar topik MQTNL2 di-subscribe.
  if (mqttClient.connected())
    mqttClient.disconnect();
  return true;
}

const char *TSIX::networkId() const { return net ? net->keys.idText : ""; }

TSIX::NetworkStats TSIX::networkStats() const
{
  NetworkStats z;
  memset(&z, 0, sizeof(z));
  return net ? net->stats : z;
}

/**
 * reserveCounterBlock(): spec §5.1. Baca state (instanceId + blok berikutnya),
 * tulis blok+1 KE FLASH DULU, baru pakai rentang [blok*B, (blok+1)*B). Counter
 * tidak pernah mundur setelah reboot. State hilang/rusak -> instanceId baru.
 */
bool TSIX::reserveCounterBlock()
{
  uint32_t iid = 0;
  uint64_t block = 0;
  const bool firstSinceBoot = net->instanceId == 0;
#if defined(ESP8266)
  struct State
  {
    uint32_t magic;
    uint32_t iid;
    uint64_t block;
    uint32_t check;
  } st;
  const uint32_t MAGIC = 0x3251514d; // "MQQ2"
  auto checkOf = [](const State &x) -> uint32_t
  { return x.magic ^ x.iid ^ (uint32_t)x.block ^ (uint32_t)(x.block >> 32) ^ 0xa5a5a5a5u; };
  EEPROM.begin(TSIX_EEPROM_SIZE);
  EEPROM.get(TSIX_MQTNL2_EEPROM_OFFSET, st);
  if (st.magic == MAGIC && st.check == checkOf(st) && st.iid != 0)
  {
    iid = st.iid;
    block = st.block;
  }
#else
  Preferences prefs;
  if (!prefs.begin("mqtnl2", false))
    return false;
  iid = prefs.getUInt("iid", 0);
  block = prefs.getULong64("blk", 0);
#endif
  if (!firstSinceBoot && iid != net->instanceId)
  {
    // State flash berubah di tengah jalan (mis. dihapus): mulai instance baru dengan aman.
    iid = 0;
  }
  if (iid == 0)
  {
    while (iid == 0)
      randomBytes((uint8_t *)&iid, sizeof(iid));
    block = 0;
  }
  uint64_t next = block + 1;
#if defined(ESP8266)
  st.magic = MAGIC;
  st.iid = iid;
  st.block = next;
  st.check = checkOf(st);
  EEPROM.put(TSIX_MQTNL2_EEPROM_OFFSET, st);
  if (!EEPROM.commit())
    return false;
#else
  bool ok = prefs.putUInt("iid", iid) == sizeof(uint32_t) && prefs.putULong64("blk", next) == sizeof(uint64_t);
  prefs.end();
  if (!ok)
    return false;
#endif
  net->instanceId = iid;
  net->nextCounter = block * (uint64_t)TSIX_MQTNL2_COUNTER_BLOCK;
  net->blockEnd = next * (uint64_t)TSIX_MQTNL2_COUNTER_BLOCK;
  return true;
}

void TSIX::mqtnl2KeyFor(void *ctx, const char *src, uint8_t out[mqtnl2::KEY_BYTES])
{
  NetState *s = (NetState *)ctx;
  s->cacheTick++;
  int victim = 0;
  for (int i = 0; i < 4; i++)
  {
    if (s->cache[i].src[0] && strcmp(s->cache[i].src, src) == 0)
    {
      s->cache[i].lastUse = s->cacheTick;
      memcpy(out, s->cache[i].key, mqtnl2::KEY_BYTES);
      return;
    }
    if (s->cache[i].lastUse < s->cache[victim].lastUse)
      victim = i;
  }
  mqtnl2::senderKey(s->keys.key, src, out);
  strncpy(s->cache[victim].src, src, mqtnl2::MAX_ADDRESS);
  s->cache[victim].src[mqtnl2::MAX_ADDRESS] = '\0';
  memcpy(s->cache[victim].key, out, mqtnl2::KEY_BYTES);
  s->cache[victim].lastUse = s->cacheTick;
}

bool TSIX::sendFrame(const char *dst, uint16_t dstPort, uint8_t type, uint8_t fmt, uint8_t flags,
                     const uint8_t *payload, size_t len)
{
  if (!net || !mqttClient.connected() || !dst)
    return false;
  if (net->stats.addressConflict)
    return false; // alamat ganda: berhenti mengirim (spec §7)
  if (len > TSIX_MQTNL2_MAX_PAYLOAD || !mqtnl2::isValidAddress(dst, true))
    return false;
  if (net->nextCounter >= net->blockEnd && !reserveCounterBlock())
    return false;

  mqtnl2::Header h;
  memset(&h, 0, sizeof(h));
  h.type = type;
  h.fmt = fmt;
  h.flags = flags;
  h.instanceId = net->instanceId;
  h.counter = net->nextCounter++;
  strncpy(h.src, id.c_str(), mqtnl2::MAX_ADDRESS);
  strncpy(h.dst, dst, mqtnl2::MAX_ADDRESS);
  h.srcPort = port;
  h.dstPort = dstPort;
  h.fragCount = 1;
  h.fragIndex = 0;
  h.totalSize = (uint32_t)len;

  char topic[sizeof(net->topicSelf)];
  if (!mqtnl2::unicastTopic(net->keys, dst, topic, sizeof(topic)))
    return false;
  size_t cap = mqtnl2::frameSize(h, len);
  uint8_t *frame = (uint8_t *)malloc(cap);
  if (!frame)
    return false;
  size_t n = mqtnl2::seal(h, payload, len, net->ownKey, topic, frame, cap);
  bool ok = n > 0 && mqttClient.beginPublish(topic, n, false) && mqttClient.write(frame, n) == n &&
            mqttClient.endPublish();
  free(frame);
  if (ok)
    net->stats.tx++;
  return ok;
}

/** Urutan spec §6: topik -> bentuk + AEAD -> dst -> replay -> dispatch. */
void TSIX::handleMqtnl2(const char *topic, const byte *payload, unsigned int length)
{
  NetState *s = net;
  bool toSelf = strcmp(topic, s->topicSelf) == 0;
  bool toAll = strcmp(topic, s->topicAll) == 0;
  if (!toSelf && !toAll)
  {
    s->stats.dropForeign++;
    return;
  }
  // Salin dulu: buffer PubSubClient dipakai ulang saat callback aplikasi mengirim.
  uint8_t *buf = (uint8_t *)malloc(length + 1);
  if (!buf)
    return;
  memcpy(buf, payload, length);

  mqtnl2::Header h;
  uint8_t *data = nullptr;
  size_t dataLen = 0;
  mqtnl2::OpenResult r = mqtnl2::open(buf, length, topic, mqtnl2KeyFor, s, h, data, dataLen);
  if (r != mqtnl2::OPEN_OK)
  {
    if (r == mqtnl2::OPEN_AEAD)
      s->stats.dropAead++;
    else
      s->stats.dropMalformed++;
    free(buf);
    return;
  }
  // Field dst harus cocok dengan topik tempat frame tiba (tag sudah mengikat keduanya).
  if ((toSelf && strcmp(h.dst, id.c_str()) != 0) || (toAll && strcmp(h.dst, "*") != 0))
  {
    s->stats.dropMalformed++;
    free(buf);
    return;
  }
  // Gema frame sendiri (broadcast) - bukan replay, abaikan diam-diam.
  if (h.instanceId == s->instanceId && strcmp(h.src, id.c_str()) == 0)
  {
    free(buf);
    return;
  }
  if (!s->replay.checkAndAccept(h.src, h.instanceId, h.counter))
  {
    s->stats.dropReplay++;
    free(buf);
    return;
  }
  s->stats.rx++;
  data[dataLen] = '\0'; // menimpa awal tag yang sudah diverifikasi; aman untuk teks

  if (h.type == mqtnl2::T_ADDR_PROBE)
  {
    if (dataLen == id.length() && memcmp(data, id.c_str(), dataLen) == 0 && !s->stats.addressConflict)
    {
      uint8_t owner[4];
      memcpy(owner, &s->instanceId, 4);
      Serial.printf("[TSIX] MQTNL2: another instance asks for address '%s'; sending ADDR_CONFLICT\n", id.c_str());
      sendFrame(id.c_str(), 0, mqtnl2::T_ADDR_CONFLICT, mqtnl2::FMT_BYTES, 0, owner, sizeof(owner));
    }
    free(buf);
    return;
  }
  if (h.type == mqtnl2::T_ADDR_CONFLICT)
  {
    if (strcmp(h.src, id.c_str()) == 0 && strcmp(h.dst, id.c_str()) == 0 && !s->stats.addressConflict)
    {
      s->stats.addressConflict = true;
      Serial.printf("[TSIX] MQTNL2: ADDRESS CONFLICT - '%s' is already used on this network; sending stopped. "
                    "Give this device another ID.\n",
                    id.c_str());
    }
    free(buf);
    return;
  }
  if (h.fragCount != 1)
  {
    s->stats.dropFragmented++; // device tidak merakit fragmen (payload ke device kecil)
    free(buf);
    return;
  }

  if (h.type == mqtnl2::T_PING_REQUEST && h.dstPort == TSIX_PING_PORT)
  {
    sendFrame(h.src, h.srcPort, mqtnl2::T_PING_REPLY, mqtnl2::FMT_TEXT, 0, nullptr, 0);
    free(buf);
    return;
  }
  if (h.type == mqtnl2::T_BROADCAST_PING && h.dstPort == TSIX_BROADCAST_PORT)
  {
    sendFrame(h.src, h.srcPort, mqtnl2::T_BROADCAST_REPLY, mqtnl2::FMT_TEXT, 0, nullptr, 0);
    free(buf);
    return;
  }

  if (h.fmt == mqtnl2::FMT_TEXT)
  {
    // Sama dengan kanal 1.0: hanya untuk port aplikasi device ini.
    if (h.dstPort == port)
      deliverEncryptedHex(h.src, h.srcPort, (const char *)data);
  }
  else if (h.flags & mqtnl2::F_SESSION_ENCRYPTED)
    deliverBinfeo(h.src, h.srcPort, data, dataLen); // = kanal 1.2
  else if (rawCb)
    rawCb(h.src, h.srcPort, data, dataLen); // = kanal 1.1 (OTA)
  free(buf);
}

/** ADDR_PROBE x3 berjarak 1 detik setelah tersambung pertama kali (spec §7). */
void TSIX::mqtnl2Loop()
{
  if (!net || net->probesSent >= 3 || net->stats.addressConflict)
    return;
  uint32_t now = millis();
  if (net->probesSent > 0 && (int32_t)(now - net->nextProbeAt) < 0)
    return;
  sendFrame("*", 0, mqtnl2::T_ADDR_PROBE, mqtnl2::FMT_TEXT, 0, (const uint8_t *)id.c_str(), id.length());
  net->probesSent++;
  net->nextProbeAt = now + 1000;
}
