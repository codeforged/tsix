/**
 * dash2-vectors — vektor uji handshake dashboard v2 (SEC-04) untuk node & app.
 *
 *   node -r esbuild-register -r tsconfig-paths/register scripts/dash2-vectors.ts          (tulis)
 *   node -r esbuild-register -r tsconfig-paths/register scripts/dash2-vectors.ts --check  (cek)
 *
 * Kunci & nonce tetap → pesan AUTH dan kunci sesi deterministik. App Flutter
 * memakai salinannya di flutter/test/fixtures/dash2_test_vectors.json.
 */
import * as fs from "fs";
import * as path from "path";
import {
    clientSealAuth,
    dashboardServerFingerprint,
    dashboardServerPublicKey,
    encodeDashboardCode,
    hashDashboardPin,
} from "../src/mirror/lib/lantana/lantana-dashboard-v2";

const OUT = path.resolve(__dirname, "fixtures/dash2-test-vectors.json");

export function buildDash2Vectors() {
    const serverPrivate = Buffer.from("70".repeat(31) + "71", "hex");
    const ephemeralPrivate = Buffer.from("e0".repeat(31) + "e1", "hex");
    const serverPublic = dashboardServerPublicKey(serverPrivate);
    const ephemeralPublic = dashboardServerPublicKey(ephemeralPrivate);
    const dashboardId = 177164012;
    const clientNonce = "aa".repeat(16);
    const serverNonce = "bb".repeat(16);
    const pin = "483920";
    const pinHash = hashDashboardPin(pin);
    const fingerprint = dashboardServerFingerprint(serverPublic);
    const auth = clientSealAuth({
        serverPublicKey: serverPublic,
        dashboardId,
        clientNonce,
        serverNonce,
        pinHash,
        ephemeral: { privateKey: ephemeralPrivate, publicKey: ephemeralPublic },
    });
    return {
        note: "SEC-04 dashboard v2. Semua biner dalam hex.",
        serverPrivateKey: serverPrivate.toString("hex"),
        serverPublicKey: serverPublic.toString("hex"),
        serverFingerprint: fingerprint,
        dashboardCode: encodeDashboardCode({ host: "wintsix", dashboardId, fingerprint }),
        host: "wintsix",
        dashboardId,
        ephemeralPrivateKey: ephemeralPrivate.toString("hex"),
        ephemeralPublicKey: ephemeralPublic.toString("hex"),
        clientNonce,
        serverNonce,
        pin,
        pinHash,
        auth: auth.message,
        sessionKey: auth.sessionKey.toString("hex"),
    };
}

if (require.main === module) {
    const text = JSON.stringify(buildDash2Vectors(), null, 2) + "\n";
    if (process.argv.includes("--check")) {
        const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
        if (cur !== text) {
            console.error("[dash2-vectors] dash2-test-vectors.json tidak sinkron; jalankan ulang tanpa --check.");
            process.exit(1);
        }
        console.log("[dash2-vectors] OK");
    } else {
        fs.writeFileSync(OUT, text);
        console.log(`[dash2-vectors] ditulis: ${path.relative(path.resolve(__dirname, ".."), OUT)}`);
    }
}
