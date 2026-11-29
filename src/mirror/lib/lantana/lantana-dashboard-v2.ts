/**
 * lantana-dashboard-v2.ts — Handshake dashboard v2 (SEC-04, wiki/mqtnl2-spec.md §9).
 *
 * Masalah v1: client mengirim keyTag = prefix SHA-256(PIN) dan HMAC proof
 * berbasis SHA-256(PIN). Dengan PIN 6 digit, siapa pun yang menyadap satu
 * handshake bisa menebak PIN offline dalam hitungan detik.
 *
 * v2:
 *   - Server dashboard punya kunci statis X25519. Fingerprint-nya (SHA-256 kunci
 *     publik) dipin di client lewat KODE DASHBOARD yang diterbitkan admin,
 *     bersama alamat server dan dashboardId (acak, bukan turunan PIN).
 *   - Client membuat kunci X25519 ephemeral; ss = X25519(eph, kunci server).
 *     SHA-256(PIN) dikirim di dalam ChaCha20-Poly1305 dengan kunci turunan ss.
 *     Tanpa kunci privat server, transkrip tidak bisa dipakai menguji tebakan PIN.
 *   - Server hanya bisa membalas AUTH_OK terenkripsi bila memegang kunci privat
 *     yang dipin → client tahu ia bicara dengan server asli (anti MITM sesama
 *     anggota jaringan).
 *   - Server menyimpan verifier scrypt(SHA-256(PIN)), bukan SHA-256(PIN).
 *     Percobaan dibatasi per dashboardId (dashboard-server).
 *
 *   HELLO     C→S  { dashboardId, clientNonce }
 *   CHALLENGE S→C  { serverNonce }
 *   AUTH      C→S  { ephemeralKey, sealed = AEAD(authKey, 0^12, aad, {"pinHash": …}) }
 *   AUTH_OK   S→C  dienkripsi sessionKey (SecurityAgent)
 *
 *   ss         = X25519(ephemeral, serverPublic)
 *   salt       = utf8(clientNonce + "|" + serverNonce)
 *   authKey    = HKDF-SHA256(ss, salt, "LANTANA-DASH2-AUTH|<dashboardId>|<ephemeralKey>", 32)
 *   sessionKey = HKDF-SHA256(ss, salt, "LANTANA-DASH2-SESSION|<dashboardId>|<ephemeralKey>", 32)
 *   aad        = utf8("LANTANA-DASH2|<dashboardId>|<clientNonce>|<serverNonce>|<ephemeralKey>")
 *
 * (c) 2026 TSIX Project — Lantana
 */

import * as crypto from "crypto";
import { base32Decode, base32Encode } from "@common/mqtnl2/Mqtnl2Keys";
import { isValidAddress } from "@common/mqtnl2/Mqtnl2Frame";

export const DASH2_CODE_PREFIX = "ldash2";
export const DASH2_NONCE_HEX = 32;

// ── Kunci server ──

export interface DashboardServerKey {
    privateKey: Buffer; // 32 byte
    publicKey: Buffer; // 32 byte
}

const b64u = (b: Buffer) => b.toString("base64url");

export function generateDashboardServerKey(): DashboardServerKey {
    const { privateKey } = crypto.generateKeyPairSync("x25519");
    const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
    return { privateKey: Buffer.from(jwk.d, "base64url"), publicKey: Buffer.from(jwk.x, "base64url") };
}

function privateKeyObject(priv: Buffer, pub: Buffer): crypto.KeyObject {
    return crypto.createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(priv), x: b64u(pub) }, format: "jwk" });
}

function publicKeyObject(pub: Buffer): crypto.KeyObject {
    return crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64u(pub) }, format: "jwk" });
}

/** Kunci publik dari kunci privat (untuk memuat berkas kunci yang hanya menyimpan privat). */
export function dashboardServerPublicKey(priv: Buffer): Buffer {
    const k = crypto.createPrivateKey({
        key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), priv]),
        format: "der",
        type: "pkcs8",
    });
    const jwk = crypto.createPublicKey(k).export({ format: "jwk" }) as { x: string };
    return Buffer.from(jwk.x, "base64url");
}

export function dashboardServerFingerprint(publicKey: Buffer): string {
    return crypto.createHash("sha256").update(publicKey).digest("hex");
}

function x25519(priv: crypto.KeyObject, pubRaw: Buffer): Buffer {
    const ss = crypto.diffieHellman({ privateKey: priv, publicKey: publicKeyObject(pubRaw) });
    // Titik orde-rendah menghasilkan rahasia nol: tolak.
    if (ss.every((b) => b === 0)) throw new Error("invalid X25519 shared secret");
    return ss;
}

// ── Kode dashboard ──

export interface DashboardCode {
    host: string;
    dashboardId: number;
    fingerprint: string; // hex 64
}

function codeChecksum(host: string, dashboardId: number, fingerprint: string): string {
    const d = crypto.createHash("sha256").update(`${DASH2_CODE_PREFIX}|${host}|${dashboardId}|${fingerprint}`).digest();
    return base32Encode(d.subarray(0, 5)); // 8 karakter
}

/** `ldash2:<host>:<dashboardId>:<fingerprint base32>:<checksum>` — bukan rahasia. */
export function encodeDashboardCode(c: DashboardCode): string {
    if (!isValidAddress(c.host)) throw new Error(`alamat server tidak valid untuk kode dashboard: ${c.host}`);
    if (!Number.isSafeInteger(c.dashboardId) || c.dashboardId <= 0) throw new Error("dashboardId tidak valid");
    if (!/^[0-9a-f]{64}$/.test(c.fingerprint)) throw new Error("fingerprint harus hex 64");
    const fp = base32Encode(Buffer.from(c.fingerprint, "hex"));
    return `${DASH2_CODE_PREFIX}:${c.host}:${c.dashboardId}:${fp}:${codeChecksum(c.host, c.dashboardId, c.fingerprint)}`;
}

export function decodeDashboardCode(code: string): DashboardCode | null {
    const parts = String(code ?? "").trim().toLowerCase().split(":");
    if (parts.length !== 5 || parts[0] !== DASH2_CODE_PREFIX) return null;
    const [, host, idText, fpText, check] = parts;
    if (!isValidAddress(host) || !/^[1-9][0-9]{0,15}$/.test(idText)) return null;
    const dashboardId = Number(idText);
    const fp = base32Decode(fpText);
    if (!Number.isSafeInteger(dashboardId) || !fp || fp.length !== 32) return null;
    const fingerprint = fp.toString("hex");
    if (codeChecksum(host, dashboardId, fingerprint) !== check) return null;
    return { host, dashboardId, fingerprint };
}

// ── Verifier PIN ──

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashDashboardPin(pin: string): string {
    return crypto.createHash("sha256").update(pin, "utf8").digest("hex");
}

function scryptHex(input: Buffer, salt: Buffer): string {
    return crypto.scryptSync(input, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString("hex");
}

export function isPinVerifier(v: unknown): v is string {
    return typeof v === "string" && /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(v);
}

/** Verifier tersimpan = scrypt(SHA-256(PIN)); SHA-256(PIN) sendiri tidak disimpan. */
export function createPinVerifier(pinHashHex: string): string {
    if (!/^[0-9a-f]{64}$/i.test(pinHashHex)) throw new Error("pinHash harus SHA-256 hex");
    const salt = crypto.randomBytes(16);
    const hash = scryptHex(Buffer.from(pinHashHex, "hex"), salt);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("hex")}$${hash}`;
}

/** Migrasi `accessKeyHash` lama (SHA-256(PIN)) tanpa menerbitkan ulang PIN. */
export function verifierFromLegacyHash(accessKeyHash: string): string {
    return createPinVerifier(accessKeyHash.toLowerCase());
}

export function verifyPinHash(pinHashHex: string, verifier: string): boolean {
    if (!isPinVerifier(verifier) || !/^[0-9a-f]{64}$/i.test(pinHashHex)) return false;
    const [, n, r, p, saltHex, hashHex] = verifier.split("$");
    const actual = crypto.scryptSync(Buffer.from(pinHashHex, "hex"), Buffer.from(saltHex, "hex"), 32, {
        N: Number(n),
        r: Number(r),
        p: Number(p),
    });
    return crypto.timingSafeEqual(actual, Buffer.from(hashHex, "hex"));
}

// ── Handshake ──

export function isDash2Nonce(value: unknown): value is string {
    return typeof value === "string" && new RegExp(`^[0-9a-f]{${DASH2_NONCE_HEX}}$`).test(value);
}

export interface Dash2AuthMessage {
    ephemeralKey: string; // hex 32 byte
    sealed: string; // hex ciphertext || tag
}

function keys(ss: Buffer, dashboardId: number, cN: string, sN: string, eph: string) {
    const salt = Buffer.from(`${cN}|${sN}`, "utf8");
    const derive = (label: string) =>
        Buffer.from(crypto.hkdfSync("sha256", ss, salt, Buffer.from(`${label}|${dashboardId}|${eph}`, "utf8"), 32));
    return {
        authKey: derive("LANTANA-DASH2-AUTH"),
        sessionKey: derive("LANTANA-DASH2-SESSION"),
        aad: Buffer.from(`LANTANA-DASH2|${dashboardId}|${cN}|${sN}|${eph}`, "utf8"),
    };
}

const ZERO_NONCE = Buffer.alloc(12); // authKey unik per handshake (kunci ephemeral baru)

export function clientSealAuth(p: {
    serverPublicKey: Buffer;
    dashboardId: number;
    clientNonce: string;
    serverNonce: string;
    pinHash: string;
    /** Hanya untuk vektor uji. */
    ephemeral?: DashboardServerKey;
}): { message: Dash2AuthMessage; sessionKey: Buffer } {
    const eph = p.ephemeral ?? generateDashboardServerKey();
    const ephHex = eph.publicKey.toString("hex");
    const ss = x25519(privateKeyObject(eph.privateKey, eph.publicKey), p.serverPublicKey);
    const k = keys(ss, p.dashboardId, p.clientNonce, p.serverNonce, ephHex);
    const c = crypto.createCipheriv("chacha20-poly1305", k.authKey, ZERO_NONCE, { authTagLength: 16 });
    const body = Buffer.from(JSON.stringify({ pinHash: p.pinHash.toLowerCase() }), "utf8");
    c.setAAD(k.aad, { plaintextLength: body.length });
    const sealed = Buffer.concat([c.update(body), c.final(), c.getAuthTag()]);
    return { message: { ephemeralKey: ephHex, sealed: sealed.toString("hex") }, sessionKey: k.sessionKey };
}

/** null = AUTH tidak bisa dibuka (kunci/nonce/dashboardId tidak cocok atau rusak). */
export function serverOpenAuth(p: {
    serverPrivateKey: Buffer;
    serverPublicKey?: Buffer;
    dashboardId: number;
    clientNonce: string;
    serverNonce: string;
    message: Dash2AuthMessage;
}): { pinHash: string; sessionKey: Buffer } | null {
    try {
        const eph = String(p.message?.ephemeralKey ?? "");
        const sealed = Buffer.from(String(p.message?.sealed ?? ""), "hex");
        if (!/^[0-9a-f]{64}$/.test(eph) || sealed.length < 17 || sealed.length > 512) return null;
        const pub = p.serverPublicKey ?? dashboardServerPublicKey(p.serverPrivateKey);
        const ss = x25519(privateKeyObject(p.serverPrivateKey, pub), Buffer.from(eph, "hex"));
        const k = keys(ss, p.dashboardId, p.clientNonce, p.serverNonce, eph);
        const d = crypto.createDecipheriv("chacha20-poly1305", k.authKey, ZERO_NONCE, { authTagLength: 16 });
        d.setAAD(k.aad, { plaintextLength: sealed.length - 16 });
        d.setAuthTag(sealed.subarray(sealed.length - 16));
        const body = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
        const parsed = JSON.parse(body.toString("utf8"));
        const pinHash = String(parsed?.pinHash ?? "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(pinHash)) return null;
        return { pinHash, sessionKey: k.sessionKey };
    } catch {
        return null;
    }
}

/**
 * Client: kunci publik dari CHALLENGE hanya dipakai bila SHA-256-nya sama dengan
 * fingerprint di kode dashboard (dipin). Mengembalikan kunci atau null.
 */
export function pinnedServerKey(serverPublicKeyHex: unknown, fingerprint: string): Buffer | null {
    if (typeof serverPublicKeyHex !== "string" || !/^[0-9a-f]{64}$/.test(serverPublicKeyHex)) return null;
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
    const key = Buffer.from(serverPublicKeyHex, "hex");
    const actual = Buffer.from(dashboardServerFingerprint(key), "hex");
    return crypto.timingSafeEqual(actual, Buffer.from(fingerprint, "hex")) ? key : null;
}
