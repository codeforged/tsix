/**
 * Mqtnl2Keys — turunan kunci jaringan dan kode bergabung MQTNL2.
 * Spesifikasi: wiki/mqtnl2-spec.md §3.
 *
 *   networkSecret : 32 byte acak
 *   networkId     = HKDF(networkSecret, "", "mqtnl2/network-id",   16)
 *   networkKey    = HKDF(networkSecret, "", "mqtnl2/network-aead", 32)
 *   senderKey(src)= HKDF(networkKey,    "", "mqtnl2/sender/"+src,  32)
 *
 * Kode bergabung: "tsixnet2-" + base32(networkSecret || SHA-256(networkSecret)[0:4]).
 */
import * as crypto from "crypto";

export const NETWORK_SECRET_BYTES = 32;
export const NETWORK_ID_BYTES = 16;
export const JOIN_CODE_PREFIX = "tsixnet2-";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** base32 RFC 4648, huruf kecil, tanpa padding. */
export function base32Encode(buf: Buffer): string {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of buf) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += B32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += B32[(value << (5 - bits)) & 31];
    return out;
}

/** Kebalikan base32Encode; huruf besar diterima. Null bila ada karakter tidak valid. */
export function base32Decode(text: string): Buffer | null {
    const clean = text.toLowerCase().replace(/=+$/, "");
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const ch of clean) {
        const idx = B32.indexOf(ch);
        if (idx < 0) return null;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}

function hkdf(ikm: Buffer, info: string, length: number): Buffer {
    return Buffer.from(crypto.hkdfSync("sha256", ikm, Buffer.alloc(0), Buffer.from(info, "utf8"), length));
}

export interface NetworkKeys {
    networkId: Buffer;
    /** networkId dalam base32 (26 karakter), dipakai di topik. */
    networkIdText: string;
    networkKey: Buffer;
}

export function deriveNetwork(networkSecret: Buffer): NetworkKeys {
    if (!Buffer.isBuffer(networkSecret) || networkSecret.length !== NETWORK_SECRET_BYTES) {
        throw new Error(`networkSecret harus ${NETWORK_SECRET_BYTES} byte`);
    }
    const networkId = hkdf(networkSecret, "mqtnl2/network-id", NETWORK_ID_BYTES);
    return {
        networkId,
        networkIdText: base32Encode(networkId),
        networkKey: hkdf(networkSecret, "mqtnl2/network-aead", 32),
    };
}

/** Kunci AEAD per alamat pengirim (§3.1). */
export function senderKey(networkKey: Buffer, src: string): Buffer {
    return hkdf(networkKey, `mqtnl2/sender/${src}`, 32);
}

export function generateNetworkSecret(): Buffer {
    return crypto.randomBytes(NETWORK_SECRET_BYTES);
}

function checksum(secret: Buffer): Buffer {
    return crypto.createHash("sha256").update(secret).digest().subarray(0, 4);
}

export function encodeJoinCode(networkSecret: Buffer): string {
    deriveNetwork(networkSecret); // validasi panjang
    return JOIN_CODE_PREFIX + base32Encode(Buffer.concat([networkSecret, checksum(networkSecret)]));
}

/** Dekode kode bergabung; error berisi alasan (format / salah ketik). */
export function decodeJoinCode(code: string): { secret: Buffer } | { error: string } {
    const text = String(code ?? "").trim().toLowerCase().replace(/[\s-]+$/g, "");
    if (!text.startsWith(JOIN_CODE_PREFIX)) return { error: `kode bergabung harus diawali ${JOIN_CODE_PREFIX}` };
    const raw = base32Decode(text.slice(JOIN_CODE_PREFIX.length));
    if (!raw || raw.length !== NETWORK_SECRET_BYTES + 4) return { error: "kode bergabung tidak valid (panjang)" };
    const secret = raw.subarray(0, NETWORK_SECRET_BYTES);
    if (!crypto.timingSafeEqual(raw.subarray(NETWORK_SECRET_BYTES), checksum(secret))) {
        return { error: "kode bergabung salah ketik (checksum tidak cocok)" };
    }
    return { secret: Buffer.from(secret) };
}
