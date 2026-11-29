import * as crypto from "crypto";
import { NetSocket, type NetPacket } from "@tsix/Application";
import { SecurityAgent } from "@common/SecurityAgent";
import {
  clientSealAuth,
  decodeDashboardCode,
  hashDashboardPin,
  isDash2Nonce,
  pinnedServerKey,
  type DashboardCode,
} from "@tsix/lantana/lantana-dashboard-v2";

/** Port MQTNL lantana-dashboard-server. */
export const DASHBOARD_PORT = 1515;

export type DashboardConnectionPhase =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "authenticated";

export interface DashboardCommunicationCallbacks {
  onStatus: (message: string, color?: string) => void;
  onSecureMessage: (message: unknown) => void;
  onClose: (reason?: string) => void;
}

function packetText(packet: NetPacket): string {
  return Buffer.isBuffer(packet.data)
    ? packet.data.toString("utf8")
    : String(packet.data ?? "");
}

/**
 * Client dashboard Azalea — handshake dashboard v2 (SEC-04):
 * HELLO → CHALLENGE (kunci server diverifikasi terhadap fingerprint di kode
 * dashboard) → AUTH (SHA-256(PIN) terenkripsi ke kunci server) → AUTH_OK.
 */
export class DashboardCommunication {
  private socket: NetSocket | null = null;
  private cipher: SecurityAgent | null = null;
  private code: DashboardCode | null = null;
  private port = 0;
  private pinHash = "";
  private clientNonce = "";
  private pendingSessionKey: Buffer | null = null;
  private handshakeTimeout: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;

  phase: DashboardConnectionPhase = "disconnected";

  constructor(private readonly callbacks: DashboardCommunicationCallbacks) {}

  get isAuthenticated(): boolean {
    return this.phase === "authenticated";
  }

  async connect(dashboardCode: string, pin: string, port: number = DASHBOARD_PORT): Promise<void> {
    await this.close("Azalea reconnecting");

    const code = decodeDashboardCode(dashboardCode);
    if (!code) {
      throw new Error("Kode dashboard tidak valid (salah ketik?). Minta kode dashboard ke admin.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Port dashboard tidak valid.");
    }
    if (!/^\d{6}$/.test(pin)) {
      throw new Error("PIN dashboard harus terdiri dari 6 digit.");
    }

    this.code = code;
    this.port = port;
    this.pinHash = hashDashboardPin(pin);
    this.clientNonce = crypto.randomBytes(16).toString("hex");
    this.phase = "connecting";

    const client = new NetSocket({
      port: 0,
      protocol: "JSON",
      autoCleanup: false,
    });
    this.socket = client;
    client.onData = (packet) =>
      this.handlePacket(packet).catch(async (error) => {
        await this.close("Azalea communication error");
        this.callbacks.onStatus(
          error instanceof Error ? error.message : String(error),
          "#f44336",
        );
      });
    client.onError = (error) =>
      this.callbacks.onStatus(`NetSocket: ${error.message}`, "#f44336");
    client.onClose = (reason) => {
      if (this.socket === client && this.phase !== "disconnected") {
        this.phase = "disconnected";
        this.callbacks.onClose(reason);
      }
    };

    this.callbacks.onStatus(`Membuka NetSocket ke ${code.host}:${port}...`);
    try {
      await client.open();
      this.handshakeTimeout = setTimeout(() => {
        void this.close("Dashboard handshake timeout").finally(() => {
          this.callbacks.onStatus("Timeout saat handshake dashboard.", "#f44336");
        });
      }, 10_000);
      await this.sendPlain({
        type: "LANTANA_DASH2_HELLO",
        dashboardId: code.dashboardId,
        clientNonce: this.clientNonce,
      });
      this.callbacks.onStatus(`Menghubungi ${code.host}:${port}...`);
    } catch (error) {
      await this.close("Azalea connection failed");
      throw error;
    }
  }

  async close(reason = "Azalea disconnected"): Promise<void> {
    if (this.handshakeTimeout) clearTimeout(this.handshakeTimeout);
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.handshakeTimeout = null;
    this.keepAliveTimer = null;

    const oldSocket = this.socket;
    this.socket = null;
    this.cipher = null;
    this.pendingSessionKey = null;
    this.phase = "disconnected";
    this.code = null;
    this.port = 0;
    this.pinHash = "";
    this.clientNonce = "";
    if (oldSocket) await oldSocket.close(reason);
  }

  async sendPlain(value: Record<string, unknown>): Promise<void> {
    if (!this.socket?.isOpen || !this.code) throw new Error("Socket belum terhubung.");
    const sent = await this.socket.sendTo(this.code.host, this.port, JSON.stringify(value));
    if (!sent) throw new Error("Paket tidak terkirim ke server.");
  }

  async sendEncrypted(value: Record<string, unknown>): Promise<void> {
    if (!this.socket?.isOpen || !this.cipher || !this.code || this.phase !== "authenticated") {
      throw new Error("Sesi dashboard belum terautentikasi.");
    }
    const sent = await this.socket.sendTo(
      this.code.host,
      this.port,
      this.cipher.securePacketOut(JSON.stringify(value)),
    );
    if (!sent) throw new Error("Paket terenkripsi tidak terkirim.");
  }

  private async handlePacket(packet: NetPacket): Promise<void> {
    const text = packetText(packet);
    if (!text || !this.code) return;

    let plainMessage: any = null;
    try {
      plainMessage = JSON.parse(text);
    } catch {
      plainMessage = null;
    }
    if (plainMessage && typeof plainMessage.type === "string") {
      if (plainMessage.type === "LANTANA_DASH2_CHALLENGE") {
        if (this.phase !== "connecting" || !isDash2Nonce(plainMessage.serverNonce)) {
          throw new Error("Challenge server tidak valid.");
        }
        // Hanya kunci yang fingerprint-nya sama dengan kode dashboard yang dipakai.
        const serverKey = pinnedServerKey(plainMessage.serverPublicKey, this.code.fingerprint);
        if (!serverKey) {
          throw new Error(
            "Identitas server dashboard tidak cocok dengan kode dashboard. Jangan lanjutkan; hubungi admin.",
          );
        }
        const auth = clientSealAuth({
          serverPublicKey: serverKey,
          dashboardId: this.code.dashboardId,
          clientNonce: this.clientNonce,
          serverNonce: plainMessage.serverNonce,
          pinHash: this.pinHash,
        });
        this.pendingSessionKey = auth.sessionKey;
        this.phase = "authenticating";
        await this.sendPlain({ type: "LANTANA_DASH2_AUTH", ...auth.message });
        this.callbacks.onStatus("Mengautentikasi dashboard...");
        return;
      }
      if (
        plainMessage.type === "LANTANA_DASH_NACK" ||
        plainMessage.type === "LANTANA_DASH_AUTH_FAILED"
      ) {
        throw new Error(plainMessage.message || "Autentikasi dashboard ditolak.");
      }
    }

    if (!this.cipher && this.pendingSessionKey) {
      // AUTH_OK hanya bisa dibuat server pemegang kunci privat yang dipin.
      this.cipher = new SecurityAgent();
      this.cipher.setSessionKey(this.pendingSessionKey);
      this.pendingSessionKey = null;
    }
    if (!this.cipher) {
      throw new Error("Server mengirim data sebelum sesi aman siap.");
    }
    const decoded = this.cipher.securePacketIn(text);
    if (!decoded) {
      if (this.cipher.lastInFailure === "replay") return;
      throw new Error("Pesan server tidak bisa didekripsi.");
    }
    const message = JSON.parse(decoded);
    if (message?.type === "LANTANA_DASH_AUTH_OK") {
      this.phase = "authenticated";
      if (this.handshakeTimeout) clearTimeout(this.handshakeTimeout);
      this.handshakeTimeout = null;
      if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = setInterval(() => {
        void this.sendEncrypted({ type: "LANTANA_DASH_KEEPALIVE" }).catch(
          (error) =>
            this.callbacks.onStatus(
              `Keepalive gagal: ${error instanceof Error ? error.message : String(error)}`,
              "#f44336",
            ),
        );
      }, 10 * 60 * 1000);
    }
    this.callbacks.onSecureMessage(message);
  }
}
