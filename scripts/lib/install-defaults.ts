import type { SysConfig } from "../../src/common/Config";
import { createDefaultSysConfig } from "../../src/common/SysConfigIni";
import { parseIni } from "../../src/common/IniParser";

/**
 * Default prompt installer dari recipe twrapper (`installDefaults`).
 *
 * SEC-35 membuat paket distro tidak lagi membawa konfigurasi jaringan mesin
 * builder, jadi prompt broker jatuh ke `mqtt://localhost`. Distro pribadi (mis.
 * imut di LAN rumah) bisa menulis broker-nya di recipe:
 *
 *     "installDefaults": { "broker": "mqtt://192.168.1.204", "port": 1883 }
 *
 * Builder menulisnya ke `src/install-defaults.conf` di paket distro; installer
 * hanya memakainya sebagai DEFAULT PROMPT. Tidak boleh berisi rahasia.
 */
export interface InstallDefaults {
    broker?: string;
    port?: number;
}

export const INSTALL_DEFAULTS_FILE = "install-defaults.conf";

export function validateInstallDefaults(value: unknown): InstallDefaults {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("recipe.installDefaults must be an object");
    const out: InstallDefaults = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (key === "broker") {
            if (typeof v !== "string" || !/^(mqtts?|wss?):\/\/[^\s/]+/.test(v)) {
                throw new Error("recipe.installDefaults.broker must be an mqtt://, mqtts://, ws:// or wss:// URL");
            }
            if (/^[a-z]+:\/\/[^/@]*@/i.test(v)) {
                throw new Error("recipe.installDefaults.broker must not contain credentials (user:password@)");
            }
            out.broker = v;
        } else if (key === "port") {
            if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) {
                throw new Error("recipe.installDefaults.port must be an integer 1-65535");
            }
            out.port = v;
        } else {
            throw new Error(`recipe.installDefaults.${key} is not supported (only broker, port; never secrets)`);
        }
    }
    return out;
}

export function formatInstallDefaults(d: InstallDefaults): string {
    const lines = [
        "# Default prompt installer, dari recipe twrapper (installDefaults). Bukan konfigurasi aktif.",
        "[install]",
    ];
    if (d.broker) lines.push(`broker = ${d.broker}`);
    if (d.port !== undefined) lines.push(`port = ${d.port}`);
    return lines.join("\n") + "\n";
}

export function parseInstallDefaults(text: string): InstallDefaults {
    const section = parseIni(text).sections["install"] ?? {};
    const raw: Record<string, unknown> = {};
    if (section.broker !== undefined) raw.broker = String(section.broker);
    if (section.port !== undefined) raw.port = Number(section.port);
    return validateInstallDefaults(raw);
}

/** Terapkan hanya pada nilai default pabrik; konfigurasi yang sudah ada tidak ditimpa. */
export function applyInstallDefaults(cfg: SysConfig, d: InstallDefaults): void {
    const factory = createDefaultSysConfig().network.interfaces[0];
    for (const iface of cfg.network.interfaces) {
        if (iface.broker !== factory.broker) continue;
        if (d.broker) iface.broker = d.broker;
        if (d.port !== undefined) iface.defaultPort = d.port;
    }
}
