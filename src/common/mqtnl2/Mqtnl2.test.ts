import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import {
    base32Decode,
    base32Encode,
    decodeJoinCode,
    deriveNetwork,
    encodeJoinCode,
    generateNetworkSecret,
    senderKey,
} from "./Mqtnl2Keys";
import { FrameType, Fmt, Flags, decodeHeader, isValidAddress, openFrame, sealFrame, unicastTopic, Mqtnl2Frame } from "./Mqtnl2Frame";
import { ReplayWindow } from "./ReplayWindow";

describe("base32 (RFC 4648 §10, huruf kecil tanpa padding)", () => {
    const vectors: Array<[string, string]> = [
        ["", ""],
        ["f", "my"],
        ["fo", "mzxq"],
        ["foo", "mzxw6"],
        ["foob", "mzxw6yq"],
        ["fooba", "mzxw6ytb"],
        ["foobar", "mzxw6ytboi"],
    ];
    it("encode/decode sesuai vektor RFC", () => {
        for (const [plain, enc] of vectors) {
            expect(base32Encode(Buffer.from(plain))).toBe(enc);
            expect(base32Decode(enc)!.toString()).toBe(plain);
            expect(base32Decode(enc.toUpperCase())!.toString()).toBe(plain);
        }
    });
    it("karakter tidak valid → null", () => {
        expect(base32Decode("mzx1")).toBeNull();
        expect(base32Decode("mz-x")).toBeNull();
    });
});

describe("turunan kunci jaringan (§3.1)", () => {
    const secret = Buffer.from([...Array(32).keys()]);

    it("deterministik, networkId 16 byte → 26 karakter base32, kunci 32 byte", () => {
        const a = deriveNetwork(secret);
        const b = deriveNetwork(Buffer.from(secret));
        expect(a.networkId.length).toBe(16);
        expect(a.networkIdText).toMatch(/^[a-z2-7]{26}$/);
        expect(a.networkKey.length).toBe(32);
        expect(a.networkIdText).toBe(b.networkIdText);
        expect(a.networkKey.equals(b.networkKey)).toBe(true);
    });

    it("networkId dan networkKey adalah HKDF-SHA256 dengan info sesuai spesifikasi", () => {
        const id = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(0), Buffer.from("mqtnl2/network-id"), 16));
        const key = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(0), Buffer.from("mqtnl2/network-aead"), 32));
        const n = deriveNetwork(secret);
        expect(n.networkId.equals(id)).toBe(true);
        expect(n.networkKey.equals(key)).toBe(true);
        expect(n.networkKey.equals(n.networkId)).toBe(false);
    });

    it("senderKey berbeda per alamat dan per jaringan", () => {
        const n = deriveNetwork(secret);
        const other = deriveNetwork(generateNetworkSecret());
        expect(senderKey(n.networkKey, "rumah").equals(senderKey(n.networkKey, "kebun"))).toBe(false);
        expect(senderKey(n.networkKey, "rumah").equals(senderKey(other.networkKey, "rumah"))).toBe(false);
    });

    it("panjang secret salah → error", () => {
        expect(() => deriveNetwork(Buffer.alloc(31))).toThrow();
    });
});

describe("kode bergabung (§3.3)", () => {
    it("round-trip, huruf besar dan spasi di ujung diterima", () => {
        const s = generateNetworkSecret();
        const code = encodeJoinCode(s);
        expect(code).toMatch(/^tsixnet2-[a-z2-7]+$/);
        for (const variant of [code, code.toUpperCase().replace("TSIXNET2-", "tsixnet2-"), `  ${code}  `]) {
            const r = decodeJoinCode(variant);
            expect("secret" in r && r.secret.equals(s)).toBe(true);
        }
    });

    it("salah ketik satu karakter → ditolak checksum", () => {
        const code = encodeJoinCode(generateNetworkSecret());
        const i = 15;
        const typo = code.slice(0, i) + (code[i] === "a" ? "b" : "a") + code.slice(i + 1);
        const r = decodeJoinCode(typo);
        expect("error" in r && r.error).toMatch(/salah ketik|panjang/);
    });

    it("prefix salah / panjang salah → ditolak", () => {
        expect("error" in decodeJoinCode("tsixnet1-abc")).toBe(true);
        expect("error" in decodeJoinCode("tsixnet2-abc")).toBe(true);
    });
});

describe("frame + AEAD jaringan (§4–§6)", () => {
    const net = deriveNetwork(Buffer.from([...Array(32).keys()]));
    const keyFor = (src: string) => senderKey(net.networkKey, src);
    const topic = unicastTopic(net.networkIdText, "kebun");
    const frame = (over: Partial<Mqtnl2Frame["header"]> = {}, payload = Buffer.from("halo kebun")): Mqtnl2Frame => ({
        header: {
            type: FrameType.DATA,
            fmt: Fmt.TEXT,
            flags: 0,
            instanceId: 0x01020304,
            counter: 5n,
            src: "rumah",
            dst: "kebun",
            srcPort: 1000,
            dstPort: 24,
            fragCount: 1,
            fragIndex: 0,
            totalSize: payload.length,
            ...over,
        },
        payload,
    });

    it("round-trip: payload dan header kembali utuh; payload tidak terlihat di wire", () => {
        const wire = sealFrame(frame(), keyFor("rumah"), topic);
        expect(wire.includes(Buffer.from("halo kebun"))).toBe(false);
        const r = openFrame(wire, topic, keyFor);
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.frame.payload.toString()).toBe("halo kebun");
            expect(r.frame.header.counter).toBe(5n);
            expect(r.frame.header.src).toBe("rumah");
        }
    });

    it("alamat UUID (deviceId Lantana, 36 karakter) round-trip", () => {
        const dev = "7f352db1-c787-4976-b441-d1bf7387fe49";
        const t = unicastTopic(net.networkIdText, "kebun");
        const wire = sealFrame(frame({ src: dev }), keyFor(dev), t);
        const r = openFrame(wire, t, keyFor);
        expect(r.ok && r.frame.header.src).toBe(dev);
    });

    it("byte payload (OTA) tetap persis; overhead = 46 + panjang dua alamat", () => {
        const bytes = crypto.randomBytes(4096);
        const wire = sealFrame(frame({ fmt: Fmt.BYTES, totalSize: 4096 }, bytes), keyFor("rumah"), topic);
        expect(wire.length).toBe(4096 + 46 + "rumah".length + "kebun".length);
        const r = openFrame(wire, topic, keyFor);
        expect(r.ok && r.frame.payload.equals(bytes)).toBe(true);
    });

    it("setiap byte header/ciphertext/tag yang diubah → aead", () => {
        const wire = sealFrame(frame(), keyFor("rumah"), topic);
        for (let i = 0; i < wire.length; i++) {
            const bad = Buffer.from(wire);
            bad[i] ^= 0x01;
            const r = openFrame(bad, topic, keyFor);
            expect(r.ok, `byte ${i}`).toBe(false);
        }
    });

    it("dipindah ke topik lain (alamat atau jaringan lain) → aead", () => {
        const wire = sealFrame(frame(), keyFor("rumah"), topic);
        expect(openFrame(wire, unicastTopic(net.networkIdText, "gudang"), keyFor).ok).toBe(false);
        expect(openFrame(wire, unicastTopic("a".repeat(26), "kebun"), keyFor).ok).toBe(false);
    });

    it("pengirim memalsukan src (kunci src lain) → aead", () => {
        const forged = sealFrame(frame({ src: "rumah" }), keyFor("penyusup"), topic);
        const r = openFrame(forged, topic, keyFor);
        expect(r).toEqual(expect.objectContaining({ ok: false, reason: "aead" }));
    });

    it("tanpa kode bergabung (kunci jaringan lain) → aead", () => {
        const outsider = deriveNetwork(generateNetworkSecret());
        const wire = sealFrame(frame(), senderKey(outsider.networkKey, "rumah"), topic);
        expect(openFrame(wire, topic, keyFor).ok).toBe(false);
    });

    it("header tidak valid → malformed (versi, type, flags, alamat, fragmen)", () => {
        const wire = sealFrame(frame(), keyFor("rumah"), topic);
        const v1 = Buffer.from(wire);
        v1[0] = 0x01;
        expect(openFrame(v1, topic, keyFor)).toEqual({ ok: false, reason: "malformed" });
        expect(openFrame(Buffer.alloc(10), topic, keyFor)).toEqual({ ok: false, reason: "malformed" });
        expect(() => sealFrame(frame({ type: 0x100 }), keyFor("rumah"), topic)).toThrow();
        // Flag aplikasi 1.x apa pun (mis. 0x0A firmware lama, 20 handshake) tetap diterima.
        for (const t of [0x0a, 20, 0x99]) {
            const r = openFrame(sealFrame(frame({ type: t }), keyFor("rumah"), topic), topic, keyFor);
            expect(r.ok && r.frame.header.type).toBe(t);
        }
        expect(() => sealFrame(frame({ flags: 0x80 }), keyFor("rumah"), topic)).toThrow();
        expect(() => sealFrame(frame({ src: "Rumah" }), keyFor("rumah"), topic)).toThrow();
        expect(() => sealFrame(frame({ fragIndex: 1, fragCount: 1 }), keyFor("rumah"), topic)).toThrow();
    });

    it("flags dan broadcast dst terbawa", () => {
        const b = frame({ dst: "*", flags: Flags.SESSION_ENCRYPTED | Flags.FORWARDED });
        const bt = unicastTopic(net.networkIdText, "*");
        const r = openFrame(sealFrame(b, keyFor("rumah"), bt), bt, keyFor);
        expect(r.ok && r.frame.header.dst).toBe("*");
        expect(r.ok && r.frame.header.flags).toBe(3);
    });

    it("decodeHeader membaca counter 64-bit penuh", () => {
        const wire = sealFrame(frame({ counter: 0xfffffffffffffffen }), keyFor("rumah"), topic);
        expect(decodeHeader(wire)!.header.counter).toBe(0xfffffffffffffffen);
    });

    it("isValidAddress: huruf kecil/angka/._- 1..63; karakter topik ditolak", () => {
        expect(isValidAddress("tsix-a1b2c3")).toBe(true);
        expect(isValidAddress("kebun_2")).toBe(true); // interface kedua: <host>_2 (installer)
        expect(isValidAddress("a".repeat(63))).toBe(true);
        expect(isValidAddress("a".repeat(64))).toBe(false);
        // deviceId Lantana = UUID (36 karakter)
        expect(isValidAddress("7f352db1-c787-4976-b441-d1bf7387fe49")).toBe(true);
        for (const bad of ["", "a/b", "a+b", "a#b", "A", "*"]) expect(isValidAddress(bad)).toBe(false);
        expect(isValidAddress("*", true)).toBe(true);
    });
});

describe("ReplayWindow (§6 langkah 4)", () => {
    it("counter yang sama ditolak; urutan acak dalam jendela diterima sekali", () => {
        const w = new ReplayWindow();
        for (const c of [10n, 12n, 11n, 5n]) {
            expect(w.check("k", c)).toBe(true);
            w.accept("k", c);
            expect(w.check("k", c)).toBe(false);
        }
    });

    it("lebih tua dari 64 di bawah tertinggi → ditolak", () => {
        const w = new ReplayWindow();
        w.accept("k", 100n);
        expect(w.check("k", 37n)).toBe(true); // 100-37 = 63
        expect(w.check("k", 36n)).toBe(false); // 64
    });

    it("lompatan besar mereset bitmap; kunci berbeda independen", () => {
        const w = new ReplayWindow();
        w.accept("k", 1n);
        w.accept("k", 1000n);
        expect(w.check("k", 999n)).toBe(true);
        expect(w.check("k", 1000n)).toBe(false);
        expect(w.check("lain", 1000n)).toBe(true);
    });

    it("jumlah kunci dibatasi (LRU)", () => {
        const w = new ReplayWindow(2);
        w.accept("a", 1n);
        w.accept("b", 1n);
        w.accept("c", 1n);
        expect(w.size).toBe(2);
        expect(w.check("a", 1n)).toBe(true); // "a" sudah digusur
    });
});

describe("vektor uji bersama (§13, test-vectors.json)", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vectors = require("./test-vectors.json");

    it("file vektor sama persis dengan implementasi (regenerasi: scripts/mqtnl2-vectors.ts)", async () => {
        const { buildVectors } = await import("../../../scripts/mqtnl2-vectors");
        expect(JSON.parse(JSON.stringify(buildVectors()))).toEqual(vectors);
    });

    it("setiap wireHex dibuka kembali ke header + payload yang tercatat", () => {
        const net = deriveNetwork(Buffer.from(vectors.networkSecretHex, "hex"));
        expect(net.networkIdText).toBe(vectors.networkIdText);
        for (const f of vectors.frames) {
            const r = openFrame(Buffer.from(f.wireHex, "hex"), f.topic, (src) => senderKey(net.networkKey, src));
            expect(r.ok, f.name).toBe(true);
            if (r.ok) {
                expect(r.frame.payload.toString("hex")).toBe(f.payloadHex);
                expect(r.frame.header.counter.toString()).toBe(f.header.counter);
                expect(r.frame.header.instanceId).toBe(f.header.instanceId);
            }
        }
        const r = decodeJoinCode(vectors.joinCode);
        expect("secret" in r && r.secret.toString("hex")).toBe(vectors.networkSecretHex);
    });
});
