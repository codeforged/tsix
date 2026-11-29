import { describe, it, expect } from "vitest";
import { encodeQr, qrCapacity, qrToSvg, qrToTerminal, rsRemainderForTest, type QrEcc } from "./QrCode";

// ---------------------------------------------------------------------------
// Pembaca QR minimal (independen dari jalur encoder sejauh mungkin): baca format,
// buka mask, ambil codeword zigzag, cek sindrom RS = 0, lalu parse byte mode.
// ---------------------------------------------------------------------------

const GF_EXP: number[] = [];
const GF_LOG: number[] = new Array(256).fill(0);
{
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[(GF_LOG[a] + GF_LOG[b]) % 255]);

/** Sindrom S_i = c(α^i), i = 0..n-1 (generator QR berakar di α^0..α^(n-1)). */
function syndromesZero(block: number[], eccLen: number): boolean {
    for (let i = 0; i < eccLen; i++) {
        let s = 0;
        for (const c of block) s = gfMul(s, GF_EXP[i]) ^ c;
        if (s !== 0) return false;
    }
    return true;
}

const FORMAT_ECC: Record<number, QrEcc> = { 1: "L", 0: "M", 3: "Q", 2: "H" };
const BLOCKS: Record<QrEcc, number[]> = {
    L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
    M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
    Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
    H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};
const ECC_PER_BLOCK: Record<QrEcc, number[]> = {
    L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
    M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
    Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
    H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const ALIGN: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

function isFunctionModule(version: number, x: number, y: number): boolean {
    const size = version * 4 + 17;
    if ((x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)) return true; // finder+separator+format
    if (x === 6 || y === 6) return true; // timing
    const al = ALIGN[version - 1];
    for (const ax of al)
        for (const ay of al) {
            const corner = (ax === 6 && ay === 6) || (ax === 6 && ay === al[al.length - 1]) || (ax === al[al.length - 1] && ay === 6);
            if (!corner && Math.abs(x - ax) <= 2 && Math.abs(y - ay) <= 2) return true;
        }
    if (version >= 7 && ((x >= size - 11 && x < size - 8 && y < 6) || (y >= size - 11 && y < size - 8 && x < 6))) return true;
    return false;
}

const MASKS = [
    (x: number, y: number) => (x + y) % 2 === 0,
    (_x: number, y: number) => y % 2 === 0,
    (x: number) => x % 3 === 0,
    (x: number, y: number) => (x + y) % 3 === 0,
    (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function readQr(m: boolean[][]): { text: Buffer; ecc: QrEcc; mask: number; version: number } {
    const size = m.length;
    const version = (size - 17) / 4;
    // Format salinan pertama (bit 14..0) dibaca sesuai ISO 18004 gambar 25.
    const bits: number[] = [];
    for (let x = 0; x <= 5; x++) bits.push(+m[8][x]);
    bits.push(+m[8][7], +m[8][8], +m[7][8]);
    for (let y = 5; y >= 0; y--) bits.push(+m[y][8]);
    // bits[0] = bit 14 (MSB)
    let fmt = 0;
    for (const b of bits) fmt = (fmt << 1) | b;
    fmt ^= 0x5412;
    const data5 = fmt >> 10;
    const ecc = FORMAT_ECC[data5 >> 3];
    const mask = data5 & 7;

    // Salinan kedua harus sama.
    const bits2: number[] = [];
    for (let y = size - 1; y >= size - 7; y--) bits2.push(+m[y][8]);
    for (let x = size - 8; x < size; x++) bits2.push(+m[8][x]);
    expect(bits2).toEqual(bits);
    expect(m[size - 8][8]).toBe(true); // dark module

    const cw: number[] = [];
    let cur = 0,
        n = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) {
            for (let j = 0; j < 2; j++) {
                const x = right - j;
                const upward = ((right + 1) & 2) === 0;
                const y = upward ? size - 1 - vert : vert;
                if (isFunctionModule(version, x, y)) continue;
                const bit = m[y][x] !== MASKS[mask](x, y);
                cur = (cur << 1) | +bit;
                if (++n % 8 === 0) {
                    cw.push(cur);
                    cur = 0;
                }
            }
        }
    }
    const numBlocks = BLOCKS[ecc][version - 1];
    const eccLen = ECC_PER_BLOCK[ecc][version - 1];
    const total = Math.floor(n / 8) - (cw.length - Math.floor(n / 8));
    const raw = cw.slice(0, total);
    const shortLen = Math.floor(raw.length / numBlocks);
    const numShort = numBlocks - (raw.length % numBlocks);
    const blocks: number[][] = Array.from({ length: numBlocks }, () => []);
    let k = 0;
    const dataLen = (b: number) => shortLen - eccLen + (b < numShort ? 0 : 1);
    for (let i = 0; i < shortLen - eccLen + 1; i++)
        for (let b = 0; b < numBlocks; b++) if (i < dataLen(b)) blocks[b].push(raw[k++]);
    for (let i = 0; i < eccLen; i++) for (let b = 0; b < numBlocks; b++) blocks[b].push(raw[k++]);
    const data: number[] = [];
    for (let b = 0; b < numBlocks; b++) {
        expect(syndromesZero(blocks[b], eccLen)).toBe(true);
        data.push(...blocks[b].slice(0, dataLen(b)));
    }
    // Parse byte mode.
    let bitPos = 0;
    const take = (len: number) => {
        let v = 0;
        for (let i = 0; i < len; i++, bitPos++) v = (v << 1) | ((data[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
        return v;
    };
    expect(take(4)).toBe(0b0100);
    const count = take(version < 10 ? 8 : 16);
    const out = Buffer.alloc(count);
    for (let i = 0; i < count; i++) out[i] = take(8);
    return { text: out, ecc, mask, version };
}

describe("QrCode — encoder QR byte mode (kode jaringan & kode dashboard)", () => {
    it("Reed-Solomon: vektor 1-M 'HELLO WORLD' dari literatur", () => {
        const data = [0x20, 0x5b, 0x0b, 0x78, 0xd1, 0x72, 0xdc, 0x4d, 0x43, 0x40, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
        expect(rsRemainderForTest(data, 10)).toEqual([0xc4, 0x23, 0x27, 0x77, 0xeb, 0xd7, 0xe7, 0xe2, 0x5d, 0x17]);
    });

    it("kapasitas byte mode versi 1-10 sesuai tabel ISO 18004", () => {
        const table: Record<QrEcc, number[]> = {
            L: [17, 32, 53, 78, 106, 134, 154, 192, 230, 271],
            M: [14, 26, 42, 62, 84, 106, 122, 152, 180, 213],
            Q: [11, 20, 32, 46, 60, 74, 86, 108, 130, 151],
            H: [7, 14, 24, 34, 44, 58, 64, 84, 98, 119],
        };
        for (const ecc of ["L", "M", "Q", "H"] as QrEcc[])
            for (let v = 1; v <= 10; v++) expect(qrCapacity(v, ecc), `${v}-${ecc}`).toBe(table[ecc][v - 1]);
    });

    it("format info M mask 0 = 101010000010010 (tabel ISO)", () => {
        // Paksa mask 0 lalu baca 15 bit format salinan pertama.
        const qr = encodeQr("TSIX", { ecc: "M", mask: 0, boostEcc: false });
        const m = qr.modules;
        const bits: number[] = [];
        for (let x = 0; x <= 5; x++) bits.push(+m[8][x]);
        bits.push(+m[8][7], +m[8][8], +m[7][8]);
        for (let y = 5; y >= 0; y--) bits.push(+m[y][8]);
        expect(bits.join("")).toBe("101010000010010");
    });

    const samples = [
        "tsixnet2-" + "a".repeat(58),
        "ldash2:wintsix:3:abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst:1a2b3c4d",
        "x",
        "Halo — dunia ✓",
        "z".repeat(200), // versi 10
    ];
    for (const ecc of ["L", "M", "Q", "H"] as QrEcc[]) {
        for (const text of samples) {
            if (Buffer.byteLength(text) > qrCapacity(10, ecc)) continue;
            it(`roundtrip ${ecc}: ${text.slice(0, 24)}… (${Buffer.byteLength(text)} B)`, () => {
                const qr = encodeQr(text, { ecc, boostEcc: false });
                const r = readQr(qr.modules);
                expect(r.text.toString("utf8")).toBe(text);
                expect(r.ecc).toBe(ecc);
                expect(r.version).toBe(qr.version);
                expect(r.mask).toBe(qr.mask);
            });
        }
    }

    it("semua 8 mask menghasilkan kode yang terbaca", () => {
        for (let mask = 0; mask < 8; mask++) {
            const qr = encodeQr("ldash2:host:1:fp:cs", { ecc: "M", mask });
            expect(readQr(qr.modules).text.toString()).toBe("ldash2:host:1:fp:cs");
        }
    });

    it("versi terkecil yang muat dipilih; terlalu panjang ditolak", () => {
        expect(encodeQr("a".repeat(14), { ecc: "M" }).version).toBe(1);
        expect(encodeQr("a".repeat(5), { ecc: "M" }).ecc).toBe("H"); // level dinaikkan gratis
        expect(readQr(encodeQr("a".repeat(5)).modules).ecc).toBe("H");
        expect(encodeQr("a".repeat(15), { ecc: "M" }).version).toBe(2);
        expect(() => encodeQr("a".repeat(214), { ecc: "M" })).toThrow(/terlalu panjang/);
    });

    it("pola finder & timing di tempatnya", () => {
        const { modules: m, size } = encodeQr("TSIX");
        for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
            for (let i = 0; i < 7; i++) {
                expect(m[oy][ox + i]).toBe(true);
                expect(m[oy + 6][ox + i]).toBe(true);
            }
            expect(m[oy + 1][ox + 1]).toBe(false);
            expect(m[oy + 3][ox + 3]).toBe(true);
        }
        for (let i = 8; i < size - 8; i++) expect(m[6][i]).toBe(i % 2 === 0);
    });

    it("terminal: setengah blok, 2 baris modul per baris teks, latar terang eksplisit", () => {
        const qr = encodeQr("TSIX");
        const text = qrToTerminal(qr, { margin: 2 });
        const lines = text.trimEnd().split("\n");
        expect(lines.length).toBe(Math.ceil((qr.size + 4) / 2));
        expect(text).toContain("\x1b[");
        const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
        for (const l of plain) expect([...l].length).toBe(qr.size + 4);
        expect(plain.join("")).toMatch(/^[ ▀▄█]+$/);
        // Margin atas: baris pertama kosong (modul terang semua).
        expect(plain[0].trim()).toBe("");
    });

    it("SVG: satu path, ukuran sesuai skala & margin", () => {
        const qr = encodeQr("TSIX");
        const svg = qrToSvg(qr, { scale: 4, margin: 4 });
        const px = (qr.size + 8) * 4;
        expect(svg).toMatch(new RegExp(`^<svg [^>]*width="${px}" height="${px}"`));
        expect((svg.match(/<path /g) ?? []).length).toBe(1);
        expect(svg).not.toContain("TSIX"); // isi tidak bocor sebagai teks
    });
});
