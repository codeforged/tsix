/**
 * Siapkan database hasil install untuk playground publik (dipanggil Dockerfile):
 * user `guest` / `guest` tanpa sudo, untuk login di desktop TDE.
 *
 *   node -r esbuild-register playground/prepare.ts <system.db> [domePort]
 */
import Database from "better-sqlite3";
import { BKFS } from "../src/vfs/BKFS";
import { createUserAccount } from "../scripts/lib/user-account";

const [dbPath, domePort] = process.argv.slice(2);
if (!dbPath) throw new Error("usage: prepare.ts <system.db> [domePort]");

const bkfs = new BKFS(dbPath);
createUserAccount(bkfs, "guest", "guest");

// Installer menjadikan user pertama sudoer; tamu bukan admin.
const group = (bkfs.read("/etc/group") || "")
    .split("\n")
    .map((line) => {
        const parts = line.split(":");
        if (parts[0] !== "sudo") return line;
        parts[3] = (parts[3] || "").split(",").filter((m) => m && m !== "guest").join(",");
        return parts.join(":");
    })
    .join("\n");
bkfs.touch("/etc/group", group, 0, 0, 0o644);

if (domePort) {
    if (!bkfs.exists("/etc/dome")) bkfs.mkdir("/etc/dome", 0, 0, 0o755);
    bkfs.touch("/etc/dome/dome.conf", `[dome]\nport = ${Number(domePort)}\n`, 0, 0, 0o644);
}

// Image hanya membawa system.db: pindahkan isi WAL ke dalamnya.
const db = new Database(dbPath);
db.pragma("wal_checkpoint(TRUNCATE)");
db.close();
