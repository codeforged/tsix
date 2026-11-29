import type { SysConfig } from "./Config";
import type { CodeFs } from "./mqtnl2/NetworkCodeFile";
import { formatSysConfigIni, misplacedSections, parseSysConfigIni } from "./SysConfigIni";

/**
 * `/etc/sysconfig.conf` di VFS (SEC-35): bagian SISTEM konfigurasi node —
 * `[shell]`, `[network]`, `[iface.*]` (termasuk password broker), `[tunnel.*]`
 * (termasuk PSK), `[device.*]`. Root:root 0600; hanya root TSIX (dan program
 * SetUID root) yang bisa membacanya, juga di host Windows.
 *
 * Bagian BOOT (`[kernel]`, `[logger]`, `[scheduler]`) tetap di host,
 * `src/bootloader.conf`, karena dibutuhkan sebelum root `/` terpasang.
 */
export const SYSTEM_CONFIG_PATH = "/etc/sysconfig.conf";

export const SYSTEM_CONFIG_HEADER =
    "/etc/sysconfig.conf — konfigurasi sistem node TSIX (SEC-35): shell, jaringan, tunnel, device.\n" +
    "Berisi rahasia (password broker, PSK tunnel): root:root 0600.\n" +
    "Bagian boot ([kernel] [logger] [scheduler]) ada di src/bootloader.conf di host.";

export type SystemConfigLoad =
    | { status: "none"; warnings: string[] }
    | { status: "ok"; config: SysConfig; warnings: string[] }
    | { status: "error"; reason: string; warnings: string[] };

async function statOf(fs: CodeFs, p: string) {
    try {
        return (await fs.stat(p)) || null;
    } catch (_) {
        return null;
    }
}

/**
 * loadSystemConfig(): baca dan periksa izin.
 *   - bukan milik root → error (bisa ditanam user biasa untuk membelokkan
 *     jaringan node), kecuali `trustOwnership` (root mode `host`: pemilik
 *     berasal dari host, bukan dari TSIX).
 *   - terbaca group/other → diperbaiki ke 0600 + peringatan (rahasia mungkin bocor).
 */
export async function loadSystemConfig(
    fs: CodeFs,
    opts: { trustOwnership?: boolean } = {},
): Promise<SystemConfigLoad> {
    const warnings: string[] = [];
    const st = await statOf(fs, SYSTEM_CONFIG_PATH);
    if (!st) return { status: "none", warnings };
    if (st.uid !== 0) {
        if (!opts.trustOwnership) {
            return { status: "error", reason: `${SYSTEM_CONFIG_PATH} must be owned by root`, warnings };
        }
        warnings.push(`${SYSTEM_CONFIG_PATH} owner is uid ${st.uid}, not root (host root mode: accepted)`);
    }
    if ((st.mode & 0o077) !== 0) {
        await fs.chmod(SYSTEM_CONFIG_PATH, 0o600);
        warnings.push(
            `${SYSTEM_CONFIG_PATH} was readable by other users (mode 0${(st.mode & 0o777).toString(8)}); ` +
                `reset to 0600 — rotate the broker password / tunnel PSK if other users had access`,
        );
    }
    const text = String((await fs.read(SYSTEM_CONFIG_PATH)) ?? "");
    for (const name of misplacedSections(text, "system")) {
        warnings.push(`[${name}] in ${SYSTEM_CONFIG_PATH} is ignored; it belongs in src/bootloader.conf on the host`);
    }
    const { config, warnings: parseWarnings } = parseSysConfigIni(text);
    for (const w of parseWarnings) warnings.push(`${SYSTEM_CONFIG_PATH}: ${w}`);
    return { status: "ok", config, warnings };
}

/** Tulis bagian sistem `cfg` ke VFS. Berkas dikunci root 0600 SEBELUM rahasia ditulis. */
export async function saveSystemConfig(fs: CodeFs, cfg: SysConfig): Promise<void> {
    const text = formatSysConfigIni(cfg, SYSTEM_CONFIG_HEADER, "system");
    if (!(await statOf(fs, SYSTEM_CONFIG_PATH))) await fs.write(SYSTEM_CONFIG_PATH, "");
    await fs.chown(SYSTEM_CONFIG_PATH, 0, 0);
    await fs.chmod(SYSTEM_CONFIG_PATH, 0o600);
    await fs.write(SYSTEM_CONFIG_PATH, text);
    await fs.chmod(SYSTEM_CONFIG_PATH, 0o600);
    const st = await statOf(fs, SYSTEM_CONFIG_PATH);
    if (!st || st.uid !== 0 || (st.mode & 0o077) !== 0) {
        throw new Error(`${SYSTEM_CONFIG_PATH}: could not secure the file (root, mode 0600)`);
    }
}
