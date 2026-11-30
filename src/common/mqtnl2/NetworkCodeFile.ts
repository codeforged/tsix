import { decodeJoinCode, encodeJoinCode } from "./Mqtnl2Keys";
import { isValidAddress } from "./Mqtnl2Frame";

/**
 * Kode jaringan MQTNL2 per interface disimpan DI DALAM VFS (bukan di
 * `src/sysconfig.conf` di host): `/etc/mqtnl2/<interface>.code`, root:root 0600,
 * direktori 0700 (SEC-21c, wiki/mqtnl2-spec.md §3.3).
 *
 * - Izin TSIX yang menjaga rahasia, juga di host Windows yang tidak mengenal
 *   mode Unix; hanya root TSIX (dan program SetUID root seperti lantana-ctl)
 *   yang bisa membacanya.
 * - Ikut image `system.db` (backup = satu berkas). State counter sengaja TIDAK
 *   ikut image (tetap di `.mqtnl2-state/` host): memulihkan image lama tidak
 *   boleh memundurkan counter, karena nonce yang terulang membongkar AEAD.
 *
 * Kernel menolak berkas yang bukan milik root atau terbaca group/other: berkas
 * seperti itu bisa ditanam pengguna biasa untuk memindahkan node ke jaringan
 * pilihannya, atau sudah bocor.
 *
 * Modul ini dipakai kernel (boot), `tsix-net` (userland) dan installer (host),
 * masing-masing lewat adapter `CodeFs` kecil.
 */
export const MQTNL2_DIR = "/etc/mqtnl2";

/** Operasi berkas minimal; semua boleh sinkron atau async. */
export interface CodeFs {
    /** null/undefined bila tidak ada. */
    stat(path: string): Promise<{ uid: number; mode: number } | null | undefined> | { uid: number; mode: number } | null | undefined;
    read(path: string): Promise<string | null> | string | null;
    /** Buat direktori milik root dengan mode yang diberikan. */
    mkdir(path: string, mode: number): Promise<unknown> | unknown;
    chmod(path: string, mode: number): Promise<unknown> | unknown;
    chown(path: string, uid: number, gid: number): Promise<unknown> | unknown;
    /** Tulis isi berkas (buat bila belum ada). */
    write(path: string, content: string): Promise<unknown> | unknown;
    unlink(path: string): Promise<unknown> | unknown;
}

export type NetworkCodeLoad =
    | { status: "none" }
    | { status: "ok"; secret: Buffer }
    | { status: "error"; reason: string };

export function isValidDeviceName(deviceName: string): boolean {
    return /^[A-Za-z0-9_-]{1,32}$/.test(deviceName);
}

export function networkCodePath(deviceName: string): string {
    if (!isValidDeviceName(deviceName)) throw new Error(`nama interface tidak valid: ${deviceName}`);
    return `${MQTNL2_DIR}/${deviceName}.code`;
}

/** Alasan alamat interface tidak bisa dipakai di MQTNL2, atau null. */
export function mqtnl2AddressProblem(address: string): string | null {
    if (isValidAddress(address)) return null;
    const hint = address.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 63) || "tsix-node";
    return `address '${address}' cannot be used with MQTNL2: use 1-63 lowercase letters, digits, '.', '_' or '-' (e.g. '${hint}')`;
}

async function statOf(fs: CodeFs, path: string): Promise<{ uid: number; mode: number } | null> {
    try {
        return (await fs.stat(path)) || null;
    } catch (_) {
        return null;
    }
}

export async function loadNetworkCode(fs: CodeFs, deviceName: string): Promise<NetworkCodeLoad> {
    const file = networkCodePath(deviceName);
    const st = await statOf(fs, file);
    if (!st) return { status: "none" };
    if (st.uid !== 0) return { status: "error", reason: `${file} must be owned by root` };
    if ((st.mode & 0o077) !== 0) {
        return { status: "error", reason: `${file} is readable by other users; mode must be 0600 (chmod 600 ${file})` };
    }
    const decoded = decodeJoinCode(String((await fs.read(file)) ?? "").trim());
    if ("error" in decoded) return { status: "error", reason: `${file}: ${decoded.error}` };
    return { status: "ok", secret: decoded.secret };
}

/**
 * Tulis kode (bentuk kanonik) dengan izin aman dan kembalikan kode itu.
 * Melempar error bila kode tidak valid atau izin akhirnya tidak aman.
 */
export async function saveNetworkCode(fs: CodeFs, deviceName: string, code: string): Promise<string> {
    const file = networkCodePath(deviceName);
    const decoded = decodeJoinCode(code);
    if ("error" in decoded) throw new Error(`invalid join code: ${decoded.error}`);
    const canonical = encodeJoinCode(decoded.secret);

    if (!(await statOf(fs, MQTNL2_DIR))) await fs.mkdir(MQTNL2_DIR, 0o700);
    await fs.chown(MQTNL2_DIR, 0, 0);
    await fs.chmod(MQTNL2_DIR, 0o700);

    // Berkas dikunci (root 0600) SEBELUM rahasia ditulis: tidak pernah ada jeda
    // saat isinya terbaca dengan mode longgar.
    if (!(await statOf(fs, file))) await fs.write(file, "");
    await fs.chown(file, 0, 0);
    await fs.chmod(file, 0o600);
    await fs.write(file, canonical + "\n");
    await fs.chmod(file, 0o600);

    const st = await statOf(fs, file);
    if (!st || st.uid !== 0 || (st.mode & 0o077) !== 0) {
        throw new Error(`${file}: could not secure the file (root, mode 0600)`);
    }
    return canonical;
}

export async function removeNetworkCode(fs: CodeFs, deviceName: string): Promise<boolean> {
    const file = networkCodePath(deviceName);
    if (!(await statOf(fs, file))) return false;
    await fs.unlink(file);
    return !(await statOf(fs, file));
}

/** Adapter untuk driver VFS kernel (BKFS, HostVFS, RamFS — IVFS). */
export function codeFsFromVfs(vfs: {
    stat(p: string): any;
    read(p: string): any;
    mkdir(p: string, uid?: number, gid?: number, mode?: number): any;
    chmod(p: string, mode: number): any;
    chown(p: string, uid: number, gid: number): any;
    touch(p: string, content?: string, uid?: number, gid?: number, mode?: number): any;
    unlink(p: string): any;
}): CodeFs {
    return {
        stat: (p) => vfs.stat(p),
        read: (p) => vfs.read(p),
        mkdir: (p, mode) => vfs.mkdir(p, 0, 0, mode),
        chmod: (p, mode) => vfs.chmod(p, mode),
        chown: (p, uid, gid) => vfs.chown(p, uid, gid),
        write: (p, content) => vfs.touch(p, content, 0, 0, 0o600),
        unlink: (p) => vfs.unlink(p),
    };
}

/**
 * Kode jaringan untuk interface tunnel (selalu MQTNL2).
 *
 * Berkas milik tunnel sendiri dipakai bila ada; kalau tidak, tunnel memakai kode
 * interface node (`candidates`, urut prioritas). Berkas rusak = error: jangan
 * diam-diam pindah ke jaringan lain.
 */
export async function loadTunnelNetwork(fs: CodeFs, deviceName: string, candidates: string[]): Promise<NetworkCodeLoad> {
    for (const name of [deviceName, ...candidates]) {
        if (!isValidDeviceName(name)) continue;
        const loaded = await loadNetworkCode(fs, name);
        if (loaded.status !== "none") return loaded;
    }
    return { status: "none" };
}
