import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import { SecurityAgent } from "./SecurityAgent";

/**
 * SEC-09: lapisan sesi v2 — IV = instance (8 byte acak) || counter (4 byte LE),
 * penerima menolak paket yang sudah pernah diterima. Format wire tetap
 * IV(12) || tag(16) || ciphertext, jadi pengirim lama (IV acak) tetap diterima.
 */
function pair() {
    const key = SecurityAgent.generateSessionKey();
    const a = new SecurityAgent();
    const b = new SecurityAgent();
    a.setSessionKey(key);
    b.setSessionKey(key);
    return { a, b, key };
}

describe("SecurityAgent anti-replay (SEC-09)", () => {
    it("paket yang sama didekripsi dua kali → percobaan kedua ditolak (replay)", () => {
        const { a, b } = pair();
        const wire = a.securePacketOut("halo");
        expect(b.securePacketIn(wire)).toBe("halo");
        expect(b.lastInFailure).toBe("none");
        expect(b.securePacketIn(wire)).toBe("");
        expect(b.lastInFailure).toBe("replay");
    });

    it("berlaku juga untuk jalur biner (RawBuffer / Raw)", () => {
        const { a, b } = pair();
        const raw = a.securePacketOutRaw(Buffer.from([0x80, 0xff, 0x00])) as Buffer;
        expect(b.securePacketInRawBuffer(raw)).toEqual(Buffer.from([0x80, 0xff, 0x00]));
        expect(b.securePacketInRawBuffer(raw)).toBeNull();
        expect(b.lastInFailure).toBe("replay");
        const raw2 = a.securePacketOutRaw("x") as Buffer;
        expect(b.securePacketInRaw(raw2)).toBe("x");
        expect(b.securePacketInRaw(raw2)).toBe("");
    });

    it("IV = instance || counter: unik, counter naik, instance tetap dalam satu agent", () => {
        const { a } = pair();
        const ivs = [0, 1, 2].map(() => (a.securePacketOutRaw("x") as Buffer).subarray(0, 12));
        expect(new Set(ivs.map((b) => b.toString("hex"))).size).toBe(3);
        expect(ivs[0].subarray(0, 8).equals(ivs[2].subarray(0, 8))).toBe(true);
        expect(ivs.map((iv) => iv.readUInt32LE(8))).toEqual([0, 1, 2]);
        // agent lain (mis. restart) → instance lain
        const c = new SecurityAgent();
        c.setSessionKey(SecurityAgent.generateSessionKey());
        expect((c.securePacketOutRaw("x") as Buffer).subarray(0, 8).equals(ivs[0].subarray(0, 8))).toBe(false);
    });

    it("urutan terbalik dalam jendela diterima; lebih tua dari jendela ditolak", () => {
        const { a, b } = pair();
        const pkts = Array.from({ length: 70 }, (_, i) => a.securePacketOut(`m${i}`));
        expect(b.securePacketIn(pkts[5])).toBe("m5");
        expect(b.securePacketIn(pkts[3])).toBe("m3"); // terlambat, masih dalam jendela
        expect(b.securePacketIn(pkts[69])).toBe("m69");
        expect(b.securePacketIn(pkts[4])).toBe(""); // 65 di bawah tertinggi → terlalu tua
        expect(b.lastInFailure).toBe("replay");
    });

    it("tag rusak → 'auth', bukan 'replay'; frame palsu tidak menggeser jendela", () => {
        const { a, b } = pair();
        const raw = a.securePacketOutRaw("asli") as Buffer;
        const forged = Buffer.from(raw);
        forged[forged.length - 1] ^= 1;
        expect(b.securePacketInRaw(forged)).toBe("");
        expect(b.lastInFailure).toBe("auth");
        expect(b.securePacketInRaw(raw)).toBe("asli");
        expect(b.securePacketInRaw(Buffer.alloc(5))).toBe("");
        expect(b.lastInFailure).toBe("malformed");
    });

    it("pengirim lama dengan IV acak (firmware/app 1.x) tetap diterima; duplikat persisnya ditolak", () => {
        const { b, key } = pair();
        const legacy = (text: string) => {
            const iv = crypto.randomBytes(12);
            const c = crypto.createCipheriv("chacha20-poly1305", key, iv, { authTagLength: 16 });
            const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
            return Buffer.concat([iv, c.getAuthTag(), ct]).toString("hex");
        };
        const p1 = legacy("satu");
        const p2 = legacy("dua");
        expect(b.securePacketIn(p1)).toBe("satu");
        expect(b.securePacketIn(p2)).toBe("dua");
        expect(b.securePacketIn(p1)).toBe("");
    });

    it("kunci sesi baru → state anti-replay & counter direset", () => {
        const { a, b } = pair();
        const wire = a.securePacketOut("lama");
        expect(b.securePacketIn(wire)).toBe("lama");
        const k2 = SecurityAgent.generateSessionKey();
        a.setSessionKey(k2);
        b.setSessionKey(k2);
        expect((a.securePacketOutRaw("x") as Buffer).readUInt32LE(8)).toBe(0);
        expect(b.securePacketIn(a.securePacketOut("baru"))).toBe("baru");
    });

    it("tanpa kunci sesi: perilaku plaintext lama tidak berubah", () => {
        const s = new SecurityAgent();
        expect(s.securePacketOut("plain")).toBe("plain");
        expect(s.securePacketIn("plain")).toBe("plain");
        expect(s.securePacketIn("plain")).toBe("plain");
    });
});
