#ifndef TSIX_MQTNL2_H
#define TSIX_MQTNL2_H

/**
 * MQTNL2 core untuk firmware — lapisan jaringan terenkripsi + terautentikasi.
 * Spesifikasi: wiki/mqtnl2-spec.md (repo TSIX). Harus lulus vektor uji yang
 * sama dengan node (src/common/mqtnl2/test-vectors.json; varian
 * `mqtnl2-selftest` menjalankannya di device).
 *
 * Portabel: hanya bergantung pada rweather/Crypto (ChaChaPoly, SHA256, HKDF),
 * tanpa Arduino, supaya logika protokolnya terpisah dari transport MQTT.
 */
#include <stdint.h>
#include <stddef.h>

namespace mqtnl2
{
  static const uint8_t VERSION = 0x02;
  static const size_t SECRET_BYTES = 32;
  static const size_t NETWORK_ID_BYTES = 16;
  static const size_t KEY_BYTES = 32;
  static const size_t TAG_BYTES = 16;
  static const size_t MAX_ADDRESS = 63;       // muat UUID deviceId Lantana
  static const size_t NETWORK_ID_TEXT = 26;   // base32(16 byte)
  /** Header tanpa dua alamat: ver..counter(16) + srcLen + dstLen + ports/frag/total(12). */
  static const size_t FIXED_OVERHEAD = 16 + 1 + 1 + 12;

  // type (§4.1) — sama dengan PacketFlags TSIX
  enum Type : uint8_t
  {
    T_DATA = 0x00,
    T_PING_REQUEST = 0x01,
    T_PING_REPLY = 0x02,
    T_BROADCAST_PING = 0x03,
    T_BROADCAST_REPLY = 0x04,
    T_ADDR_PROBE = 0x20,
    T_ADDR_CONFLICT = 0x21,
  };
  enum Fmt : uint8_t
  {
    FMT_TEXT = 0,
    FMT_BYTES = 1,
  };
  enum FlagBits : uint8_t
  {
    F_SESSION_ENCRYPTED = 1,
    F_FORWARDED = 2,
    F_KNOWN = 3,
  };

  struct Header
  {
    uint8_t type;
    uint8_t fmt;
    uint8_t flags;
    uint32_t instanceId;
    uint64_t counter;
    char src[MAX_ADDRESS + 1];
    char dst[MAX_ADDRESS + 1];
    uint16_t srcPort;
    uint16_t dstPort;
    uint16_t fragCount;
    uint16_t fragIndex;
    uint32_t totalSize;
  };

  struct Network
  {
    uint8_t id[NETWORK_ID_BYTES];
    char idText[NETWORK_ID_TEXT + 1];
    uint8_t key[KEY_BYTES];
  };

  // ── Kunci & kode bergabung (§3) ──
  /** base32 RFC 4648 huruf kecil tanpa padding. Mengembalikan panjang teks, 0 bila cap kurang. */
  size_t base32Encode(const uint8_t *in, size_t len, char *out, size_t cap);
  /** Decode base32 (huruf besar diterima). Mengembalikan jumlah byte, atau -1 bila tidak valid. */
  int base32Decode(const char *text, uint8_t *out, size_t cap);
  /** "tsixnet2-…" → secret. false bila awalan/panjang/checksum salah. */
  bool decodeJoinCode(const char *code, uint8_t secret[SECRET_BYTES]);
  void deriveNetwork(const uint8_t secret[SECRET_BYTES], Network &net);
  void senderKey(const uint8_t networkKey[KEY_BYTES], const char *src, uint8_t out[KEY_BYTES]);

  // ── Frame (§4–§5) ──
  bool isValidAddress(const char *addr, bool allowBroadcast);
  /** Panjang topik unicast "mqtnl2/<id>/<addr>" ditulis ke out; false bila cap kurang. */
  bool unicastTopic(const Network &net, const char *addr, char *out, size_t cap);
  size_t headerSize(const Header &h);
  /** Ukuran frame utuh untuk payload `len`. */
  inline size_t frameSize(const Header &h, size_t len) { return headerSize(h) + len + TAG_BYTES; }

  /**
   * seal(): tulis frame terenkripsi ke `out` (header || ciphertext || tag).
   * `payload` boleh menunjuk ke dalam `out` (posisi headerSize) untuk enkripsi
   * in-place. Mengembalikan ukuran frame, atau 0 bila header tidak valid / cap kurang.
   */
  size_t seal(const Header &h, const uint8_t *payload, size_t len, const uint8_t key[KEY_BYTES],
              const char *topic, uint8_t *out, size_t cap);

  enum OpenResult
  {
    OPEN_OK = 0,
    OPEN_MALFORMED = 1,
    OPEN_AEAD = 2,
  };
  /** Kunci pengirim untuk `src` (biasanya senderKey dengan cache). */
  typedef void (*KeyFn)(void *ctx, const char *src, uint8_t out[KEY_BYTES]);
  /** Baca header saja (§6 langkah 1). headerLen = posisi awal ciphertext. */
  bool decodeHeader(const uint8_t *frame, size_t len, Header &h, size_t &headerLen);
  /**
   * open(): verifikasi tag lalu dekripsi IN-PLACE. Sukses → payload = frame + headerLen,
   * payloadLen = len - headerLen - TAG_BYTES. Gagal tag → isi ciphertext sudah
   * tertimpa sampah; buang frame.
   */
  OpenResult open(uint8_t *frame, size_t len, const char *topic, KeyFn keyFor, void *ctx,
                  Header &h, uint8_t *&payload, size_t &payloadLen);

  /**
   * Jendela anti-replay kecil (§6 langkah 4) untuk device: counter tertinggi +
   * bitmap 64 per (src, instanceId), tabel tetap N entri (LRU).
   */
  class ReplayWindow
  {
  public:
    static const int SLOTS = 8;
    ReplayWindow();
    /** true = counter baru (belum terlihat); sekaligus dicatat. Panggil SETELAH open() sukses. */
    bool checkAndAccept(const char *src, uint32_t instanceId, uint64_t counter);
    void reset();

  private:
    struct Slot
    {
      char src[MAX_ADDRESS + 1];
      uint32_t instanceId;
      uint64_t highest;
      uint64_t bitmap;
      uint32_t lastUse;
      bool used;
    };
    Slot slots[SLOTS];
    uint32_t tick;
  };

}

#endif
