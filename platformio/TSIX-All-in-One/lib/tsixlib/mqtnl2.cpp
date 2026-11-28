#include "mqtnl2.h"
#include <string.h>
#include <ChaChaPoly.h>
#include <SHA256.h>
#include <HKDF.h>

namespace mqtnl2
{
  static const char B32[] = "abcdefghijklmnopqrstuvwxyz234567";
  static const char JOIN_PREFIX[] = "tsixnet2-";

  // ── base32 ──
  size_t base32Encode(const uint8_t *in, size_t len, char *out, size_t cap)
  {
    size_t need = (len * 8 + 4) / 5;
    if (cap < need + 1)
      return 0;
    uint32_t value = 0;
    int bits = 0;
    size_t o = 0;
    for (size_t i = 0; i < len; i++)
    {
      value = (value << 8) | in[i];
      bits += 8;
      while (bits >= 5)
      {
        out[o++] = B32[(value >> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0)
      out[o++] = B32[(value << (5 - bits)) & 31];
    out[o] = '\0';
    return o;
  }

  int base32Decode(const char *text, uint8_t *out, size_t cap)
  {
    uint32_t value = 0;
    int bits = 0;
    size_t o = 0;
    for (const char *p = text; *p; p++)
    {
      char c = *p;
      if (c == '=')
        break;
      if (c >= 'A' && c <= 'Z')
        c = (char)(c - 'A' + 'a');
      const char *hit = strchr(B32, c);
      if (!hit || c == '\0')
        return -1;
      value = (value << 5) | (uint32_t)(hit - B32);
      bits += 5;
      if (bits >= 8)
      {
        if (o >= cap)
          return -1;
        out[o++] = (uint8_t)((value >> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    return (int)o;
  }

  static void hkdfSha256(const uint8_t *ikm, size_t ikmLen, const char *info, size_t infoLen,
                         uint8_t *out, size_t outLen)
  {
    // Salt kosong = HMAC dengan kunci nol (RFC 5869), sama dengan crypto.hkdfSync Node.
    hkdf<SHA256>(out, outLen, ikm, ikmLen, nullptr, 0, info, infoLen);
  }

  bool decodeJoinCode(const char *code, uint8_t secret[SECRET_BYTES])
  {
    if (!code)
      return false;
    // Lewati spasi di depan; awalan tidak peka huruf besar/kecil.
    while (*code == ' ' || *code == '\t' || *code == '\n' || *code == '\r')
      code++;
    size_t plen = strlen(JOIN_PREFIX);
    for (size_t i = 0; i < plen; i++)
    {
      char c = code[i];
      if (c >= 'A' && c <= 'Z')
        c = (char)(c - 'A' + 'a');
      if (c != JOIN_PREFIX[i])
        return false;
    }
    char body[96];
    size_t n = 0;
    for (const char *p = code + plen; *p && n < sizeof(body) - 1; p++)
    {
      if (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r' || *p == '-')
        continue; // spasi/tanda hubung di ujung (salin-tempel)
      body[n++] = *p;
    }
    body[n] = '\0';
    uint8_t raw[SECRET_BYTES + 8];
    int got = base32Decode(body, raw, sizeof(raw));
    if (got != (int)(SECRET_BYTES + 4))
      return false;
    uint8_t digest[32];
    SHA256 sha;
    sha.reset();
    sha.update(raw, SECRET_BYTES);
    sha.finalize(digest, sizeof(digest));
    uint8_t diff = 0;
    for (int i = 0; i < 4; i++)
      diff |= (uint8_t)(digest[i] ^ raw[SECRET_BYTES + i]);
    if (diff != 0)
      return false;
    memcpy(secret, raw, SECRET_BYTES);
    memset(raw, 0, sizeof(raw));
    return true;
  }

  void deriveNetwork(const uint8_t secret[SECRET_BYTES], Network &net)
  {
    static const char ID_INFO[] = "mqtnl2/network-id";
    static const char KEY_INFO[] = "mqtnl2/network-aead";
    hkdfSha256(secret, SECRET_BYTES, ID_INFO, sizeof(ID_INFO) - 1, net.id, NETWORK_ID_BYTES);
    hkdfSha256(secret, SECRET_BYTES, KEY_INFO, sizeof(KEY_INFO) - 1, net.key, KEY_BYTES);
    base32Encode(net.id, NETWORK_ID_BYTES, net.idText, sizeof(net.idText));
  }

  void senderKey(const uint8_t networkKey[KEY_BYTES], const char *src, uint8_t out[KEY_BYTES])
  {
    char info[14 + MAX_ADDRESS + 1];
    size_t sl = strlen(src);
    if (sl > MAX_ADDRESS)
      sl = MAX_ADDRESS;
    memcpy(info, "mqtnl2/sender/", 14);
    memcpy(info + 14, src, sl);
    hkdfSha256(networkKey, KEY_BYTES, info, 14 + sl, out, KEY_BYTES);
  }

  // ── Frame ──
  bool isValidAddress(const char *addr, bool allowBroadcast)
  {
    if (!addr)
      return false;
    if (allowBroadcast && addr[0] == '*' && addr[1] == '\0')
      return true;
    size_t n = 0;
    for (const char *p = addr; *p; p++, n++)
    {
      char c = *p;
      bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
      if (!ok || n >= MAX_ADDRESS)
        return false;
    }
    return n >= 1;
  }

  bool unicastTopic(const Network &net, const char *addr, char *out, size_t cap)
  {
    size_t need = 7 + NETWORK_ID_TEXT + 1 + strlen(addr) + 1;
    if (cap < need)
      return false;
    memcpy(out, "mqtnl2/", 7);
    memcpy(out + 7, net.idText, NETWORK_ID_TEXT);
    out[7 + NETWORK_ID_TEXT] = '/';
    strcpy(out + 8 + NETWORK_ID_TEXT, addr);
    return true;
  }

  size_t headerSize(const Header &h)
  {
    return FIXED_OVERHEAD + strlen(h.src) + strlen(h.dst);
  }

  static void put16(uint8_t *p, uint16_t v)
  {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
  }
  static void put32(uint8_t *p, uint32_t v)
  {
    for (int i = 0; i < 4; i++)
      p[i] = (uint8_t)(v >> (8 * i));
  }
  static void put64(uint8_t *p, uint64_t v)
  {
    for (int i = 0; i < 8; i++)
      p[i] = (uint8_t)(v >> (8 * i));
  }
  static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }
  static uint32_t get32(const uint8_t *p)
  {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
  }
  static uint64_t get64(const uint8_t *p)
  {
    uint64_t v = 0;
    for (int i = 7; i >= 0; i--)
      v = (v << 8) | p[i];
    return v;
  }

  static void nonceOf(uint32_t instanceId, uint64_t counter, uint8_t n[12])
  {
    put32(n, instanceId);
    put64(n + 4, counter);
  }

  static size_t encodeHeader(const Header &h, uint8_t *out, size_t cap)
  {
    if (!isValidAddress(h.src, false) || !isValidAddress(h.dst, true))
      return 0;
    if ((h.fmt != FMT_TEXT && h.fmt != FMT_BYTES) || (h.flags & ~F_KNOWN) != 0)
      return 0;
    if (h.fragCount < 1 || h.fragIndex >= h.fragCount)
      return 0;
    size_t sl = strlen(h.src), dl = strlen(h.dst);
    size_t n = FIXED_OVERHEAD + sl + dl;
    if (cap < n)
      return 0;
    size_t o = 0;
    out[o++] = VERSION;
    out[o++] = h.type;
    out[o++] = h.fmt;
    out[o++] = h.flags;
    put32(out + o, h.instanceId);
    o += 4;
    put64(out + o, h.counter);
    o += 8;
    out[o++] = (uint8_t)sl;
    memcpy(out + o, h.src, sl);
    o += sl;
    out[o++] = (uint8_t)dl;
    memcpy(out + o, h.dst, dl);
    o += dl;
    put16(out + o, h.srcPort);
    o += 2;
    put16(out + o, h.dstPort);
    o += 2;
    put16(out + o, h.fragCount);
    o += 2;
    put16(out + o, h.fragIndex);
    o += 2;
    put32(out + o, h.totalSize);
    o += 4;
    return o;
  }

  static void startAead(ChaChaPoly &c, const uint8_t key[KEY_BYTES], uint32_t instanceId, uint64_t counter,
                        const char *topic, const uint8_t *header, size_t headerLen)
  {
    uint8_t nonce[12];
    nonceOf(instanceId, counter, nonce);
    c.clear();
    c.setKey(key, KEY_BYTES);
    c.setIV(nonce, sizeof(nonce));
    // AAD = topik || 0x00 || header (§5)
    static const uint8_t zero = 0;
    c.addAuthData(topic, strlen(topic));
    c.addAuthData(&zero, 1);
    c.addAuthData(header, headerLen);
  }

  size_t seal(const Header &h, const uint8_t *payload, size_t len, const uint8_t key[KEY_BYTES],
              const char *topic, uint8_t *out, size_t cap)
  {
    size_t hl = headerSize(h);
    if (cap < hl + len + TAG_BYTES)
      return 0;
    // Payload bisa sudah berada di out+hl (in-place): salin dulu bila tidak.
    if (len && payload != out + hl)
      memmove(out + hl, payload, len);
    if (encodeHeader(h, out, cap) != hl)
      return 0;
    ChaChaPoly c;
    startAead(c, key, h.instanceId, h.counter, topic, out, hl);
    if (len)
      c.encrypt(out + hl, out + hl, len);
    c.computeTag(out + hl + len, TAG_BYTES);
    c.clear();
    return hl + len + TAG_BYTES;
  }

  bool decodeHeader(const uint8_t *f, size_t len, Header &h, size_t &headerLen)
  {
    if (len < FIXED_OVERHEAD + 2 + TAG_BYTES)
      return false;
    size_t o = 0;
    if (f[o++] != VERSION)
      return false;
    h.type = f[o++];
    h.fmt = f[o++];
    h.flags = f[o++];
    if ((h.fmt != FMT_TEXT && h.fmt != FMT_BYTES) || (h.flags & ~F_KNOWN) != 0)
      return false;
    h.instanceId = get32(f + o);
    o += 4;
    h.counter = get64(f + o);
    o += 8;
    uint8_t sl = f[o++];
    if (sl < 1 || sl > MAX_ADDRESS || o + sl + 1 > len)
      return false;
    memcpy(h.src, f + o, sl);
    h.src[sl] = '\0';
    o += sl;
    uint8_t dl = f[o++];
    if (dl < 1 || dl > MAX_ADDRESS || o + dl + 12 + TAG_BYTES > len)
      return false;
    memcpy(h.dst, f + o, dl);
    h.dst[dl] = '\0';
    o += dl;
    h.srcPort = get16(f + o);
    o += 2;
    h.dstPort = get16(f + o);
    o += 2;
    h.fragCount = get16(f + o);
    o += 2;
    h.fragIndex = get16(f + o);
    o += 2;
    h.totalSize = get32(f + o);
    o += 4;
    if (!isValidAddress(h.src, false) || !isValidAddress(h.dst, true))
      return false;
    if (h.fragCount < 1 || h.fragIndex >= h.fragCount)
      return false;
    headerLen = o;
    return true;
  }

  OpenResult open(uint8_t *frame, size_t len, const char *topic, KeyFn keyFor, void *ctx,
                  Header &h, uint8_t *&payload, size_t &payloadLen)
  {
    size_t hl = 0;
    if (!decodeHeader(frame, len, h, hl))
      return OPEN_MALFORMED;
    size_t bodyLen = len - hl - TAG_BYTES;
    uint8_t key[KEY_BYTES];
    keyFor(ctx, h.src, key);
    ChaChaPoly c;
    startAead(c, key, h.instanceId, h.counter, topic, frame, hl);
    memset(key, 0, sizeof(key));
    // decrypt() menghitung Poly1305 dari ciphertext SEBELUM menimpanya → in-place aman.
    if (bodyLen)
      c.decrypt(frame + hl, frame + hl, bodyLen);
    bool ok = c.checkTag(frame + hl + bodyLen, TAG_BYTES);
    c.clear();
    if (!ok)
      return OPEN_AEAD;
    payload = frame + hl;
    payloadLen = bodyLen;
    return OPEN_OK;
  }

  // ── ReplayWindow ──
  ReplayWindow::ReplayWindow() { reset(); }

  void ReplayWindow::reset()
  {
    memset(slots, 0, sizeof(slots));
    tick = 0;
  }

  bool ReplayWindow::checkAndAccept(const char *src, uint32_t instanceId, uint64_t counter)
  {
    tick++;
    Slot *s = nullptr;
    Slot *victim = &slots[0];
    for (int i = 0; i < SLOTS; i++)
    {
      Slot &c = slots[i];
      if (c.used && c.instanceId == instanceId && strcmp(c.src, src) == 0)
      {
        s = &c;
        break;
      }
      if (!c.used || (victim->used && c.lastUse < victim->lastUse))
        victim = &c;
    }
    if (!s)
    {
      s = victim;
      memset(s, 0, sizeof(*s));
      strncpy(s->src, src, MAX_ADDRESS);
      s->instanceId = instanceId;
      s->highest = counter;
      s->bitmap = 1;
      s->used = true;
      s->lastUse = tick;
      return true;
    }
    s->lastUse = tick;
    if (counter > s->highest)
    {
      uint64_t shift = counter - s->highest;
      s->bitmap = shift >= 64 ? 1 : ((s->bitmap << shift) | 1);
      s->highest = counter;
      return true;
    }
    uint64_t diff = s->highest - counter;
    if (diff >= 64)
      return false;
    uint64_t bit = (uint64_t)1 << diff;
    if (s->bitmap & bit)
      return false;
    s->bitmap |= bit;
    return true;
  }
}
