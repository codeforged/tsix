import * as fs from "fs";
import * as path from "path";
import type { SysConfig } from "../../src/common/Config";
import { formatSysConfigIni } from "../../src/common/SysConfigIni";

/**
 * Ada rahasia di sysconfig.conf → berkas wajib hanya bisa dibaca pemilik (0600).
 * (Kode jaringan MQTNL2 TIDAK di sini, melainkan di VFS /etc/mqtnl2.)
 */
export function configHasSecrets(cfg: SysConfig): boolean {
    return (
        (cfg.network.interfaces ?? []).some((i) => !!i.password) ||
        (cfg.network.tunnels ?? []).some((t) => !!t.psk)
    );
}

export const SYSCONFIG_HEADER =
    "src/sysconfig.conf — konfigurasi node TSIX (key-value, gaya /etc/fstab.conf).\n" +
    "Aturan nilai: \"teks\" = string, a, b = array, true/false = boolean, 0o755 = oktal.\n" +
    "Pemilih backend root: kernel.rootType = bkfs | host (lihat wiki/Virtual-File-System.md).";

/**
 * Tulis sysconfig.conf secara atomik (berkas sementara lalu rename). Bila ada
 * rahasia (password broker, PSK tunnel) berkas dibuat
 * dengan mode 0600 sejak awal, jadi tidak pernah ada jeda saat ia terbaca
 * pengguna lain (SEC-21b/SEC-21c). Di Windows mode Unix tidak berpengaruh.
 */
export function writeSysConfig(file: string, cfg: SysConfig): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const secret = configHasSecrets(cfg);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, formatSysConfigIni(cfg, SYSCONFIG_HEADER), { encoding: "utf8", mode: secret ? 0o600 : 0o644 });
    if (secret) {
        try {
            fs.chmodSync(tmp, 0o600);
        } catch (_) {
            /* FS host tanpa mode Unix */
        }
    }
    fs.renameSync(tmp, file);
}
