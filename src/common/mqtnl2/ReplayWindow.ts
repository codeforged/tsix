/**
 * ReplayWindow — jendela anti-replay per pengirim (wiki/mqtnl2-spec.md §6 langkah 4, §8).
 *
 * Satu jendela per kunci (mis. `src|instanceId`): counter tertinggi yang sudah
 * diterima + bitmap 64 counter di bawahnya. Counter yang sudah terlihat, atau
 * lebih tua dari 64 di bawah tertinggi, ditolak.
 *
 * `check()` hanya MEMERIKSA; `accept()` dipanggil SETELAH frame lolos verifikasi
 * AEAD, supaya frame palsu tidak bisa menggeser jendela.
 */

const WINDOW = 64n;

interface Win {
    top: bigint;
    bitmap: bigint; // bit i = counter (top - i) sudah terlihat; bit 0 = top
    seen: boolean;
}

export class ReplayWindow {
    private windows = new Map<string, Win>();

    constructor(private readonly maxKeys: number = 4096) {}

    /** true = counter belum pernah terlihat dan masih di dalam jendela. */
    check(key: string, counter: bigint): boolean {
        const w = this.windows.get(key);
        if (!w || !w.seen) return true;
        if (counter > w.top) return true;
        const diff = w.top - counter;
        if (diff >= WINDOW) return false;
        return ((w.bitmap >> diff) & 1n) === 0n;
    }

    /** Catat counter sebagai sudah diterima. Panggil hanya setelah check() + verifikasi. */
    accept(key: string, counter: bigint): void {
        let w = this.windows.get(key);
        if (!w) {
            if (this.windows.size >= this.maxKeys) {
                const oldest = this.windows.keys().next().value as string;
                this.windows.delete(oldest);
            }
            w = { top: counter, bitmap: 1n, seen: true };
            this.windows.set(key, w);
            return;
        }
        // LRU: pindah ke belakang.
        this.windows.delete(key);
        this.windows.set(key, w);
        if (counter > w.top) {
            const shift = counter - w.top;
            w.bitmap = shift >= WINDOW ? 1n : ((w.bitmap << shift) | 1n) & ((1n << WINDOW) - 1n);
            w.top = counter;
        } else {
            w.bitmap |= 1n << (w.top - counter);
        }
    }

    get size(): number {
        return this.windows.size;
    }
}
