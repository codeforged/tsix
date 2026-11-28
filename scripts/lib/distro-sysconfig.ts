/**
 * scrubSysconfigForDistro(): bersihkan `src/sysconfig.conf` mesin builder
 * sebelum ikut dikemas ke distro twrapper.
 *
 * Builder memakai sysconfig.conf miliknya sendiri sebagai template, jadi tanpa
 * langkah ini paket distro membawa rahasia dan identitas node builder:
 *   - `password` broker, `psk` tunnel, `networkCode` lama — termasuk baris yang
 *     hanya dikomentari;
 *   - seluruh seksi `[tunnel.*]` (peer, broker relay, PSK: khusus node builder);
 *   - hostname/alamat builder → diganti `tsix`, yang ditolak installer sehingga
 *     node baru selalu diberi nama unik (dua node dengan nama sama bentrok).
 * Komentar, urutan, dan akhir baris lainnya dipertahankan.
 */
const SECRET_KEYS = new Set(["password", "psk", "networkcode"]);
const PLACEHOLDER_HOST = "tsix";

export function scrubSysconfigForDistro(text: string): string {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const out: string[] = [];
    let section = "";
    for (const line of text.split(/\r?\n/)) {
        const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
        if (sec) {
            section = sec[1].trim().toLowerCase();
            if (section.startsWith("tunnel.")) continue;
            out.push(line);
            continue;
        }
        if (section.startsWith("tunnel.")) continue;

        const kv = line.match(/^(\s*#?\s*)([A-Za-z0-9_.]+)(\s*=\s*)(.*)$/);
        if (kv) {
            const key = kv[2].toLowerCase();
            if (SECRET_KEYS.has(key)) continue;
            const commented = kv[1].includes("#");
            if (!commented && section === "shell" && key === "defaulthostname") {
                out.push(`${kv[1]}${kv[2]}${kv[3]}${PLACEHOLDER_HOST}`);
                continue;
            }
            if (section.startsWith("iface.") && key === "address") {
                if (commented) continue; // contoh alamat builder (mis. `# address = wintsix_2`)
                out.push(`${kv[1]}${kv[2]}${kv[3]}${PLACEHOLDER_HOST}`);
                continue;
            }
        }
        out.push(line);
    }
    return out.join(eol);
}
