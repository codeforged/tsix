/**
 * NodeVersion — syarat versi Node.js minimum untuk menjalankan TSIX.
 *
 * Sandbox aplikasi (SEC-07) menjaga `import()` lewat `Module.registerHooks`
 * yang baru ada di Node.js 22.15. Di versi lebih lama pencegatan itu tidak ada,
 * jadi program bisa memuat modul host (`node:fs`, `child_process`). Karena itu
 * versi lama DITOLAK (fail closed), bukan hanya diberi peringatan.
 */

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 15;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;

/** true bila `version` ("22.15.0", "v24.1.2", ...) memenuhi syarat minimum. */
export function meetsMinNode(version: string): boolean {
    const m = /^v?(\d+)\.(\d+)(?:\.\d+)?/.exec(version.trim());
    if (!m) return false; // format tak dikenal → tolak
    const major = Number(m[1]);
    const minor = Number(m[2]);
    return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

/** Pesan error untuk versi yang tidak didukung. */
export function unsupportedNodeMessage(version: string): string {
    return (
        `TSIX membutuhkan Node.js >= ${MIN_NODE_VERSION}, tetapi yang berjalan adalah ${version}.\n` +
        `Sandbox aplikasi tidak bisa memblokir import() host di versi ini, sehingga TSIX menolak start.\n` +
        `Perbarui Node.js (https://nodejs.org) lalu jalankan ulang.`
    );
}

/** Lempar error bila versi tidak didukung. */
export function assertSupportedNode(version: string = process.versions.node): void {
    if (!meetsMinNode(version)) throw new Error(unsupportedNodeMessage(version));
}
