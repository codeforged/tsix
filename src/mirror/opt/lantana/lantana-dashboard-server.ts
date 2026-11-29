/**
 * Lantana portable dashboard MQTNL consumer.
 *
 * Usage: lantana-dashboard-server [port] [--fg]
 * Default MQTNL port: 1515.
 */

import * as crypto from "crypto";
import {
    Program,
    shell,
    std,
    NetSocket,
    type NetPacket,
} from "@tsix/Application";
import { SecurityAgent } from "@common/SecurityAgent";
import { loadState } from "@tsix/lantana/lantana-store";
import { PermissionPolicy } from "@tsix/lantana/permission-policy";
import {
    EVT_COMMAND,
    EVT_COMMAND_RESULT,
    EVT_READING,
    EVT_SNAPSHOT_REPLY,
    LANTANA_UUID,
    MSG_DASH_SWITCH_STATUS,
} from "@tsix/lantana/lantana-core";
import { dashboardSwitchStatusUpdates } from "@tsix/lantana/dashboard-switch-status";
import { isDash2Nonce, serverOpenAuth } from "@tsix/lantana/lantana-dashboard-v2";
import { DashboardKeyPair, loadOrCreateDashboardKey } from "@tsix/lantana/lantana-keys";

const TAG = "lantana-dashboard-server";
const DEFAULT_PORT = 1515;
const MAX_SESSIONS = 128;
const SESSION_IDLE_MS = 48 * 60 * 60 * 1000;
const HANDSHAKE_IDLE_MS = 30_000;
const SNAPSHOT_TIMEOUT_MS = 15_000;
const SWITCH_COMMAND_TIMEOUT_MS = 3_000;
/**
 * PIN hanya 6 digit: batasi percobaan gagal PER DASHBOARD (SEC-04), 5 kali per
 * 15 menit, lalu diblokir 15 menit. Tidak bergantung pada alamat pengirim.
 */
const AUTH_FAILURE_LIMIT = 5;
const AUTH_FAILURE_WINDOW_MS = 15 * 60_000;

/** Kunci X25519 server dashboard (dimuat saat start). */
let dashboardKey: DashboardKeyPair;

interface DashboardSession {
    id: string;
    src: string;
    srcPort: number;
    dashboardId: string;
    agent: SecurityAgent | null;
    accountId?: string;
    accessKeyVerifier?: string;
    /** State handshake v2 antara HELLO dan AUTH. */
    pending?: {
        dashboardId: number;
        clientNonce: string;
        serverNonce: string;
    };
    pendingRequestId?: string;
    lastSeen: number;
    lastSnapshotAt: number;
}

interface PendingSnapshot {
    sessionId: string;
    expiresAt: number;
}

interface PendingSwitchCommand {
    accountId: string;
    deviceId: string;
    command: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: (result: { ok: boolean; error?: string }) => void;
}

/** Riwayat auth gagal per dashboard (dipakai untuk throttle). */
interface AuthFailureState {
    attempts: number[];
    blockedUntil: number;
}

export const main = Program(async (args: string[]) => {
    const portText = args.find((arg) => !arg.startsWith("--"));
    const port = portText ? Number(portText) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        await std.print(`Port tidak valid: ${portText}\n`);
        return;
    }

    if (!args.includes("--fg")) await shell.daemonize("Lantana Dashboard Server");

    const socket = new NetSocket({
        port,
        protocol: "JSON",
        // Daemon: jangan pasang handler SIGINT/SIGTERM otomatis.
        autoCleanup: false,
    });
    const sessions = new Map<string, DashboardSession>();
    const pending = new Map<string, PendingSnapshot>();
    const pendingSwitchCommands = new Map<string, PendingSwitchCommand>();
    const authFailures = new Map<string, AuthFailureState>();
    const subscribedAccounts = new Set<string>();
    const lib = (global as any)._tsixLib;
    const selfPid = shell.getPid();

    lib.onEvent("ipc_message", async (msg: any) => {
        try {
            await handleSnapshotReply(socket, msg, sessions, pending);
            await handleSwitchCommandReply(msg, pendingSwitchCommands);
            await handleDashboardReading(socket, msg, sessions);
        } catch (error: any) {
            await std.log(`[${TAG}] gagal menangani IPC: ${error?.message || error}`, TAG);
        }
    });

    // NetSocket sekarang meng-await onData, jadi urutan paket otomatis terjaga
    // tanpa queue manual.
    socket.onData = (packet) =>
        handlePacket(
            socket,
            packet,
            selfPid,
            sessions,
            pending,
            pendingSwitchCommands,
            authFailures,
            subscribedAccounts,
        ).catch(async (error: any) => {
            await std.log(
                `[${TAG}] paket dari ${packet.src}:${packet.port} ditolak: ${error?.message || error}`,
                TAG,
            );
        });
    socket.onError = (error) => {
        void std.log(`[${TAG}] socket error: ${error.message}`, TAG);
    };

    try {
        dashboardKey = await loadOrCreateDashboardKey();
    } catch (error: any) {
        await std.log(`[${TAG}] kunci server dashboard tidak bisa dimuat/dibuat: ${error?.message || error}`, TAG);
        return;
    }

    try {
        await socket.open();
    } catch (error: any) {
        await std.log(
            `[${TAG}] gagal bind port MQTNL ${port}: ${error?.message || error}`,
            TAG,
        );
        return;
    }

    await std.log(
        `mendengarkan MQTNL port ${socket.port ?? port} (handshake v2, fingerprint ${dashboardKey.fingerprint})`,
        TAG,
    );

    setInterval(() => {
        cleanupExpired(
            socket,
            sessions,
            pending,
            authFailures,
            selfPid,
            subscribedAccounts,
        ).catch(
            async (error: any) => {
                await std.log(
                    `[${TAG}] cleanup gagal: ${error?.message || error}`,
                    TAG,
                );
            },
        );
    }, 1000);

    // Jaga proses daemon tetap hidup sampai socket ditutup.
    await socket.waitClosed();
});

async function cleanupExpired(
    socket: NetSocket,
    sessions: Map<string, DashboardSession>,
    pending: Map<string, PendingSnapshot>,
    authFailures: Map<string, AuthFailureState>,
    selfPid: number,
    subscribedAccounts: Set<string>,
): Promise<void> {
    const now = Date.now();
    for (const [src, state] of authFailures) {
        if (state.blockedUntil > now) continue;
        state.attempts = state.attempts.filter(
            (at) => now - at < AUTH_FAILURE_WINDOW_MS,
        );
        if (state.attempts.length === 0) authFailures.delete(src);
    }
    for (const [id, session] of sessions) {
        const timeout = session.accountId ? SESSION_IDLE_MS : HANDSHAKE_IDLE_MS;
        if (now - session.lastSeen > timeout) {
            if (session.pendingRequestId) pending.delete(session.pendingRequestId);
            sessions.delete(id);
        }
    }
    for (const [requestId, request] of pending) {
        if (now <= request.expiresAt) continue;
        pending.delete(requestId);
        const session = sessions.get(request.sessionId);
        if (session?.pendingRequestId === requestId) {
            session.pendingRequestId = undefined;
            await sendEncrypted(socket, session, {
                type: "LANTANA_DASH_ERROR",
                message: "Permintaan snapshot timeout",
            });
        }
    }
    for (const accountId of subscribedAccounts) {
        if (Array.from(sessions.values()).some((session) => session.accountId === accountId)) {
            continue;
        }
        const sent = await shell.send(LANTANA_UUID, {
            type: "LANTANA_UNSUBSCRIBE",
            accountId,
            fromPid: selfPid,
        });
        if (sent) {
            subscribedAccounts.delete(accountId);
        } else {
            await std.log(`[${TAG}] gagal melepas subscription akun ${accountId}`, TAG);
            subscribedAccounts.delete(accountId);
        }
    }
}

async function subscribeDashboardAccount(
    accountId: string,
    selfPid: number,
    subscribedAccounts: Set<string>,
): Promise<void> {
    const sent = await shell.send(LANTANA_UUID, {
        type: "LANTANA_SUBSCRIBE",
        name: TAG,
        accountId,
        fromPid: selfPid,
    });
    if (sent) {
        subscribedAccounts.add(accountId);
    } else {
        await std.log(`[${TAG}] gagal berlangganan event akun ${accountId}`, TAG);
    }
}

async function handlePacket(
    socket: NetSocket,
    packet: NetPacket,
    selfPid: number,
    sessions: Map<string, DashboardSession>,
    pending: Map<string, PendingSnapshot>,
    pendingSwitchCommands: Map<string, PendingSwitchCommand>,
    authFailures: Map<string, AuthFailureState>,
    subscribedAccounts: Set<string>,
): Promise<void> {
    const src = typeof packet.src === "string" ? packet.src : "";
    const srcPort = Number(packet.port) || 0;
    if (!src || srcPort < 1 || srcPort > 65535) {
        throw new Error("endpoint MQTNL tidak valid");
    }

    const sessionId = `${src}:${srcPort}`;
    const text = Buffer.isBuffer(packet.data)
        ? packet.data.toString("utf8")
        : String(packet.data ?? "");
    if (!text || text.length > 32_768) {
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_NACK",
            message: "Payload kosong atau terlalu besar",
        });
        return;
    }

    const control = tryJson(text);
    if (control && typeof control.type === "string") {
        await handleControl(
            socket,
            control,
            sessionId,
            src,
            srcPort,
            sessions,
            authFailures,
            selfPid,
            subscribedAccounts,
        );
        return;
    }

    const session = sessions.get(sessionId);
    if (!session?.agent || !session.accountId) {
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_NACK",
            message: "Sesi dashboard belum terautentikasi",
        });
        return;
    }
    session.lastSeen = Date.now();

    const decoded = tryJson(session.agent.securePacketIn(text));
    if (
        decoded?.type === "LANTANA_DASH_SNAPSHOT_REQ" ||
        decoded?.type === "LANTANA_DASH_SWITCH_REQ" ||
        decoded?.type === "LANTANA_DASH_KEEPALIVE"
    ) {
        await subscribeDashboardAccount(
            session.accountId,
            selfPid,
            subscribedAccounts,
        );
    }
    if (decoded?.type === "LANTANA_DASH_KEEPALIVE") return;
    if (decoded?.type !== "LANTANA_DASH_SNAPSHOT_REQ") {
        if (decoded?.type === "LANTANA_DASH_SWITCH_REQ") {
            await handleSwitchCommand(
                socket,
                decoded,
                session,
                selfPid,
                pendingSwitchCommands,
            );
            return;
        }
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_ERROR",
            message: "Permintaan tidak dikenal",
        });
        return;
    }
    if (session.pendingRequestId) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_ERROR",
            message: "Permintaan snapshot sebelumnya masih diproses",
        });
        return;
    }

    const state = await loadState();
    const dashboard = state.dashboards.get(session.accountId, session.dashboardId);
    if (
        !dashboard?.accessKeyVerifier ||
        dashboard.accessKeyVerifier !== session.accessKeyVerifier ||
        String(dashboard.dashboardId) !== session.dashboardId
    ) {
        session.accountId = undefined;
        session.accessKeyVerifier = undefined;
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_AUTH_REVOKED",
            message: "Dashboard key sudah dicabut atau dirotasi",
        });
        return;
    }

    const sensorItems = dashboard.dashboardItems.filter((item) => item.type !== "switch");
    const minInterval = sensorItems.length
        ? Math.min(...sensorItems.map((item) => item.updateInterval))
        : 1;
    if (Date.now() - session.lastSnapshotAt < Math.max(1000, minInterval * 1000)) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_ERROR",
            message: "Permintaan terlalu cepat",
        });
        return;
    }

    const requestId = crypto.randomBytes(16).toString("hex");
    session.pendingRequestId = requestId;
    session.lastSnapshotAt = Date.now();
    pending.set(requestId, {
        sessionId,
        expiresAt: Date.now() + SNAPSHOT_TIMEOUT_MS,
    });

    const sent = await shell.send(LANTANA_UUID, {
        type: "LANTANA_SNAPSHOT",
        accountId: session.accountId,
        requestId,
        fromPid: selfPid,
    });
    if (!sent) {
        pending.delete(requestId);
        session.pendingRequestId = undefined;
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_ERROR",
            message: "Lantana daemon tidak merespons",
        });
    }
}

async function handleControl(
    socket: NetSocket,
    message: any,
    sessionId: string,
    src: string,
    srcPort: number,
    sessions: Map<string, DashboardSession>,
    authFailures: Map<string, AuthFailureState>,
    selfPid: number,
    subscribedAccounts: Set<string>,
): Promise<void> {
    // Handshake v1 (PSK dari PIN) sudah dihapus (SEC-04): transkripnya
    // memungkinkan PIN ditebak offline. Beri tahu client lama dengan jelas.
    if (message.type === "LANTANA_DASH_HELLO" || message.type === "LANTANA_DASH_AUTH") {
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_NACK",
            message: "Versi aplikasi dashboard terlalu lama: perbarui aplikasi dan minta kode dashboard baru ke admin",
        });
        return;
    }

    if (message.type === "LANTANA_DASH2_HELLO") {
        const dashboardId = Number(message.dashboardId);
        const clientNonce =
            typeof message.clientNonce === "string" ? message.clientNonce.trim().toLowerCase() : "";
        if (!Number.isSafeInteger(dashboardId) || dashboardId <= 0 || !isDash2Nonce(clientNonce)) {
            await sendPlain(socket, src, srcPort, {
                type: "LANTANA_DASH_NACK",
                message: "Handshake dashboard tidak valid",
            });
            return;
        }
        if (!sessions.has(sessionId) && sessions.size >= MAX_SESSIONS) {
            await sendPlain(socket, src, srcPort, {
                type: "LANTANA_DASH_NACK",
                message: "Server sedang penuh",
            });
            return;
        }
        // Challenge selalu dikirim, ada atau tidak dashboard-nya: keberadaan
        // dashboard baru diputuskan di AUTH (dengan batas percobaan).
        const serverNonce = crypto.randomBytes(16).toString("hex");
        sessions.set(sessionId, {
            id: sessionId,
            src,
            srcPort,
            dashboardId: "",
            agent: null,
            pending: { dashboardId, clientNonce, serverNonce },
            lastSeen: Date.now(),
            lastSnapshotAt: 0,
        });
        // Client memeriksa SHA-256(serverPublicKey) == fingerprint dari kode dashboard.
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH2_CHALLENGE",
            serverNonce,
            serverPublicKey: dashboardKey.publicKey.toString("hex"),
        });
        return;
    }

    const session = sessions.get(sessionId);
    if (!session) {
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_NACK",
            message: "Handshake dashboard belum dimulai",
        });
        return;
    }
    session.lastSeen = Date.now();

    if (message.type !== "LANTANA_DASH2_AUTH" || !session.pending) {
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_NACK",
            message: "Pesan handshake tidak dikenal",
        });
        return;
    }

    const pending = session.pending;
    // Batas percobaan PER DASHBOARD (bukan per alamat: alamat bisa diganti).
    const limitKey = `dashboard:${pending.dashboardId}`;
    if (isAuthBlocked(authFailures, limitKey)) {
        sessions.delete(sessionId);
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_AUTH_FAILED",
            message: "Terlalu banyak percobaan untuk dashboard ini; coba lagi nanti",
        });
        return;
    }

    const opened = serverOpenAuth({
        serverPrivateKey: dashboardKey.privateKey,
        serverPublicKey: dashboardKey.publicKey,
        dashboardId: pending.dashboardId,
        clientNonce: pending.clientNonce,
        serverNonce: pending.serverNonce,
        message: { ephemeralKey: message.ephemeralKey, sealed: message.sealed },
    });
    const state = opened ? await loadState() : null;
    const match = opened && state ? state.dashboards.verifyPin(pending.dashboardId, opened.pinHash) : null;
    if (!opened || !match) {
        recordAuthFailure(authFailures, limitKey);
        sessions.delete(sessionId);
        await sendPlain(socket, src, srcPort, {
            type: "LANTANA_DASH_AUTH_FAILED",
            message: "Dashboard authentication gagal",
        });
        return;
    }

    clearAuthFailures(authFailures, limitKey);
    session.agent = new SecurityAgent();
    session.agent.setSessionKey(opened.sessionKey);
    session.accountId = match.accountId;
    session.accessKeyVerifier = match.dashboard.accessKeyVerifier;
    session.dashboardId = String(match.dashboard.dashboardId);
    session.pending = undefined;
    await subscribeDashboardAccount(session.accountId, selfPid, subscribedAccounts);
    // Hanya server pemegang kunci privat yang dipin bisa membuat pesan ini.
    await sendEncrypted(socket, session, {
        type: "LANTANA_DASH_AUTH_OK",
        dashboardId: session.dashboardId,
        title: match.dashboard.title,
        itemCount: match.dashboard.dashboardItems.length,
    });
    await std.log(`[${TAG}] dashboard ${session.dashboardId} authenticated (v2)`, TAG);
}

async function handleSwitchCommand(
    socket: NetSocket,
    message: any,
    session: DashboardSession,
    selfPid: number,
    pending: Map<string, PendingSwitchCommand>,
): Promise<void> {
    const requestId =
        typeof message.requestId === "string" ? message.requestId : "";
    if (!/^[0-9a-f]{32}$/i.test(requestId)) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_SWITCH_RESULT",
            requestId,
            ok: false,
            message: "ID permintaan switch tidak valid",
        });
        return;
    }
    if (
        typeof message.itemId !== "string" ||
        !Number.isInteger(message.itemIndex) ||
        typeof message.value !== "boolean"
    ) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_SWITCH_RESULT",
            requestId,
            ok: false,
            message: "Item dan status switch tidak valid",
        });
        return;
    }
    if (!session.accountId || session.pendingRequestId) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_SWITCH_RESULT",
            requestId,
            ok: false,
            message: "Sesi dashboard belum siap untuk command",
        });
        return;
    }

    const state = await loadState();
    const dashboard = state.dashboards.get(session.accountId, session.dashboardId);
    if (
        !dashboard?.accessKeyVerifier ||
        dashboard.accessKeyVerifier !== session.accessKeyVerifier ||
        String(dashboard.dashboardId) !== session.dashboardId
    ) {
        session.accountId = undefined;
        session.accessKeyVerifier = undefined;
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_AUTH_REVOKED",
            message: "Dashboard key sudah dicabut atau dirotasi",
        });
        return;
    }

    const itemIndex = message.itemIndex as number;
    const candidate = dashboard.dashboardItems[itemIndex];
    const itemId = candidate
        ? String(
              candidate.id ??
                  `${itemIndex}:${candidate.deviceId}:${candidate.schemeId ?? "switch"}`,
          )
        : "";
    if (
        !candidate ||
        candidate.type !== "switch" ||
        itemId !== message.itemId ||
        !candidate.commandPrefix
    ) {
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_SWITCH_RESULT",
            requestId,
            ok: false,
            message: "Item switch tidak ditemukan atau belum dikonfigurasi",
        });
        return;
    }

    const command = `${candidate.commandPrefix}:${message.value ? "1" : "0"}`;
    const commandId = crypto.randomBytes(16).toString("hex");
    const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
            pending.delete(commandId);
            resolve({ ok: false, error: "Timeout menunggu balasan daemon" });
        }, SWITCH_COMMAND_TIMEOUT_MS);
        pending.set(commandId, {
            accountId: session.accountId!,
            deviceId: candidate.deviceId,
            command,
            timer,
            resolve,
        });
        void shell
            .send(LANTANA_UUID, {
                type: EVT_COMMAND,
                accountId: session.accountId,
                deviceId: candidate.deviceId,
                command,
                requestId: commandId,
                from: TAG,
                fromPid: selfPid,
            })
            .then((sent) => {
                if (sent) return;
                const pendingCommand = pending.get(commandId);
                if (!pendingCommand) return;
                pending.delete(commandId);
                clearTimeout(pendingCommand.timer);
                pendingCommand.resolve({
                    ok: false,
                    error: "Gagal mengirim command ke daemon Lantana",
                });
            })
            .catch((error: unknown) => {
                const pendingCommand = pending.get(commandId);
                if (!pendingCommand) return;
                pending.delete(commandId);
                clearTimeout(pendingCommand.timer);
                pendingCommand.resolve({
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                });
            });
    });

    await sendEncrypted(socket, session, {
        type: "LANTANA_DASH_SWITCH_RESULT",
        requestId,
        ok: result.ok,
        ...(result.error ? { message: result.error } : {}),
    });
}

async function handleSwitchCommandReply(
    msg: any,
    pending: Map<string, PendingSwitchCommand>,
): Promise<void> {
    const event = msg?.data?.type ? msg.data : msg;
    if (event?.type !== EVT_COMMAND_RESULT) return;
    const data = event.data || {};
    if (typeof data.requestId !== "string") return;
    const command = pending.get(data.requestId);
    if (
        !command ||
        data.accountId !== command.accountId ||
        data.deviceId !== command.deviceId ||
        data.command !== command.command
    ) {
        return;
    }
    pending.delete(data.requestId);
    clearTimeout(command.timer);
    command.resolve({
        ok: data.ok === true,
        ...(data.ok === true ? {} : { error: data.error || "Command gagal dikirim" }),
    });
}

async function handleDashboardReading(
    socket: NetSocket,
    msg: any,
    sessions: Map<string, DashboardSession>,
): Promise<void> {
    const event = msg?.data?.type ? msg.data : msg;
    if (event?.type !== EVT_READING) return;
    const data = event.data || {};
    if (
        typeof data.accountId !== "string" ||
        typeof data.deviceId !== "string" ||
        !Array.isArray(data.readings)
    ) {
        return;
    }

    const relevantSessions = Array.from(sessions.values()).filter(
        (session) =>
            session.accountId === data.accountId &&
            session.agent &&
            session.dashboardId,
    );
    if (relevantSessions.length === 0) return;

    const state = await loadState();
    const policy = new PermissionPolicy(state.accounts, state.schemes);
    for (const session of relevantSessions) {
        const dashboard = state.dashboards.get(session.accountId!, session.dashboardId);
        if (
            !dashboard?.accessKeyVerifier ||
            dashboard.accessKeyVerifier !== session.accessKeyVerifier ||
            String(dashboard.dashboardId) !== session.dashboardId
        ) {
            session.accountId = undefined;
            session.accessKeyVerifier = undefined;
            await sendEncrypted(socket, session, {
                type: "LANTANA_DASH_AUTH_REVOKED",
                message: "Dashboard key sudah dicabut atau dirotasi",
            });
            continue;
        }

        const readings = data.readings.filter(
            (reading: any) =>
                reading &&
                Number.isInteger(reading.schemeId) &&
                (typeof reading.value === "boolean" ||
                    typeof reading.value === "number") &&
                Number.isFinite(reading.ts),
        );
        const receivedAt = Number.isFinite(data.receivedAt)
            ? data.receivedAt
            : Date.now();
        const updates = dashboardSwitchStatusUpdates(
            dashboard,
            data.deviceId,
            readings,
            receivedAt,
            (schemeId) => policy.canQuery(session.accountId!, schemeId).ok,
        );
        if (updates.length === 0) continue;

        session.lastSeen = Date.now();
        await sendEncrypted(socket, session, {
            type: MSG_DASH_SWITCH_STATUS,
            dashboardId: session.dashboardId,
            updates,
            timestamp: receivedAt,
        });
    }
}

async function handleSnapshotReply(
    socket: NetSocket,
    msg: any,
    sessions: Map<string, DashboardSession>,
    pending: Map<string, PendingSnapshot>,
): Promise<void> {
    const event = msg?.data?.type ? msg.data : msg;
    if (event?.type !== EVT_SNAPSHOT_REPLY) return;
    const data = event.data || {};
    const requestId = data.requestId;
    if (typeof requestId !== "string") return;

    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    const session = sessions.get(request.sessionId);
    if (!session || session.pendingRequestId !== requestId || !session.agent || !session.accountId) return;
    session.pendingRequestId = undefined;
    session.lastSeen = Date.now();

    const state = await loadState();
    const dashboard = state.dashboards.get(session.accountId, session.dashboardId);
    if (
        !dashboard?.accessKeyVerifier ||
        dashboard.accessKeyVerifier !== session.accessKeyVerifier ||
        String(dashboard.dashboardId) !== session.dashboardId
    ) {
        session.accountId = undefined;
        session.accessKeyVerifier = undefined;
        await sendEncrypted(socket, session, {
            type: "LANTANA_DASH_AUTH_REVOKED",
            message: "Dashboard key sudah dicabut atau dirotasi",
        });
        return;
    }

    const devices = Array.isArray(data.devices) ? data.devices : [];
    const items = dashboard.dashboardItems.map((item, index) => {
        const entry = devices.find(
            (candidate: any) =>
                candidate.device?.accountId === session.accountId &&
                candidate.device?.deviceId === item.deviceId,
        );
        const reading =
            item.schemeId === undefined
                ? undefined
                : entry?.readings?.find(
                      (candidate: any) => candidate.schemeId === item.schemeId,
                  );
        const scheme =
            reading && item.schemeId !== undefined
                ? state.schemes.get(item.schemeId)
                : undefined;
        return {
            ...item,
            id:
                item.id ??
                `${index}:${item.deviceId}:${item.schemeId ?? "switch"}`,
            itemIndex: index,
            value: reading?.value ?? null,
            label: reading?.label ?? scheme?.label ?? item.title,
            unit: reading?.unit ?? scheme?.unit ?? "",
            updatedAt: reading?.receivedAt ?? reading?.ts ?? null,
            deviceStatus: entry?.device?.status ?? "UNKNOWN",
            min: scheme?.min ?? null,
            max: scheme?.max ?? null,
        };
    });

    await sendEncrypted(socket, session, {
        type: "LANTANA_DASH_SNAPSHOT",
        dashboardId: session.dashboardId,
        title: dashboard.title,
        items,
        timestamp: data.ts ?? Date.now(),
    });
}

function isAuthBlocked(
    failures: Map<string, AuthFailureState>,
    src: string,
    now: number = Date.now(),
): boolean {
    const state = failures.get(src);
    if (!state) return false;
    if (state.blockedUntil > now) return true;
    state.blockedUntil = 0;
    state.attempts = state.attempts.filter(
        (at) => now - at < AUTH_FAILURE_WINDOW_MS,
    );
    if (state.attempts.length === 0) failures.delete(src);
    return false;
}

function recordAuthFailure(
    failures: Map<string, AuthFailureState>,
    src: string,
    now: number = Date.now(),
): void {
    const state = failures.get(src) ?? { attempts: [], blockedUntil: 0 };
    state.attempts = state.attempts.filter(
        (at) => now - at < AUTH_FAILURE_WINDOW_MS,
    );
    state.attempts.push(now);
    if (state.attempts.length >= AUTH_FAILURE_LIMIT) {
        state.attempts = [];
        state.blockedUntil = now + AUTH_FAILURE_WINDOW_MS;
    }
    failures.set(src, state);
}

function clearAuthFailures(
    failures: Map<string, AuthFailureState>,
    src: string,
): void {
    failures.delete(src);
}

async function sendPlain(
    socket: NetSocket,
    address: string,
    port: number,
    value: unknown,
): Promise<void> {
    const sent = await socket.sendTo(address, port, JSON.stringify(value));
    if (!sent) {
        await std.log(
            `[${TAG}] gagal mengirim MQTNL control ke ${address}:${port}`,
            TAG,
        );
    }
}

async function sendEncrypted(
    socket: NetSocket,
    session: DashboardSession,
    value: unknown,
): Promise<void> {
    if (!session.agent) return;
    const payload = session.agent.securePacketOut(JSON.stringify(value));
    const sent = await socket.sendTo(session.src, session.srcPort, payload);
    if (!sent) {
        await std.log(
            `[${TAG}] gagal mengirim pesan terenkripsi ke ${session.src}:${session.srcPort}`,
            TAG,
        );
    }
}

function tryJson(value: string): any | null {
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}
