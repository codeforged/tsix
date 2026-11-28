/**
 * Mqtnl2CounterStore — instanceId + counter pengirim yang tidak pernah mundur
 * (wiki/mqtnl2-spec.md §5.1).
 *
 * Nonce lapisan jaringan = instanceId || counter. Kalau counter berulang untuk
 * instanceId yang sama, kerahasiaan dan integritas ChaCha20-Poly1305 runtuh.
 * Maka counter dicadangkan PER BLOK di file host sebelum dipakai:
 *
 *   boot  : baca { instanceId, nextBlock }; tulis nextBlock+1; pakai blok nextBlock
 *   jalan : blok habis → tulis blok berikutnya DULU, baru pakai
 *
 * File ditulis sekali per `blockSize` frame (atomik: tulis tmp lalu rename).
 * File hilang/rusak → instanceId BARU, sehingga counter yang mulai dari 0 lagi
 * tetap menghasilkan nonce unik.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

interface StateFile {
    instanceId: number;
    nextBlock: string; // bigint desimal
}

export class Mqtnl2CounterStore {
    readonly instanceId: number;
    private counter: bigint;
    private blockEnd: bigint;
    private nextBlock: bigint;
    /** Jumlah penulisan file (untuk test / statistik). */
    writes = 0;

    constructor(
        private readonly file: string,
        private readonly blockSize: number = 1024,
    ) {
        const state = this.read();
        if (state) {
            this.instanceId = state.instanceId;
            this.nextBlock = BigInt(state.nextBlock);
        } else {
            this.instanceId = crypto.randomBytes(4).readUInt32LE(0);
            this.nextBlock = 0n;
        }
        this.counter = 0n;
        this.blockEnd = 0n;
        this.reserveBlock();
    }

    /** Counter berikutnya; selalu lebih besar dari semua counter yang pernah dikeluarkan. */
    next(): bigint {
        if (this.counter >= this.blockEnd) this.reserveBlock();
        return this.counter++;
    }

    private reserveBlock(): void {
        const block = this.nextBlock;
        this.nextBlock = block + 1n;
        this.write({ instanceId: this.instanceId, nextBlock: this.nextBlock.toString() });
        this.counter = block * BigInt(this.blockSize);
        this.blockEnd = this.counter + BigInt(this.blockSize);
    }

    private read(): StateFile | null {
        try {
            const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
            const id = Number(data?.instanceId);
            if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return null;
            if (typeof data.nextBlock !== "string" || !/^\d+$/.test(data.nextBlock)) return null;
            return { instanceId: id, nextBlock: data.nextBlock };
        } catch {
            return null;
        }
    }

    private write(state: StateFile): void {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        try {
            fs.chmodSync(this.file, 0o600);
        } catch {
            /* Windows: chmod terbatas */
        }
        this.writes++;
    }
}
