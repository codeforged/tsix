/**
 * Kredensial client dashboard: semua yang dibutuhkan app/Azalea untuk
 * tersambung ke satu portable dashboard, dirangkum untuk diberikan admin ke
 * client (`lantana-ctl dashboard credentials`, tombol "Kredensial client" di
 * Lantana CP).
 *
 * Isi: broker MQTT (tanpa login: URL sudah disamarkan driver), kode jaringan
 * MQTNL2 (RAHASIA, setara password jaringan), kode dashboard (bukan rahasia).
 * PIN tidak termasuk: yang tersimpan hanya verifier-nya, jadi PIN hanya bisa
 * ditampilkan saat diterbitkan/dirotasi.
 */

export interface BrokerInfo {
    /** URL apa adanya dari netstat (login sudah disamarkan `***@`). */
    url: string;
    host: string;
    port: number;
    /** Broker memakai username/password (harus diberikan terpisah). */
    needsLogin: boolean;
    /** localhost / loopback: client di perangkat lain tidak bisa memakainya. */
    local: boolean;
}

export interface ClientCredentials {
    accountId: string;
    dashboardId: number;
    title: string;
    dashboardCode: string;
    broker: BrokerInfo | null;
    network: { iface: string; networkId: string; joinCode: string } | null;
    /** Alasan kode jaringan tidak tersedia (mis. berkas rusak); kosong = MQTNL 1.x. */
    networkProblem?: string;
    hasPin: boolean;
}

const DEFAULT_PORTS: Record<string, number> = { mqtt: 1883, tcp: 1883, mqtts: 8883, ssl: 8883, tls: 8883, ws: 80, wss: 443 };

export function parseBrokerUrl(url: string | undefined | null): BrokerInfo | null {
    const raw = String(url ?? "").trim();
    if (!raw) return null;
    const m = /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/]*)@)?(\[[^\]]+\]|[^:/?#]+)(?::(\d+))?/i.exec(raw);
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    const host = m[3].replace(/^\[|\]$/g, "");
    const port = m[4] ? Number(m[4]) : DEFAULT_PORTS[scheme] ?? 1883;
    const local = /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0)$/i.test(host);
    return { url: raw, host, port, needsLogin: m[2] !== undefined, local };
}

/** Teks siap salin untuk client. */
export function formatCredentials(c: ClientCredentials): string {
    const lines: string[] = [];
    lines.push(`Dashboard "${c.title}" (akun ${c.accountId}, dashboard ${c.dashboardId})`, "");
    if (c.broker) {
        lines.push(`MQTT broker    : ${c.broker.host}`);
        lines.push(`Port broker    : ${c.broker.port}`);
    } else {
        lines.push("MQTT broker    : (tidak diketahui; interface MQTNL tidak berjalan)");
    }
    if (c.network) {
        lines.push(`Kode jaringan  : ${c.network.joinCode}`);
    } else {
        lines.push(`Kode jaringan  : (kosong${c.networkProblem ? `: ${c.networkProblem}` : " — jaringan MQTNL 1.x, tanpa enkripsi jaringan"})`);
    }
    lines.push(`Kode dashboard : ${c.dashboardCode}`);
    lines.push(`PIN            : ${c.hasPin ? "diberikan terpisah (PIN hanya tampil saat diterbitkan; bila hilang, rotasi PIN)" : "belum diterbitkan — terbitkan PIN dulu"}`);
    lines.push("");
    if (c.network) lines.push("⚠ Kode jaringan setara password jaringan: kirim lewat jalur pribadi, jangan dipasang di tempat umum.");
    if (c.broker?.needsLogin) lines.push("⚠ Broker memakai login: berikan username/password broker terpisah.");
    if (c.broker?.local) lines.push(`⚠ Broker ${c.broker.host} hanya terjangkau dari node ini: client perlu alamat broker yang bisa dicapai dari jaringannya.`);
    return lines.join("\n").trimEnd() + "\n";
}
