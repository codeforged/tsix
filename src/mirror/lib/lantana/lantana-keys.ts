/**
 * lantana-keys.ts — Identitas kriptografis server Lantana.
 *
 * Public key server dipin (fingerprint) di firmware device. Karena itu key
 * harus stabil antar restart; file disimpan di /etc/lantana/keys/.
 *
 * (c) 2026 TSIX Project — Lantana
 */

import { fs } from "@tsix/Application";
import { SecurityAgent } from "@common/SecurityAgent";
import {
    dashboardServerFingerprint,
    dashboardServerPublicKey,
    generateDashboardServerKey,
} from "@tsix/lantana/lantana-dashboard-v2";

export const LANTANA_KEY_DIR = "/etc/lantana/keys";
export const LANTANA_SERVER_KEY_PATH = `${LANTANA_KEY_DIR}/server-key.json`;

export interface ServerKeyPair {
    publicKey: string;
    privateKey: string;
    fingerprint: string;
}

function withFingerprint(pair: { publicKey: string; privateKey: string }): ServerKeyPair {
    return {
        ...pair,
        fingerprint: SecurityAgent.getFingerprint(pair.publicKey),
    };
}

/**
 * Muat key server dari VFS; buat dan simpan bila belum ada.
 * Bila penyimpanan gagal, tetap kembalikan key in-memory (daemon mencatat
 * peringatan bahwa fingerprint akan berubah saat restart).
 */
export async function loadOrCreateServerKey(): Promise<ServerKeyPair> {
    try {
        const raw = await fs.readFile(LANTANA_SERVER_KEY_PATH);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.publicKey && parsed?.privateKey) {
                return withFingerprint(parsed);
            }
        }
    } catch {
        /* belum ada / rusak → buat baru */
    }

    const pair = withFingerprint(SecurityAgent.generateKeyPair());

    try {
        await fs.mkdir(LANTANA_KEY_DIR);
    } catch {
        /* sudah ada */
    }
    try {
        await fs.writeFile(
            LANTANA_SERVER_KEY_PATH,
            JSON.stringify({ publicKey: pair.publicKey, privateKey: pair.privateKey }, null, 2) + "\n",
        );
    } catch {
        /* tidak persisten — tetap dipakai selama proses hidup */
    }

    return pair;
}

// ── Kunci server dashboard v2 (SEC-04) ──

export const DASHBOARD_SERVER_KEY_PATH = `${LANTANA_KEY_DIR}/dashboard-x25519.json`;

export interface DashboardKeyPair {
    privateKey: Buffer;
    publicKey: Buffer;
    /** SHA-256(kunci publik) hex — dipin client lewat kode dashboard. */
    fingerprint: string;
}

/** Baca kunci dashboard (root/SetUID saja: berkasnya 0600). null bila belum ada/rusak. */
export async function readDashboardKey(): Promise<DashboardKeyPair | null> {
    try {
        const raw = await fs.readFile(DASHBOARD_SERVER_KEY_PATH);
        const parsed = raw ? JSON.parse(raw) : null;
        if (!/^[0-9a-f]{64}$/.test(parsed?.privateKey ?? "")) return null;
        const privateKey = Buffer.from(parsed.privateKey, "hex");
        const publicKey = dashboardServerPublicKey(privateKey);
        return { privateKey, publicKey, fingerprint: dashboardServerFingerprint(publicKey) };
    } catch {
        return null;
    }
}

/**
 * Muat kunci X25519 server dashboard; buat bila belum ada. Berkas dibuat dan
 * dikunci root 0600 SEBELUM kunci privat ditulis. Kunci harus stabil: semua
 * kode dashboard yang sudah dibagikan memin fingerprint-nya.
 */
export async function loadOrCreateDashboardKey(): Promise<DashboardKeyPair> {
    const existing = await readDashboardKey();
    if (existing) return existing;
    const key = generateDashboardServerKey();
    try {
        await fs.mkdir(LANTANA_KEY_DIR);
    } catch {
        /* sudah ada */
    }
    await fs.writeFile(DASHBOARD_SERVER_KEY_PATH, "");
    await fs.chown(DASHBOARD_SERVER_KEY_PATH, 0, 0);
    await fs.chmod(DASHBOARD_SERVER_KEY_PATH, 0o600);
    await fs.writeFile(DASHBOARD_SERVER_KEY_PATH, JSON.stringify({ privateKey: key.privateKey.toString("hex") }) + "\n");
    return { ...key, fingerprint: dashboardServerFingerprint(key.publicKey) };
}
