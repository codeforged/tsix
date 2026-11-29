import * as fs from "fs";
import * as path from "path";
import type { SysConfig } from "../../src/common/Config";
import { Config } from "../../src/common/Config";
import { BKFS } from "../../src/vfs/BKFS";
import { formatSysConfigIni, mergeSysConfig, parseSysConfigIni, stripSecretLines } from "../../src/common/SysConfigIni";
import { SYSTEM_CONFIG_PATH } from "../../src/common/SystemConfigFile";
import { INSTALL_DEFAULTS_FILE, applyInstallDefaults, parseInstallDefaults } from "./install-defaults";

/**
 * Konfigurasi node untuk installer (SEC-35):
 *   - `src/bootloader.conf` (host): bagian boot saja, tanpa rahasia.
 *   - `/etc/sysconfig.conf` (VFS di system.db, root 0600): sisanya — ditulis
 *     installer lewat `saveSystemConfig()` setelah database siap.
 *   - `src/sysconfig.conf` lama dipensiunkan tanpa baris rahasia.
 */

/** Tulis bootloader.conf secara atomik. Tidak berisi rahasia (mode biasa). */
export function writeBootloader(file: string, cfg: SysConfig): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, formatSysConfigIni(cfg, Config.bootHeader(), "boot"), "utf8");
    fs.renameSync(tmp, file);
}

/**
 * readInstallerConfig(): nilai awal untuk prompt installer.
 * Urutan sumber: default → `sysconfig.conf`/`.json` lama → `bootloader.conf`
 * (bagian boot) → `/etc/sysconfig.conf` di database yang ada (bagian sistem).
 */
export function readInstallerConfig(srcDir: string, defaults: SysConfig): { config: SysConfig; notes: string[] } {
    const notes: string[] = [];
    let cfg = defaults;
    const parse = (text: string, label: string): SysConfig => {
        const { config, warnings } = parseSysConfigIni(text);
        for (const w of warnings) notes.push(`${label}: ${w}`);
        return config;
    };

    const legacyConf = path.join(srcDir, "sysconfig.conf");
    const legacyJson = path.join(srcDir, "sysconfig.json");
    if (fs.existsSync(legacyConf)) {
        cfg = parse(fs.readFileSync(legacyConf, "utf8"), "src/sysconfig.conf");
        notes.push("src/sysconfig.conf (old format) found — its values are used as defaults and it will be retired");
    } else if (fs.existsSync(legacyJson) && !fs.existsSync(path.join(srcDir, Config.FILE))) {
        // Sama dengan kernel: sysconfig.json hanya dipakai bila belum ada bootloader.conf.
        try {
            cfg = parse(formatSysConfigIni(JSON.parse(fs.readFileSync(legacyJson, "utf8"))), "src/sysconfig.json");
        } catch (e: any) {
            notes.push(`src/sysconfig.json is invalid (${e.message}) — using defaults`);
        }
    }

    const bootFile = path.join(srcDir, Config.FILE);
    if (fs.existsSync(bootFile)) {
        cfg = mergeSysConfig(parse(fs.readFileSync(bootFile, "utf8"), `src/${Config.FILE}`), cfg);
    }

    // Default broker dari recipe distro (installDefaults) — hanya menggantikan default pabrik.
    const defaultsFile = path.join(srcDir, INSTALL_DEFAULTS_FILE);
    if (fs.existsSync(defaultsFile)) {
        try {
            applyInstallDefaults(cfg, parseInstallDefaults(fs.readFileSync(defaultsFile, "utf8")));
        } catch (e: any) {
            notes.push(`src/${INSTALL_DEFAULTS_FILE} ignored (${e.message})`);
        }
    }

    const dbPath = path.resolve(srcDir, "..", cfg.kernel.database || "system.db");
    if (fs.existsSync(dbPath)) {
        let db: BKFS | null = null;
        try {
            db = new BKFS(dbPath);
            const text = db.read(SYSTEM_CONFIG_PATH);
            if (text) cfg = mergeSysConfig(cfg, parse(text, SYSTEM_CONFIG_PATH));
        } catch (e: any) {
            notes.push(`cannot read ${SYSTEM_CONFIG_PATH} from ${path.basename(dbPath)} (${e.message})`);
        } finally {
            db?.close();
        }
    }
    return { config: cfg, notes };
}

/** Pensiunkan `sysconfig.conf` lama: tulis `.migrated` tanpa rahasia, hapus aslinya. */
export function retireLegacyHostConfig(srcDir: string): string | null {
    const legacy = path.join(srcDir, "sysconfig.conf");
    if (!fs.existsSync(legacy)) return null;
    const retired = `${legacy}.migrated`;
    const note =
        `# Dipensiunkan ${new Date().toISOString()} oleh installer (SEC-35): isinya sekarang ada di\n` +
        `# src/${Config.FILE} (boot) dan ${SYSTEM_CONFIG_PATH} di VFS. Baris rahasia sudah dibuang.\n\n`;
    fs.writeFileSync(retired, note + stripSecretLines(fs.readFileSync(legacy, "utf8")), "utf8");
    fs.unlinkSync(legacy);
    return retired;
}
