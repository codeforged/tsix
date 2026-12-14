import * as crypto from "crypto";
import { ISecurityAgent } from "./ISecurityAgent";

/**
 * SECURITY AGENT (v2.0 Antigonon)
 *
 * Abstraksi untuk enkripsi paket MQTNL.
 * Mendukung RSA (Handshake) dan ChaCha20 (Data Transfer).
 * Tetap mendukung XOR (Legacy) untuk test.
 *
 * Mengimplementasikan kontrak `ISecurityAgent` — agent ini adalah default
 * ("chacha20") di SimpleMQTNLDriver. Agent kustom lain bisa dibuat dengan
 * mengimplementasikan kontrak yang sama.
 */
/** Lebar jendela anti-replay per instance pengirim (SEC-09). */
const REPLAY_WIDTH = 64n;
/** Jumlah instance pengirim yang diingat (LRU). Pengirim lama ber-IV acak = 1 instance per paket. */
const REPLAY_MAX_INSTANCES = 256;

export type InFailure = "none" | "auth" | "replay" | "malformed";

export class SecurityAgent implements ISecurityAgent {
  private sessionKey: Buffer | null = null;

  /**
   * Lapisan sesi v2 (SEC-09, wiki/mqtnl2-spec.md §8). IV = instance (8 byte acak
   * per agent) || counter (4 byte LE). Instance 64-bit, bukan 32-bit: kunci
   * statis (TSIX_API_KEY, `netfsd --key`, PSK tunnel) dipakai ulang lintas
   * restart, dan instance 32-bit acak cukup sering bertabrakan dalam ribuan
   * restart → nonce terulang. Counter habis → instance baru.
   */
  private outInstance: Buffer = crypto.randomBytes(8);
  private outCounter = 0;
  /** Penerima: counter tertinggi + bitmap 64 per instance pengirim (LRU). */
  private inWindows = new Map<string, { top: bigint; bitmap: bigint }>();
  /**
   * Alasan kegagalan dekripsi terakhir. Pemanggil yang membedakan replay dari
   * kunci salah (mis. Lantana listener: replay dibuang diam-diam, gagal
   * autentikasi dibalas NACK) membaca ini setelah hasil kosong/null.
   */
  public lastInFailure: InFailure = "none";

  constructor() {}

  private nextIv(): Buffer {
    if (this.outCounter > 0xffffffff) {
      this.outInstance = crypto.randomBytes(8);
      this.outCounter = 0;
    }
    const iv = Buffer.alloc(12);
    this.outInstance.copy(iv, 0);
    iv.writeUInt32LE(this.outCounter++, 8);
    return iv;
  }

  /** true = paket baru (sekaligus dicatat). Dipanggil SETELAH tag terverifikasi. */
  private acceptIv(iv: Buffer): boolean {
    const key = iv.subarray(0, 8).toString("hex");
    const counter = BigInt(iv.readUInt32LE(8));
    const w = this.inWindows.get(key);
    if (!w) {
      if (this.inWindows.size >= REPLAY_MAX_INSTANCES) {
        this.inWindows.delete(this.inWindows.keys().next().value as string);
      }
      this.inWindows.set(key, { top: counter, bitmap: 1n });
      return true;
    }
    this.inWindows.delete(key); // LRU: pindah ke belakang
    this.inWindows.set(key, w);
    if (counter > w.top) {
      const shift = counter - w.top;
      w.bitmap = shift >= REPLAY_WIDTH ? 1n : ((w.bitmap << shift) | 1n) & ((1n << REPLAY_WIDTH) - 1n);
      w.top = counter;
      return true;
    }
    const diff = w.top - counter;
    if (diff >= REPLAY_WIDTH) return false;
    const bit = 1n << diff;
    if (w.bitmap & bit) return false;
    w.bitmap |= bit;
    return true;
  }

  /** Dekripsi + verifikasi + anti-replay. null bila gagal (alasan di lastInFailure). */
  private openSession(data: Buffer): Buffer | null {
    this.lastInFailure = "none";
    if (data.length < 28) {
      this.lastInFailure = "malformed";
      return null;
    }
    const iv = data.subarray(0, 12);
    let plain: Buffer;
    try {
      const decipher = crypto.createDecipheriv("chacha20-poly1305", this.sessionKey!, iv, { authTagLength: 16 });
      decipher.setAuthTag(data.subarray(12, 28));
      plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    } catch (_e) {
      this.lastInFailure = "auth";
      return null;
    }
    if (!this.acceptIv(Buffer.from(iv))) {
      this.lastInFailure = "replay";
      return null;
    }
    return plain;
  }

  // --- RSA RSA RSA ---

  /**
   * Generate RSA Key Pair (untuk Client)
   */
  public static generateKeyPair(): { publicKey: string; privateKey: string } {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    return { publicKey, privateKey };
  }

  /**
   * Encrypt session key with Public Key (untuk Server di ACK)
   */
  public static encryptWithPublicKey(
    publicKeyPem: string,
    data: Buffer,
  ): string {
    const encrypted = crypto.publicEncrypt(
      {
        key: publicKeyPem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      },
      data,
    );
    return encrypted.toString("hex");
  }

  /**
   * Decrypt session key with Private Key (untuk Client saat menerima ACK)
   */
  public static decryptWithPrivateKey(
    privateKeyPem: string,
    hexData: string,
  ): Buffer {
    return crypto.privateDecrypt(
      {
        key: privateKeyPem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      },
      Buffer.from(hexData, "hex"),
    );
  }

  // --- CHACHA20 CHACHA20 ---

  /**
   * Set Session Key (32 byte) untuk ChaCha20
   */
  public hasSessionKey(): boolean {
    return this.sessionKey !== null;
  }

  public setSessionKey(key: Buffer | string) {
    if (typeof key === "string") {
      const buf = Buffer.from(key, "hex");
      if (buf.length !== 32)
        throw new Error(
          "ChaCha20 requires a 32-byte session key (64 hex chars).",
        );
      this.sessionKey = buf;
    } else {
      if (key.length !== 32)
        throw new Error("ChaCha20 requires a 32-byte session key.");
      this.sessionKey = key;
    }
    // Kunci baru = sesi baru: counter keluar dan jendela anti-replay mulai dari nol.
    this.outInstance = crypto.randomBytes(8);
    this.outCounter = 0;
    this.inWindows.clear();
    this.lastInFailure = "none";
  }

  /**
   * Generate 32-byte Session Key
   */
  public static generateSessionKey(): Buffer {
    return crypto.randomBytes(32);
  }

  /**
   * Bind a client-chosen key to a server nonce (TSSH v2): a recorded key
   * exchange then yields another key in a new session, so it cannot be replayed.
   */
  public static bindSessionKey(key: Buffer, serverNonce: string): Buffer {
    return crypto.createHmac("sha256", key).update(`tssh-v2:${serverNonce}`).digest();
  }

  /**
   * securePacketOut(): Encrypt string.
   * V2: Concatenated Hex (IV[12] + Tag[16] + Ciphertext)
   * Fallback: Literal String -- "Plain" for handshakes
   */
  public securePacketOut(data: string | Buffer): string {
    const out = this.securePacketOutRaw(data);
    if (Buffer.isBuffer(out)) {
      return out.toString("hex");
    }
    return out;
  }

  /**
   * securePacketOutRaw(): Encrypt string/buffer to raw Buffer.
   * Binary optimized version of securePacketOut.
   */
  public securePacketOutRaw(data: string | Buffer): Buffer | string {
    const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");

    if (this.sessionKey) {
      // ChaCha20-Poly1305, IV = instance || counter (SEC-09)
      const iv = this.nextIv();
      const cipher = crypto.createCipheriv(
        "chacha20-poly1305",
        this.sessionKey,
        iv,
        {
          authTagLength: 16,
        },
      );
      const encrypted = Buffer.concat([
        cipher.update(dataBuffer),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();

      // Format: IV[12] + Tag[16] + EncryptedData (RAW BINARY)
      return Buffer.concat([iv, tag, encrypted]);
    } else {
      // Fallback: Plain (Literal String) -- Used for Handshakes
      return dataBuffer.toString("utf8");
    }
  }

  /**
   * securePacketIn(): Decrypt string (HEX).
   */
  public securePacketIn(data: string): string {
    if (!data) return "";
    if (this.sessionKey) {
      try {
        const raw = Buffer.from(data, "hex");
        return this.securePacketInRaw(raw);
      } catch (e) {
        this.lastInFailure = "malformed";
        return "";
      }
    } else {
      return data;
    }
  }

  /**
   * securePacketInRaw(): Decrypt raw Buffer.
   */
  public securePacketInRaw(data: Buffer): string {
    if (!data || data.length === 0) return "";

    try {
      if (this.sessionKey) {
        const plain = this.openSession(data);
        return plain ? plain.toString("utf8") : "";
      } else {
        // Fallback: Plain (Literal String)
        return data.toString("utf8");
      }
    } catch (e) {
      return "";
    }
  }

  /**
   * securePacketInRawBuffer(): Decrypt raw Buffer → Buffer utuh (tanpa konversi
   * utf8). Dipakai protocol biner terenkripsi (Binfeo) supaya byte >= 0x80
   * tidak rusak. Return null kalau gagal / tanpa key.
   */
  public securePacketInRawBuffer(data: Buffer): Buffer | null {
    if (!data || data.length === 0) return null;
    if (!this.sessionKey) return data; // plain passthrough
    return this.openSession(data);
  }

  /**
   * sign(): Sign data using Private Key (RSA)
   */
  public static sign(privateKeyPem: string, data: string): string {
    const sign = crypto.createSign("SHA256");
    sign.update(data);
    sign.end();
    return sign.sign(privateKeyPem, "hex");
  }

  /**
   * verify(): Verify signature using Public Key (RSA)
   */
  public static verify(
    publicKeyPem: string,
    data: string,
    signatureHex: string,
  ): boolean {
    const verify = crypto.createVerify("SHA256");
    verify.update(data);
    verify.end();
    return verify.verify(publicKeyPem, signatureHex, "hex");
  }

  /**
   * getFingerprint(): Generate fingerprint dari Public Key (SHA-256)
   */
  public static getFingerprint(publicKeyPem: string): string {
    return crypto
      .createHash("sha256")
      .update(publicKeyPem)
      .digest("hex")
      .substring(0, 16)
      .toUpperCase();
  }

  /**
   * publicKeyFingerprint(): fingerprint PENUH untuk pinning host key
   * (SHA-256 dari string PEM, hex huruf kecil, 64 karakter). Sama persis
   * dengan yang dihitung tsshd dan disimpan di ~/.ssh/known_hosts.
   *
   * Beda dengan getFingerprint() yang dipotong 16 karakter (untuk tampilan /
   * identitas visual). Untuk keputusan keamanan pakai yang penuh ini.
   */
  public static publicKeyFingerprint(publicKeyPem: string): string {
    return crypto.createHash("sha256").update(publicKeyPem).digest("hex");
  }

  /**
   * verifyPinnedKey(): apakah public key yang AKAN DIPAKAI cocok dengan
   * fingerprint tepercaya (known_hosts, trusted_repos, dsb.)?
   *
   * Fingerprint dihitung sendiri dari `publicKeyPem`. Jangan pernah memakai
   * fingerprint kiriman pihak yang sedang diverifikasi: ia bisa mengirim
   * fingerprint host asli bersama public key miliknya sendiri.
   */
  public static verifyPinnedKey(publicKeyPem: string, expectedFp: string): boolean {
    const expected = (expectedFp || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) return false;
    const actual = Buffer.from(SecurityAgent.publicKeyFingerprint(publicKeyPem), "hex");
    return crypto.timingSafeEqual(actual, Buffer.from(expected, "hex"));
  }

  public static hash(data: string): string {
    return crypto.createHash("sha256").update(data, "utf8").digest("hex");
  }

  /**
   * generateVisualIdentity(): Generate ANSI color bar from fingerprint.
   */
  public static generateVisualIdentity(fingerprint: string): string {
    // Available ANSI background colors (16 colors)
    const colors = [
      41, 42, 43, 44, 45, 46, 47, 100, 101, 102, 103, 104, 105, 106, 107, 40,
    ];

    // Generate MD5 hash from the fingerprint
    const md5Hash = crypto.createHash("md5").update(fingerprint).digest("hex");

    // Split into 16 hex pairs (2 chars each)
    const hexBytes = md5Hash.match(/.{1,2}/g) || [];

    let row = "";
    const colorsPerRow = 8; // 8 blocks per row

    hexBytes.forEach((hex: string, index: number) => {
      const decimalValue = parseInt(hex, 16);
      const colorIndex = decimalValue % colors.length;
      const color = colors[colorIndex];

      // Add colored block (4 spaces wide)
      row += `\x1b[${color}m    \x1b[0m`;

      // Add newline after 8 blocks
      if ((index + 1) % colorsPerRow === 0 && index + 1 < hexBytes.length) {
        row += "\n";
      }
    });

    return row;
  }
}
