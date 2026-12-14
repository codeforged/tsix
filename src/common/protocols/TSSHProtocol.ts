export enum TSSHOpcode {
    HANDSHAKE_REQ  = 0x01, // Client hello (payload "v2" dari klien v2)
    HANDSHAKE_RESP = 0x02, // Server PubKey & Fingerprint
    KEY_EXCHANGE    = 0x03, // Client Encrypted SessionKey
    CONNECT_REQ    = 0x04, // Request TTY (server selalu menjalankan /bin/login.js; payload hanya v2, lihat TSSHConnectRequest)
    CONNECT_ACK    = 0x05, // Connection Accepted
    DATA           = 0x06, // Terminal I/O Stream
    RESIZE         = 0x07, // Window Resize (SIGWINCH)
    EXIT           = 0x08, // Graceful Exit
    PING           = 0x09  // Keep-alive Heartbeat
}

export enum TSSHChannel {
    CONTROL = 0x00, // Signals, Resize, Ping
    SHELL   = 0x01  // Terminal I/O Stream
}

export interface TSSHPacket {
    opcode: TSSHOpcode;
    channel: TSSHChannel;
    payload: Buffer;
}

export class TSSHProtocol {
    /**
     * Resurrect Buffer from IPC/MQTNL Kernel variations
     */
    static normalizeBuffer(raw: any): Buffer {
        if (!raw) return Buffer.alloc(0);
        if (Buffer.isBuffer(raw)) return raw;
        if (raw.type === "Buffer" && Array.isArray(raw.data)) return Buffer.from(raw.data);
        // Handle numbered-object decomposed buffers {"0":85,"1":0,...}
        if (typeof raw === "object" && typeof raw[0] === "number") {
            return Buffer.from(Object.values(raw) as number[]);
        }
        if (typeof raw === "string") {
            // Coba parse JSON dulu (buffer yang ter-stringify via loopback/JSON protocol)
            try {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.type === "Buffer" && Array.isArray(parsed.data)) {
                    return Buffer.from(parsed.data);
                }
                if (parsed && typeof parsed === "object" && typeof parsed[0] === "number") {
                    return Buffer.from(Object.values(parsed) as number[]);
                }
            } catch (_) {}
            return Buffer.from(raw, "binary");
        }
        return Buffer.alloc(0);
    }

    /**
     * Encode packet: [OPCODE: 1B] [CHANNEL: 1B] [LENGTH: 2B BE] [PAYLOAD: NB]
     */
    static pack(opcode: TSSHOpcode, channel: TSSHChannel, payload: Buffer | string = Buffer.alloc(0)): Buffer {
        const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
        const header = Buffer.alloc(4);

        header.writeUInt8(opcode, 0);
        header.writeUInt8(channel, 1);
        header.writeUInt16BE(body.length, 2);

        return Buffer.concat([header, body]);
    }

    /**
     * Decode packet from binary stream
     */
    static unpack(data: any): TSSHPacket | null {
        const buf = this.normalizeBuffer(data);
        if (buf.length < 4) return null; 

        const opcode = buf.readUInt8(0) as TSSHOpcode;
        const channel = buf.readUInt8(1) as TSSHChannel;
        const length = buf.readUInt16BE(2);

        if (buf.length < 4 + length) return null;

        const payload = buf.subarray(4, 4 + length);
        return { opcode, channel, payload };
    }
}

/**
 * Protocol versions, negotiated by the client's first packet:
 *   - v2 client: HANDSHAKE_REQ payload "v2". A v2 server appends "::v2:<nonce>"
 *     to HANDSHAKE_RESP and both sides bind the session key to that nonce.
 *   - v1 client: empty payload. It gets the old reply, byte for byte.
 *   - v1 server: ignores the payload, so a v2 client sees no nonce and uses v1.
 */
export const TSSH_V2 = "v2";

export interface TSSHServerHello {
    publicKey: string;
    fingerprint: string;
    /** "" = the server speaks v1. */
    nonce: string;
}

export function parseServerHello(payload: Buffer | string): TSSHServerHello {
    const [publicKey, fingerprint = "", version = ""] = payload.toString().split("::");
    const nonce = version.startsWith(`${TSSH_V2}:`) ? version.slice(TSSH_V2.length + 1) : "";
    return { publicKey, fingerprint: fingerprint.trim(), nonce };
}

/**
 * Optional CONNECT_REQ payload (JSON), v2 sessions only. Both fields only
 * pre-fill /bin/login: the password is still asked, and `command` runs after
 * privileges are dropped.
 */
export interface TSSHConnectRequest {
    user?: string;
    command?: string;
}

const CONNECT_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const CONNECT_COMMAND_MAX = 4096;

export function encodeConnectRequest(req: TSSHConnectRequest): string {
    return req.user || req.command ? JSON.stringify(req) : "";
}

/** Invalid input or fields are dropped, which leaves a normal login session. */
export function decodeConnectRequest(text: string | null | undefined): TSSHConnectRequest {
    let data: any;
    try {
        data = JSON.parse(text || "{}");
    } catch {
        return {};
    }
    const req: TSSHConnectRequest = {};
    if (typeof data?.user === "string" && CONNECT_USER.test(data.user)) req.user = data.user;
    if (typeof data?.command === "string" && data.command && data.command.length <= CONNECT_COMMAND_MAX) {
        req.command = data.command;
    }
    return req;
}
