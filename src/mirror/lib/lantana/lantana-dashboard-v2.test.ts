import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { buildDash2Vectors } from "../../../../scripts/dash2-vectors";
import {
    dashboardServerPublicKey,
    createPinVerifier,
    dashboardServerFingerprint,
    decodeDashboardCode,
    encodeDashboardCode,
    generateDashboardServerKey,
    hashDashboardPin,
    clientSealAuth,
    serverOpenAuth,
    verifierFromLegacyHash,
    verifyPinHash,
    isPinVerifier,
    pinnedServerKey,
} from "./lantana-dashboard-v2";

const cN = "aa".repeat(16);
const sN = "bb".repeat(16);

describe("Dashboard v2 (SEC-04)", () => {
    it("kunci server X25519: raw 32 byte, fingerprint SHA-256 hex", () => {
        const k = generateDashboardServerKey();
        expect(k.privateKey).toHaveLength(32);
        expect(k.publicKey).toHaveLength(32);
        const fp = dashboardServerFingerprint(k.publicKey);
        expect(fp).toMatch(/^[0-9a-f]{64}$/);
        expect(fp).toBe(crypto.createHash("sha256").update(k.publicKey).digest("hex"));
    });

    it("kode dashboard: round-trip, huruf besar/spasi diterima, salah ketik ditolak", () => {
        const fp = "ab".repeat(32);
        const code = encodeDashboardCode({ host: "wintsix", dashboardId: 177164012, fingerprint: fp });
        expect(code.startsWith("ldash2:wintsix:177164012:")).toBe(true);
        expect(decodeDashboardCode(code)).toEqual({ host: "wintsix", dashboardId: 177164012, fingerprint: fp });
        expect(decodeDashboardCode(`  ${code.toUpperCase()} `)).toEqual({ host: "wintsix", dashboardId: 177164012, fingerprint: fp });
        const typo = code.slice(0, -1) + (code.endsWith("a") ? "b" : "a");
        expect(decodeDashboardCode(typo)).toBeNull();
        const otherHost = code.replace(":wintsix:", ":wintsiy:");
        expect(decodeDashboardCode(otherHost)).toBeNull();
        expect(decodeDashboardCode("ldash1:x:1:abc")).toBeNull();
    });

    it("verifier scrypt atas SHA-256(PIN): cocok, salah ditolak, migrasi dari accessKeyHash lama", () => {
        const pinHash = hashDashboardPin("483920");
        const v = createPinVerifier(pinHash);
        expect(isPinVerifier(v)).toBe(true);
        expect(v).not.toContain(pinHash);
        expect(verifyPinHash(pinHash, v)).toBe(true);
        expect(verifyPinHash(hashDashboardPin("483921"), v)).toBe(false);
        expect(verifyPinHash("zz", v)).toBe(false);
        // accessKeyHash lama = SHA-256(PIN) hex → verifier tanpa menerbitkan ulang PIN
        const migrated = verifierFromLegacyHash(pinHash);
        expect(verifyPinHash(pinHash, migrated)).toBe(true);
        expect(createPinVerifier(pinHash)).not.toBe(v); // salt acak
    });

    it("handshake: server membuka AUTH client, kunci sesi sama; transkrip tidak memuat hash PIN", () => {
        const server = generateDashboardServerKey();
        const pinHash = hashDashboardPin("483920");
        const auth = clientSealAuth({ serverPublicKey: server.publicKey, dashboardId: 42, clientNonce: cN, serverNonce: sN, pinHash });
        const transcript = JSON.stringify(auth.message);
        expect(transcript).not.toContain(pinHash);

        const opened = serverOpenAuth({ serverPrivateKey: server.privateKey, dashboardId: 42, clientNonce: cN, serverNonce: sN, message: auth.message });
        expect(opened).not.toBeNull();
        expect(opened!.pinHash).toBe(pinHash);
        expect(opened!.sessionKey.equals(auth.sessionKey)).toBe(true);
    });

    it("handshake terikat dashboardId & nonce; kunci server lain (MITM) gagal", () => {
        const server = generateDashboardServerKey();
        const pinHash = hashDashboardPin("111111");
        const auth = clientSealAuth({ serverPublicKey: server.publicKey, dashboardId: 42, clientNonce: cN, serverNonce: sN, pinHash });
        const base = { serverPrivateKey: server.privateKey, clientNonce: cN, serverNonce: sN, message: auth.message };
        expect(serverOpenAuth({ ...base, dashboardId: 43 })).toBeNull();
        expect(serverOpenAuth({ ...base, dashboardId: 42, serverNonce: "cc".repeat(16) })).toBeNull();
        const mitm = generateDashboardServerKey();
        expect(serverOpenAuth({ ...base, dashboardId: 42, serverPrivateKey: mitm.privateKey })).toBeNull();
        expect(serverOpenAuth({ ...base, dashboardId: 42, message: { ephemeralKey: "zz", sealed: "00" } as any })).toBeNull();
    });

    it("kunci publik bisa dihitung ulang dari kunci privat", () => {
        const k = generateDashboardServerKey();
        expect(dashboardServerPublicKey(k.privateKey).equals(k.publicKey)).toBe(true);
    });

    it("vektor uji bersama (app Flutter) sinkron dan bisa dibuka server", () => {
        const v = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../scripts/fixtures/dash2-test-vectors.json"), "utf8"));
        expect(v).toEqual(buildDash2Vectors());
        const opened = serverOpenAuth({
            serverPrivateKey: Buffer.from(v.serverPrivateKey, "hex"),
            dashboardId: v.dashboardId,
            clientNonce: v.clientNonce,
            serverNonce: v.serverNonce,
            message: v.auth,
        });
        expect(opened?.pinHash).toBe(v.pinHash);
        expect(opened?.sessionKey.toString("hex")).toBe(v.sessionKey);
        expect(decodeDashboardCode(v.dashboardCode)).toEqual({ host: v.host, dashboardId: v.dashboardId, fingerprint: v.serverFingerprint });
    });

    it("kunci ephemeral client berbeda setiap AUTH (kunci sesi tidak terulang)", () => {
        const server = generateDashboardServerKey();
        const p = { serverPublicKey: server.publicKey, dashboardId: 1, clientNonce: cN, serverNonce: sN, pinHash: hashDashboardPin("1") };
        const a = clientSealAuth(p);
        const b = clientSealAuth(p);
        expect(a.message.ephemeralKey).not.toBe(b.message.ephemeralKey);
        expect(a.sessionKey.equals(b.sessionKey)).toBe(false);
    });
});

describe("pinnedServerKey (SEC-04)", () => {
    it("kunci diterima hanya bila fingerprint-nya cocok", () => {
        const real = generateDashboardServerKey();
        const fake = generateDashboardServerKey();
        const fp = dashboardServerFingerprint(real.publicKey);
        expect(pinnedServerKey(real.publicKey.toString("hex"), fp)?.equals(real.publicKey)).toBe(true);
        expect(pinnedServerKey(fake.publicKey.toString("hex"), fp)).toBeNull();
        expect(pinnedServerKey("zz", fp)).toBeNull();
        expect(pinnedServerKey(undefined, fp)).toBeNull();
    });
});
