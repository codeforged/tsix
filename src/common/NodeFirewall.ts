import { parseIni, IniValue } from "./IniParser";
import type { CodeFs } from "./mqtnl2/NetworkCodeFile";

/**
 * NODE FIREWALL — filter paket MQTNL yang MASUK ke node ini (driver kernel).
 *
 * `/etc/firewall.conf` (root, tidak boleh bisa ditulis group/other):
 *
 *   [input]
 *   deny-address  = "tsix-y", "tsix-d"   # pengirim ini diblokir
 *   allow-address = "tsix-z"             # kalau diisi: HANYA pengirim ini
 *   deny-port     = 22                   # port tujuan ini diblokir
 *   allow-port    = 24, 65534, 65535     # kalau diisi: HANYA port tujuan ini
 *
 * `"*"` = semua. Berkas tidak ada = firewall mati (perilaku lama).
 * Urutan: deny-address, deny-port, balasan koneksi keluar, allow-address,
 * allow-port. Deny selalu menang.
 *
 * Alamat sumber hanya sekuat jaringannya: anggota jaringan MQTNL2 masih bisa
 * memalsukan alamat anggota lain. Aturan alamat bukan pertahanan terhadap
 * anggota yang jahat.
 *
 * Terpisah dari ACL `forward` (/lib/Firewall.ts), yang menyaring paket yang
 * menyeberang bridge, bukan paket yang masuk ke node.
 */
export const NODE_FIREWALL_PATH = "/etc/firewall.conf";

export interface NodeFirewallRules {
    denyAddress: Set<string>;
    /** null = tidak dibatasi. Set kosong = tidak ada yang boleh. */
    allowAddress: Set<string> | null;
    denyPort: Set<string>;
    allowPort: Set<string> | null;
}

export interface NodeFirewallParse {
    /** null = tidak ada aturan (firewall mati). */
    rules: NodeFirewallRules | null;
    errors: string[];
}

export type NodeFirewallLoad =
    | ({ status: "ok" } & NodeFirewallParse)
    | { status: "none" }
    | { status: "error"; reason: string };

const KEYS = ["deny-address", "allow-address", "deny-port", "allow-port"] as const;

export function parseNodeFirewall(text: string): NodeFirewallParse {
    const parsed = parseIni(text);
    const errors = [...parsed.warnings];
    const found: Partial<Record<(typeof KEYS)[number], Set<string>>> = {};

    for (const [section, entries] of Object.entries(parsed.sections)) {
        const keys = Object.entries(entries);
        if (section.toLowerCase() !== "input") {
            if (section !== "" || keys.length) errors.push(`unknown section [${section}] (only [input])`);
            continue;
        }
        for (const [rawKey, value] of keys) {
            const key = KEYS.find((k) => k === rawKey.toLowerCase());
            if (!key) {
                errors.push(`unknown key '${rawKey}' (${KEYS.join(", ")})`);
                continue;
            }
            found[key] = parseValues(key, value, errors);
        }
    }

    if (Object.keys(found).length === 0) return { rules: null, errors };
    return {
        rules: {
            denyAddress: found["deny-address"] ?? new Set(),
            // Key allow yang ditulis tapi semua nilainya salah tetap Set kosong:
            // salah ketik tidak boleh diam-diam membuka node.
            allowAddress: found["allow-address"] ?? null,
            denyPort: found["deny-port"] ?? new Set(),
            allowPort: found["allow-port"] ?? null,
        },
        errors,
    };
}

function parseValues(key: string, value: IniValue, errors: string[]): Set<string> {
    const out = new Set<string>();
    const isPort = key.endsWith("-port");
    for (const raw of Array.isArray(value) ? value : [value]) {
        const text = String(raw).trim().toLowerCase();
        const port = Number(text);
        const valid =
            text === "*" ||
            (isPort
                ? /^\d+$/.test(text) && port <= 65535
                : typeof raw !== "boolean" && /^[^\s*,]+$/.test(text));
        if (valid) out.add(isPort && text !== "*" ? String(port) : text);
        else errors.push(`${key}: invalid value '${raw}'`);
    }
    return out;
}

const has = (set: Set<string>, v: string) => set.has("*") || set.has(v);

/**
 * @param isReply paket ini balasan koneksi yang dimulai node ini.
 * @returns alasan blokir, atau null kalau paket boleh masuk.
 */
export function nodeFirewallBlocks(
    rules: NodeFirewallRules,
    srcAddress: string,
    dstPort: number,
    isReply: boolean,
): string | null {
    const src = String(srcAddress).toLowerCase();
    const port = String(dstPort);
    if (has(rules.denyAddress, src)) return "deny-address";
    if (has(rules.denyPort, port)) return "deny-port";
    if (isReply) return null;
    if (rules.allowAddress && !has(rules.allowAddress, src)) return "allow-address";
    if (rules.allowPort && !has(rules.allowPort, port)) return "allow-port";
    return null;
}

/** Baca `/etc/firewall.conf`; berkas yang bukan milik root atau bisa ditulis orang lain ditolak. */
export async function loadNodeFirewall(fs: Pick<CodeFs, "stat" | "read">): Promise<NodeFirewallLoad> {
    const file = NODE_FIREWALL_PATH;
    try {
        const st = await fs.stat(file);
        if (!st) return { status: "none" };
        if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
            return { status: "error", reason: `${file} must be owned by root and not writable by others (chmod 600 ${file})` };
        }
        const text = await fs.read(file);
        if (text === null || text === undefined) return { status: "error", reason: `${file}: cannot read` };
        return { status: "ok", ...parseNodeFirewall(String(text)) };
    } catch (e: any) {
        return { status: "error", reason: `${file}: ${e?.message ?? e}` };
    }
}
