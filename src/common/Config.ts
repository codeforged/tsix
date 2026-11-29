import * as fs from "fs";
import * as path from "path";
import {
    createDefaultSysConfig,
    formatSysConfigIni,
    mergeSysConfig,
    misplacedSections,
    parseSysConfigIni,
    stripSecretLines,
} from "./SysConfigIni";
import type { CodeFs } from "./mqtnl2/NetworkCodeFile";
import { SYSTEM_CONFIG_PATH, loadSystemConfig, saveSystemConfig } from "./SystemConfigFile";

export interface SysConfig {
    kernel: {
        version: string;
        database: string;
        rootHostPath: string;
        /** Backend filesystem untuk root `/`.
         *
         *  - `"bkfs"` (default) — root hidup di dalam SQLite `database`
         *    (`system.db`). Perubahan di dalam TSIX tidak terlihat di host
         *    sampai `npm run vfs:pull`.
         *  - `"host"` — root adalah FOLDER HOST: `rootHostPath` (di-resolve
         *    relatif ke `src/kernel`, sama seperti syscall `GET_SYSPATH`)
         *    di-mount lewat `HostVFS`. Berguna untuk ngoprek: edit file di
         *    VS Code → langsung terbaca kernel, tanpa bootstrap/pull.
         *
         *  Bisa juga dioverride tanpa menyentuh berkas ini:
         *  `TSIX_ROOTFS=host TSIX_ROOTFS_PATH=src/rootfs npm start`.
         *  Lihat `src/kernel/RootFilesystem.ts`.
         *
         *  POSISI DESAIN: BKFS tetap root yang DIMAKSUD oleh TSIX — model
         *  transaksi (`batch()`), WAL + checkpoint saat shutdown, isolasi ruang
         *  nama berkas, dan backup = 1 berkas image. `"host"` ada untuk
         *  menunjukkan kernel fleksibel (root bisa diganti backend apa pun —
         *  termasuk NetFS) dan untuk kerja harian yang butuh iterasi kilat;
         *  jangan dipakai untuk data yang harus aman/di-backup. */
        rootType?: "bkfs" | "host";
        bootLogPath: string;
        verbose: boolean;
        distroName: string;
        engineName: string;
    };
    logger: {
        defaultLevel: string;
        logFile: string;
        enableConsole?: boolean;
    };
    scheduler: {
        workerEntryPath: string;
        defaultPath: string;
        defaultCwd: string;
        bootEntry: string;
        defaultShell: string;
        /** Batas V8 old-generation per worker (MB). Pagar agar satu app nakal
         *  tidak membengkakkan RSS proses host. Heap idle TSIX hanya ~8-10 MB,
         *  jadi default 192 MB (~20x idle) sangat longgar untuk app GUI berat
         *  sekalipun. Ini BATAS ATAS saja — tidak mengubah pemakaian normal.
         *  Set 0 untuk menonaktifkan pagar (pakai default Node). */
        workerMaxOldGenMb?: number;
        /** Batas V8 young-generation per worker (MB) — ruang objek berumur
         *  pendek (tempat GC muda bekerja). Juga batas atas saja. */
        workerMaxYoungGenMb?: number;
    };
    shell: {
        defaultUser: string;
        defaultHostname: string;
        promptFormat: string;
        defaultRows: number;
        defaultColumns: number;
        historyPath: string;
        /** Jumlah total Virtual Console (TTY) yang dialokasikan kernel. */
        ttyCount: number;
        /** Jumlah proses login yang di-spawn init di TTY2..(1+loginCount). */
        loginCount: number;
    };
    network: {
        interfaces: {
            broker: string;
            deviceName: string;
            address: string;
            defaultPort: number;
            /** Kredensial broker (opsional). Untuk TLS pakai skema `mqtts://` / `wss://`. */
            username?: string;
            password?: string;
            /** Path HOST ke sertifikat CA broker (PEM), untuk broker TLS ber-CA sendiri. */
            caFile?: string;
        }[];
        defaultDevice: string;
        /**
         * Interface tunnel (`[tunnel.<nama>]`) — device yang membungkus paket
         * ke node relay di broker lain (lihat `SimpleMQTNLDriverTunnel`).
         * Opsional: konfigurasi lama tanpa section ini berperilaku persis
         * seperti sebelumnya.
         */
        tunnels?: {
            deviceName: string;
            broker: string;
            address: string;
            defaultPort: number;
            /** Alamat relay: "node" atau "node:port". */
            peer: string;
            /** Port tunnel (default 9360). */
            port?: number;
            /** Port kontrol handshake (default: port + 1). */
            controlPort?: number;
            /** PSK ChaCha20-Poly1305 (hex 64 karakter). Kosong = handshake RSA. */
            psk?: string;
            /** Handshake RSA otomatis (default: true bila `psk` kosong). */
            handshake?: boolean;
            /** Fingerprint relay yang dipercaya (16 karakter). */
            trustedFingerprint?: string;
            /** Handshake ulang tiap N detik (0 = hanya saat start). */
            rekey?: number;
            /** Nama agent enkripsi (default "chacha20"). */
            agent?: string;
            /** Alamat yang tidak lewat tunnel. */
            exclude?: string[];
            /** Batas hop amplop (default 3). */
            maxHops?: number;
        }[];
    };
    devices?: {
        [deviceName: string]: {
            mode?: number;
            uid?: number;
            gid?: number;
        }
    };
}

export class Config {
    private static instance: SysConfig;

    /**
     * Konfigurasi node dipecah dua (SEC-35):
     *   - `src/bootloader.conf` (host): `[kernel]` `[logger]` `[scheduler]` —
     *     dibutuhkan SEBELUM root `/` terpasang (database mana, rootType, log).
     *   - `/etc/sysconfig.conf` (VFS, root 0600): shell, jaringan, tunnel, device,
     *     termasuk password broker & PSK tunnel. Dibaca `loadSystem()`.
     */
    public static readonly FILE = "bootloader.conf";
    /** Berkas lama (semua bagian di host). Dimigrasi oleh `loadSystem()`. */
    public static readonly LEGACY_FILE = "sysconfig.conf";

    private static baseDir: string | undefined;
    /** Isi `sysconfig.conf` lama bila masih ada — sumber migrasi ke VFS. */
    private static legacy: { config: SysConfig; file: string; text: string } | null = null;
    /** Peringatan tahap 1 yang dilaporkan lewat boot log di tahap 2. */
    private static bootWarnings: string[] = [];

    private static dir(): string {
        return this.baseDir ?? path.resolve(__dirname, "..");
    }

    /** Untuk test: arahkan ke folder lain dan kosongkan singleton. */
    public static configure(opts: { baseDir: string | undefined }): void {
        this.baseDir = opts.baseDir;
        (this as any).instance = undefined;
        this.legacy = null;
        this.bootWarnings = [];
    }

    /**
     * load(): TAHAP 1 — baca `src/bootloader.conf` (host). TANPA efek samping:
     * bila hanya ada `sysconfig.conf` lama, isinya dipakai utuh di memori dan
     * migrasinya ditunda ke `loadSystem()` (yang hanya dipanggil boot kernel),
     * supaya skrip & test tidak pernah mengubah konfigurasi admin.
     *
     * Bagian sistem di objek hasil load() = isi berkas lama, atau default,
     * sampai `loadSystem()` membaca VFS.
     */
    public static load(): SysConfig {
        if (this.instance) return this.instance;

        const dir = this.dir();
        const bootPath = path.join(dir, this.FILE);
        const legacyPath = path.join(dir, this.LEGACY_FILE);
        const jsonPath = path.join(dir, "sysconfig.json");

        this.legacy = null;
        this.bootWarnings = [];
        if (fs.existsSync(legacyPath)) {
            const text = fs.readFileSync(legacyPath, "utf8");
            this.legacy = { config: this.parseOrThrow(text, legacyPath), file: legacyPath, text };
        } else if (!fs.existsSync(bootPath) && fs.existsSync(jsonPath)) {
            // Format JSON sangat lama: diperlakukan sebagai berkas lama juga.
            const legacy = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as SysConfig;
            const text = formatSysConfigIni(legacy);
            this.legacy = { config: this.parseOrThrow(text, jsonPath), file: jsonPath, text };
        }

        if (fs.existsSync(bootPath)) {
            const text = fs.readFileSync(bootPath, "utf8");
            for (const name of misplacedSections(text, "boot")) {
                this.bootWarnings.push(`[${name}] in ${this.FILE} is ignored; it belongs in ${SYSTEM_CONFIG_PATH}`);
            }
            const boot = this.parseOrThrow(text, bootPath);
            const system = this.legacy?.config ?? createDefaultSysConfig();
            this.instance = mergeSysConfig(boot, system);
            return this.instance;
        }

        if (this.legacy) {
            this.instance = this.legacy.config;
            return this.instance;
        }

        throw new Error(
            `Config file not found: ${bootPath}\n` +
                `  • buat image baru dengan \`npm run tsix:install\` (menulis ${this.FILE} + ${SYSTEM_CONFIG_PATH}), atau\n` +
                `  • salin ${this.FILE} dari node lain — formatnya key-value, lihat src/common/SysConfigIni.ts.`,
        );
    }

    /**
     * loadSystem(): TAHAP 2 — setelah root `/` terpasang, SEBELUM interface dibuat.
     * Baca `/etc/sysconfig.conf` (izin diperiksa, lihat SystemConfigFile.ts) dan
     * isi bagian sistem objek konfigurasi YANG SAMA (referensi lama tetap valid).
     *
     * Migrasi berkas lama: bagian sistem disalin ke VFS (root 0600), bagian boot
     * ke `bootloader.conf`, lalu `sysconfig.conf` diganti `sysconfig.conf.migrated`
     * TANPA baris rahasia. Bila VFS sudah ada, VFS yang dipakai. Bila berkas VFS
     * ditolak (bukan milik root), berkas lama TIDAK disentuh.
     *
     * Mengembalikan pesan untuk boot log.
     */
    public static async loadSystem(vfs: CodeFs, opts: { trustOwnership?: boolean } = {}): Promise<string[]> {
        const cfg = this.get();
        const msgs: string[] = [...this.bootWarnings];
        this.bootWarnings = [];
        const legacy = this.legacy;

        let r = await loadSystemConfig(vfs, opts);
        msgs.push(...r.warnings);
        let retire = false;

        if (r.status === "none" && legacy) {
            await saveSystemConfig(vfs, legacy.config);
            r = await loadSystemConfig(vfs, opts); // self-check: baca ulang dari VFS
            if (r.status !== "ok") throw new Error(`migration to ${SYSTEM_CONFIG_PATH} failed`);
            msgs.push(`migrated shell/network/tunnel/device settings from src/${path.basename(legacy.file)} to ${SYSTEM_CONFIG_PATH} (root 0600)`);
            retire = true;
        } else if (r.status === "ok" && legacy) {
            msgs.push(`${SYSTEM_CONFIG_PATH} already exists; the leftover src/${path.basename(legacy.file)} is retired`);
            retire = true;
        } else if (r.status === "error") {
            msgs.push(`${r.reason}; ${legacy ? `keeping settings from src/${path.basename(legacy.file)}` : "using defaults"}`);
        } else if (r.status === "none") {
            msgs.push(`${SYSTEM_CONFIG_PATH} not found; using defaults (run \`npm run tsix:install\`)`);
        }

        if (r.status === "ok") {
            // Isi di tempat: kernel sudah memegang referensi `cfg` sejak awal boot.
            cfg.shell = r.config.shell;
            cfg.network = r.config.network;
            cfg.devices = r.config.devices;
        }

        if (retire && legacy) msgs.push(...this.retireLegacy(legacy, cfg));
        return msgs;
    }

    /** Tulis bootloader.conf (bila belum ada) lalu pensiunkan berkas lama tanpa rahasia. */
    private static retireLegacy(legacy: { config: SysConfig; file: string; text: string }, cfg: SysConfig): string[] {
        const msgs: string[] = [];
        const dir = this.dir();
        const bootPath = path.join(dir, this.FILE);
        if (!fs.existsSync(bootPath)) {
            fs.writeFileSync(bootPath, formatSysConfigIni(cfg, this.bootHeader(), "boot"), "utf8");
            msgs.push(`wrote src/${this.FILE} (boot settings only, no secrets)`);
        }
        const retired = `${legacy.file}.migrated`;
        const note =
            `# Dipensiunkan ${new Date().toISOString()} (SEC-35): isi berkas ini sekarang ada di\n` +
            `# src/${this.FILE} (boot) dan ${SYSTEM_CONFIG_PATH} di VFS (sisanya). Baris rahasia\n` +
            `# (password, psk, networkCode) sudah dibuang. Berkas ini tidak dibaca lagi.\n\n`;
        fs.writeFileSync(retired, note + stripSecretLines(legacy.text), "utf8");
        fs.unlinkSync(legacy.file);
        this.legacy = null;
        msgs.push(`src/${path.basename(legacy.file)} → src/${path.basename(retired)} (secrets removed)`);
        return msgs;
    }

    public static bootHeader(): string {
        return (
            `src/${this.FILE} — konfigurasi BOOT node TSIX (dibaca sebelum root / terpasang).\n` +
            `Hanya [kernel] [logger] [scheduler]; tanpa rahasia. Shell, jaringan, tunnel, device:\n` +
            `${SYSTEM_CONFIG_PATH} di dalam TSIX (root 0600).\n` +
            `Aturan nilai: "teks" = string, a, b = array, true/false = boolean, 0o755 = oktal.\n` +
            `Pemilih backend root: kernel.rootType = bkfs | host (lihat wiki/Virtual-File-System.md).`
        );
    }

    /** Peringatan parser dilaporkan ke console — berkas ini dibaca saat boot. */
    private static parseOrThrow(content: string, confPath: string): SysConfig {
        const { config, warnings } = parseSysConfigIni(content);
        for (const message of warnings) {
            console.warn(`[Config] ${path.basename(confPath)}: ${message}`);
        }
        return config;
    }

    public static get(): SysConfig {
        if (!this.instance) {
            return this.load();
        }
        return this.instance;
    }

    /**
     * tryGet(): Sama seperti `get()`, tapi `null` alih-alih melempar saat berkas
     * konfigurasi belum ada. Dipakai skrip/diagnostik yang memang bisa jalan tanpa
     * konfigurasi (mis. `npm run rootfs:modes` sebelum instalasi pertama).
     */
    public static tryGet(): SysConfig | null {
        try {
            return this.get();
        } catch {
            return null;
        }
    }
}
