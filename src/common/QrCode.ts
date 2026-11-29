/**
 * QrCode — encoder QR Code (ISO/IEC 18004) tanpa dependensi.
 *
 * Dipakai untuk menampilkan kode jaringan MQTNL2 dan kode dashboard Lantana
 * supaya bisa dipindai app (K-7). Sengaja kecil dan mudah diaudit:
 *   - hanya byte mode (teks UTF-8), versi 1-10 (≤ 271 byte di ECC L);
 *   - level koreksi L/M/Q/H, default M;
 *   - mask dipilih dengan aturan penalti standar (atau dipaksa lewat opsi).
 * Struktur mengikuti implementasi referensi Project Nayuki (MIT).
 *
 * Render: `qrToTerminal` (setengah blok Unicode + warna ANSI eksplisit, jadi
 * terbaca di terminal gelap maupun terang) dan `qrToSvg` (satu <path>).
 */

export type QrEcc = "L" | "M" | "Q" | "H";

export interface QrCode {
    version: number;
    size: number;
    ecc: QrEcc;
    mask: number;
    /** modules[y][x] — true = modul gelap. */
    modules: boolean[][];
}

const MAX_VERSION = 10;
const ECC_ORDER: QrEcc[] = ["L", "M", "Q", "H"];
const ECC_FORMAT_BITS: Record<QrEcc, number> = { L: 1, M: 0, Q: 3, H: 2 };
// Index = versi - 1 (tabel 9 ISO 18004).
const ECC_PER_BLOCK: Record<QrEcc, number[]> = {
    L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
    M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
    Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
    H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const NUM_BLOCKS: Record<QrEcc, number[]> = {
    L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
    M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
    Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
    H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};

/** Jumlah modul data (termasuk sisa bit) untuk satu versi. */
function numRawDataModules(ver: number): number {
    let result = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
        const numAlign = Math.floor(ver / 7) + 2;
        result -= (25 * numAlign - 10) * numAlign - 55;
        if (ver >= 7) result -= 36;
    }
    return result;
}

function numDataCodewords(ver: number, ecc: QrEcc): number {
    return Math.floor(numRawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver - 1] * NUM_BLOCKS[ecc][ver - 1];
}

const countBits = (ver: number) => (ver < 10 ? 8 : 16);

/** Kapasitas byte mode (byte) untuk versi + level. */
export function qrCapacity(ver: number, ecc: QrEcc): number {
    return Math.floor((numDataCodewords(ver, ecc) * 8 - 4 - countBits(ver)) / 8);
}

// --- Reed-Solomon GF(2^8), polinom 0x11D ----------------------------------

function gfMul(x: number, y: number): number {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d);
        z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xff;
}

function rsDivisor(degree: number): number[] {
    const result = new Array<number>(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < result.length; j++) {
            result[j] = gfMul(result[j], root);
            if (j + 1 < result.length) result[j] ^= result[j + 1];
        }
        root = gfMul(root, 0x02);
    }
    return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
    const result = new Array<number>(divisor.length).fill(0);
    for (const b of data) {
        const factor = b ^ (result.shift() as number);
        result.push(0);
        divisor.forEach((coef, i) => (result[i] ^= gfMul(coef, factor)));
    }
    return result;
}

/** Hanya untuk test: sisa RS dengan generator berderajat `degree`. */
export function rsRemainderForTest(data: number[], degree: number): number[] {
    return rsRemainder(data, rsDivisor(degree));
}

// --- Encoder ---------------------------------------------------------------

export interface QrOptions {
    /** Level koreksi minimum; default M. */
    ecc?: QrEcc;
    /** Naikkan level koreksi bila masih muat di versi yang sama; default true. */
    boostEcc?: boolean;
    /** Paksa mask 0-7 (default: pilih penalti terkecil). */
    mask?: number;
}

export function encodeQr(text: string | Uint8Array, opts: QrOptions = {}): QrCode {
    const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
    let ecc: QrEcc = opts.ecc ?? "M";

    let version = 0;
    for (let v = 1; v <= MAX_VERSION; v++) {
        if (bytes.length <= qrCapacity(v, ecc)) {
            version = v;
            break;
        }
    }
    if (version === 0) throw new Error(`teks terlalu panjang untuk QR (${bytes.length} byte, maks ${qrCapacity(MAX_VERSION, ecc)})`);
    // Naikkan level koreksi bila masih muat di versi yang sama (gratis).
    if (opts.boostEcc !== false)
        for (const e of ECC_ORDER.slice(ECC_ORDER.indexOf(ecc) + 1)) if (bytes.length <= qrCapacity(version, e)) ecc = e;

    // Bit stream: mode byte, panjang, data, terminator, pad.
    const bits: number[] = [];
    const append = (val: number, len: number) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    append(0b0100, 4);
    append(bytes.length, countBits(version));
    for (const b of bytes) append(b, 8);
    const capacityBits = numDataCodewords(version, ecc) * 8;
    append(0, Math.min(4, capacityBits - bits.length));
    append(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) append(pad, 8);
    const data: number[] = [];
    for (let i = 0; i < bits.length; i += 8) {
        let v = 0;
        for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
        data.push(v);
    }

    const codewords = addEccAndInterleave(data, version, ecc);
    const m = new Matrix(version);
    m.drawFunctionPatterns(ecc);
    m.drawCodewords(codewords);

    let mask = opts.mask ?? -1;
    if (mask < 0) {
        let best = Infinity;
        for (let i = 0; i < 8; i++) {
            m.applyMask(i);
            m.drawFormatBits(ecc, i);
            const p = m.penalty();
            if (p < best) {
                best = p;
                mask = i;
            }
            m.applyMask(i); // XOR: kembalikan
        }
    }
    if (!Number.isInteger(mask) || mask < 0 || mask > 7) throw new Error("mask QR harus 0-7");
    m.applyMask(mask);
    m.drawFormatBits(ecc, mask);
    return { version, size: m.size, ecc, mask, modules: m.modules };
}

function addEccAndInterleave(data: number[], ver: number, ecc: QrEcc): number[] {
    const numBlocks = NUM_BLOCKS[ecc][ver - 1];
    const blockEccLen = ECC_PER_BLOCK[ecc][ver - 1];
    const rawCodewords = Math.floor(numRawDataModules(ver) / 8);
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);

    const blocks: number[][] = [];
    const divisor = rsDivisor(blockEccLen);
    for (let i = 0, k = 0; i < numBlocks; i++) {
        const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
        k += dat.length;
        const eccBytes = rsRemainder(dat, divisor);
        if (i < numShortBlocks) dat.push(0);
        blocks.push(dat.concat(eccBytes));
    }
    const result: number[] = [];
    for (let i = 0; i < blocks[0].length; i++) {
        blocks.forEach((block, j) => {
            if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i]);
        });
    }
    return result;
}

class Matrix {
    readonly size: number;
    readonly modules: boolean[][];
    private readonly isFunction: boolean[][];

    constructor(readonly version: number) {
        this.size = version * 4 + 17;
        this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
        this.isFunction = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    }

    private set(x: number, y: number, dark: boolean): void {
        this.modules[y][x] = dark;
        this.isFunction[y][x] = true;
    }

    drawFunctionPatterns(ecc: QrEcc): void {
        const { size } = this;
        for (let i = 0; i < size; i++) {
            this.set(6, i, i % 2 === 0);
            this.set(i, 6, i % 2 === 0);
        }
        this.drawFinder(3, 3);
        this.drawFinder(size - 4, 3);
        this.drawFinder(3, size - 4);
        const pos = this.alignmentPositions();
        const n = pos.length;
        for (let i = 0; i < n; i++)
            for (let j = 0; j < n; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
                for (let dy = -2; dy <= 2; dy++)
                    for (let dx = -2; dx <= 2; dx++) this.set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
        this.drawFormatBits(ecc, 0); // cadangan area; ditimpa setelah mask dipilih
        this.drawVersion();
    }

    private drawFinder(x: number, y: number): void {
        for (let dy = -4; dy <= 4; dy++)
            for (let dx = -4; dx <= 4; dx++) {
                const xx = x + dx,
                    yy = y + dy;
                if (xx < 0 || xx >= this.size || yy < 0 || yy >= this.size) continue;
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                this.set(xx, yy, dist !== 2 && dist !== 4);
            }
    }

    private alignmentPositions(): number[] {
        if (this.version === 1) return [];
        const numAlign = Math.floor(this.version / 7) + 2;
        const step = Math.ceil((this.version * 4 + 4) / (numAlign * 2 - 2)) * 2;
        const result = [6];
        for (let pos = this.size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
        return result;
    }

    drawFormatBits(ecc: QrEcc, mask: number): void {
        const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
        let rem = data;
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        const bits = ((data << 10) | rem) ^ 0x5412;
        const bit = (i: number) => ((bits >>> i) & 1) !== 0;
        const { size } = this;
        for (let i = 0; i <= 5; i++) this.set(8, i, bit(i));
        this.set(8, 7, bit(6));
        this.set(8, 8, bit(7));
        this.set(7, 8, bit(8));
        for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(i));
        for (let i = 0; i < 8; i++) this.set(size - 1 - i, 8, bit(i));
        for (let i = 8; i < 15; i++) this.set(8, size - 15 + i, bit(i));
        this.set(8, size - 8, true);
    }

    private drawVersion(): void {
        if (this.version < 7) return;
        let rem = this.version;
        for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
        const bits = (this.version << 12) | rem;
        for (let i = 0; i < 18; i++) {
            const dark = ((bits >>> i) & 1) !== 0;
            const a = this.size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            this.set(a, b, dark);
            this.set(b, a, dark);
        }
    }

    drawCodewords(data: number[]): void {
        const { size } = this;
        let i = 0;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let vert = 0; vert < size; vert++) {
                for (let j = 0; j < 2; j++) {
                    const x = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? size - 1 - vert : vert;
                    if (!this.isFunction[y][x] && i < data.length * 8) {
                        this.modules[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
                        i++;
                    }
                }
            }
        }
    }

    applyMask(mask: number): void {
        for (let y = 0; y < this.size; y++)
            for (let x = 0; x < this.size; x++) {
                if (this.isFunction[y][x]) continue;
                let invert: boolean;
                switch (mask) {
                    case 0: invert = (x + y) % 2 === 0; break;
                    case 1: invert = y % 2 === 0; break;
                    case 2: invert = x % 3 === 0; break;
                    case 3: invert = (x + y) % 3 === 0; break;
                    case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
                    case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
                    case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
                    case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
                    default: throw new Error("mask QR harus 0-7");
                }
                if (invert) this.modules[y][x] = !this.modules[y][x];
            }
    }

    /** Penalti ISO 18004 §7.8.3 (N1=3, N2=3, N3=40, N4=10). */
    penalty(): number {
        const { size, modules: m } = this;
        let result = 0;
        const line = (get: (i: number) => boolean) => {
            let run = 1;
            for (let i = 1; i <= size; i++) {
                if (i < size && get(i) === get(i - 1)) run++;
                else {
                    if (run >= 5) result += 3 + (run - 5);
                    run = 1;
                }
            }
            // Pola mirip finder 1:1:3:1:1 dengan 4 modul terang di salah satu sisi.
            const pat = [true, false, true, true, true, false, true];
            for (let i = 0; i + 7 <= size; i++) {
                if (!pat.every((p, k) => get(i + k) === p)) continue;
                const lightBefore = [1, 2, 3, 4].every((k) => i - k < 0 || !get(i - k));
                const lightAfter = [0, 1, 2, 3].every((k) => i + 7 + k >= size || !get(i + 7 + k));
                if (lightBefore || lightAfter) result += 40;
            }
        };
        for (let y = 0; y < size; y++) line((x) => m[y][x]);
        for (let x = 0; x < size; x++) line((y) => m[y][x]);
        for (let y = 0; y + 1 < size; y++)
            for (let x = 0; x + 1 < size; x++) {
                const c = m[y][x];
                if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) result += 3;
            }
        let dark = 0;
        for (const row of m) for (const c of row) if (c) dark++;
        const total = size * size;
        const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        result += Math.max(0, k) * 10;
        return result;
    }
}

// --- Render ----------------------------------------------------------------

export interface QrTerminalOptions {
    /** Zona sepi dalam modul; default 2 (cukup untuk pemindai ponsel). */
    margin?: number;
    /** Tanpa warna ANSI (asumsi terminal latar gelap, teks terang). */
    plain?: boolean;
}

/**
 * QR untuk terminal: satu baris teks = dua baris modul (▀ ▄ █). Warna latar
 * putih dan teks hitam dipasang eksplisit supaya kontras benar di terminal
 * gelap maupun terang.
 */
export function qrToTerminal(qr: QrCode, opts: QrTerminalOptions = {}): string {
    const margin = opts.margin ?? 2;
    const span = qr.size + margin * 2;
    const dark = (x: number, y: number) => {
        const mx = x - margin,
            my = y - margin;
        return mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.modules[my][mx];
    };
    // plain: karakter = modul TERANG (terminal gelap menampilkan teks terang).
    const pick = (top: boolean, bottom: boolean) => {
        if (opts.plain) [top, bottom] = [!top, !bottom];
        return top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    };
    const lines: string[] = [];
    for (let y = 0; y < span; y += 2) {
        let row = "";
        for (let x = 0; x < span; x++) row += pick(dark(x, y), y + 1 < span && dark(x, y + 1));
        lines.push(opts.plain ? row : `\x1b[30;107m${row}\x1b[0m`);
    }
    return lines.join("\n") + "\n";
}

export interface QrSvgOptions {
    /** Piksel per modul; default 6. */
    scale?: number;
    /** Zona sepi dalam modul; default 4. */
    margin?: number;
}

export function qrToSvg(qr: QrCode, opts: QrSvgOptions = {}): string {
    const scale = opts.scale ?? 6;
    const margin = opts.margin ?? 4;
    const dim = qr.size + margin * 2;
    let d = "";
    for (let y = 0; y < qr.size; y++)
        for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) d += `M${x + margin},${y + margin}h1v1h-1z`;
    const px = dim * scale;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
        `<rect width="${dim}" height="${dim}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
    );
}
