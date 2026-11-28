/**
 * Mqtnl2Frame — format frame + enkripsi lapisan jaringan MQTNL2.
 * Spesifikasi: wiki/mqtnl2-spec.md §4–§6. Semua angka little-endian.
 *
 *   ver(1)=0x02 type(1) fmt(1) flags(1) instanceId(4) counter(8)
 *   srcLen(1) src dstLen(1) dst srcPort(2) dstPort(2)
 *   fragCount(2) fragIndex(2) totalSize(4)  ciphertext  tag(16)
 *
 *   kunci = senderKey(networkKey, src); nonce = instanceId(4) || counter(8)
 *   AAD   = utf8(topik) || 0x00 || header
 */
import * as crypto from "crypto";

export const MQTNL2_VERSION = 0x02;
export const TAG_BYTES = 16;
/** 63: muat UUID deviceId Lantana (36). Panjang tetap 1 byte di frame. */
export const MAX_ADDRESS = 63;
export const FIXED_HEADER = 16; // ver..counter

/**
 * `type` = nilai PacketFlags 1.x apa adanya (0..255): aplikasi memakai flag
 * sendiri (transfer file 10–14, handshake 20–22, firmware lama mengirim data
 * dengan 0x0A). Driver hanya menafsirkan ping dan ADDR_*; sisanya diteruskan.
 */
export const FrameType = {
    DATA: 0x00,
    PING_REQUEST: 0x01,
    PING_REPLY: 0x02,
    BROADCAST_PING: 0x03,
    BROADCAST_REPLY: 0x04,
    ADDR_PROBE: 0x20,
    ADDR_CONFLICT: 0x21,
} as const;
const isTypeByte = (t: number) => Number.isInteger(t) && t >= 0 && t <= 0xff;

export const Fmt = { TEXT: 0x00, BYTES: 0x01 } as const;

export const Flags = { SESSION_ENCRYPTED: 0x01, FORWARDED: 0x02 } as const;
const KNOWN_FLAGS = Flags.SESSION_ENCRYPTED | Flags.FORWARDED;

export interface Mqtnl2Header {
    type: number;
    fmt: number;
    flags: number;
    instanceId: number; // uint32
    counter: bigint; // uint64
    src: string;
    dst: string;
    srcPort: number;
    dstPort: number;
    fragCount: number;
    fragIndex: number;
    totalSize: number;
}

export interface Mqtnl2Frame {
    header: Mqtnl2Header;
    payload: Buffer;
}

/** Alamat: [a-z0-9._-]{1,63}, atau "*" untuk broadcast (§3.2). */
export function isValidAddress(addr: string, allowBroadcast = false): boolean {
    if (allowBroadcast && addr === "*") return true;
    return typeof addr === "string" && /^[a-z0-9._-]{1,63}$/.test(addr);
}

export function unicastTopic(networkIdText: string, address: string): string {
    return `mqtnl2/${networkIdText}/${address}`;
}

export function nonceOf(instanceId: number, counter: bigint): Buffer {
    const n = Buffer.alloc(12);
    n.writeUInt32LE(instanceId >>> 0, 0);
    n.writeBigUInt64LE(counter, 4);
    return n;
}

export function encodeHeader(h: Mqtnl2Header): Buffer {
    if (!isValidAddress(h.src)) throw new Error(`alamat src tidak valid: ${h.src}`);
    if (!isValidAddress(h.dst, true)) throw new Error(`alamat dst tidak valid: ${h.dst}`);
    if (!isTypeByte(h.type)) throw new Error(`type harus 0..255: ${h.type}`);
    if (h.fmt !== Fmt.TEXT && h.fmt !== Fmt.BYTES) throw new Error(`fmt tidak dikenal: ${h.fmt}`);
    if ((h.flags & ~KNOWN_FLAGS) !== 0) throw new Error(`flags tidak dikenal: ${h.flags}`);
    if (h.fragCount < 1 || h.fragIndex >= h.fragCount) throw new Error("fragIndex/fragCount tidak valid");
    const src = Buffer.from(h.src, "utf8");
    const dst = Buffer.from(h.dst, "utf8");
    const buf = Buffer.alloc(FIXED_HEADER + 1 + src.length + 1 + dst.length + 2 + 2 + 2 + 2 + 4);
    let o = 0;
    buf.writeUInt8(MQTNL2_VERSION, o++);
    buf.writeUInt8(h.type, o++);
    buf.writeUInt8(h.fmt, o++);
    buf.writeUInt8(h.flags, o++);
    buf.writeUInt32LE(h.instanceId >>> 0, o);
    o += 4;
    buf.writeBigUInt64LE(h.counter, o);
    o += 8;
    buf.writeUInt8(src.length, o++);
    src.copy(buf, o);
    o += src.length;
    buf.writeUInt8(dst.length, o++);
    dst.copy(buf, o);
    o += dst.length;
    buf.writeUInt16LE(h.srcPort, o);
    o += 2;
    buf.writeUInt16LE(h.dstPort, o);
    o += 2;
    buf.writeUInt16LE(h.fragCount, o);
    o += 2;
    buf.writeUInt16LE(h.fragIndex, o);
    o += 2;
    buf.writeUInt32LE(h.totalSize, o);
    return buf;
}

/** Baca header tanpa dekripsi. Null bila bentuknya tidak valid (§6 langkah 1). */
export function decodeHeader(frame: Buffer): { header: Mqtnl2Header; headerLength: number } | null {
    try {
        if (!Buffer.isBuffer(frame) || frame.length < FIXED_HEADER + 1 + 1 + 1 + 12 + TAG_BYTES) return null;
        let o = 0;
        if (frame.readUInt8(o++) !== MQTNL2_VERSION) return null;
        const type = frame.readUInt8(o++);
        const fmt = frame.readUInt8(o++);
        const flags = frame.readUInt8(o++);
        if ((fmt !== Fmt.TEXT && fmt !== Fmt.BYTES) || (flags & ~KNOWN_FLAGS) !== 0) return null;
        const instanceId = frame.readUInt32LE(o);
        o += 4;
        const counter = frame.readBigUInt64LE(o);
        o += 8;
        const srcLen = frame.readUInt8(o++);
        if (srcLen < 1 || srcLen > MAX_ADDRESS) return null;
        const src = frame.subarray(o, o + srcLen).toString("utf8");
        o += srcLen;
        const dstLen = frame.readUInt8(o++);
        if (dstLen < 1 || dstLen > MAX_ADDRESS) return null;
        const dst = frame.subarray(o, o + dstLen).toString("utf8");
        o += dstLen;
        if (frame.length < o + 12 + TAG_BYTES) return null;
        const srcPort = frame.readUInt16LE(o);
        o += 2;
        const dstPort = frame.readUInt16LE(o);
        o += 2;
        const fragCount = frame.readUInt16LE(o);
        o += 2;
        const fragIndex = frame.readUInt16LE(o);
        o += 2;
        const totalSize = frame.readUInt32LE(o);
        o += 4;
        if (!isValidAddress(src) || !isValidAddress(dst, true)) return null;
        if (fragCount < 1 || fragIndex >= fragCount) return null;
        return {
            header: { type, fmt, flags, instanceId, counter, src, dst, srcPort, dstPort, fragCount, fragIndex, totalSize },
            headerLength: o,
        };
    } catch {
        return null;
    }
}

function aadOf(topic: string, header: Buffer): Buffer {
    return Buffer.concat([Buffer.from(topic, "utf8"), Buffer.from([0x00]), header]);
}

/** seal(): bangun frame terenkripsi siap publish ke `topic`. */
export function sealFrame(frame: Mqtnl2Frame, key: Buffer, topic: string): Buffer {
    const header = encodeHeader(frame.header);
    const cipher = crypto.createCipheriv("chacha20-poly1305", key, nonceOf(frame.header.instanceId, frame.header.counter), {
        authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aadOf(topic, header), { plaintextLength: frame.payload.length });
    const ct = Buffer.concat([cipher.update(frame.payload), cipher.final()]);
    return Buffer.concat([header, ct, cipher.getAuthTag()]);
}

export type OpenResult =
    | { ok: true; frame: Mqtnl2Frame }
    | { ok: false; reason: "malformed" | "aead"; header?: Mqtnl2Header };

/**
 * openFrame(): verifikasi + dekripsi. `keyFor(src)` mengembalikan senderKey.
 * Tidak memeriksa replay atau alamat tujuan — itu tugas pemanggil (§6).
 */
export function openFrame(raw: Buffer, topic: string, keyFor: (src: string) => Buffer): OpenResult {
    const decoded = decodeHeader(raw);
    if (!decoded) return { ok: false, reason: "malformed" };
    const { header, headerLength } = decoded;
    const body = raw.subarray(headerLength, raw.length - TAG_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    try {
        const decipher = crypto.createDecipheriv(
            "chacha20-poly1305",
            keyFor(header.src),
            nonceOf(header.instanceId, header.counter),
            { authTagLength: TAG_BYTES },
        );
        decipher.setAAD(aadOf(topic, raw.subarray(0, headerLength)), { plaintextLength: body.length });
        decipher.setAuthTag(tag);
        const payload = Buffer.concat([decipher.update(body), decipher.final()]);
        return { ok: true, frame: { header, payload } };
    } catch {
        return { ok: false, reason: "aead", header };
    }
}
