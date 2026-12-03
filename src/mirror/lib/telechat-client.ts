/**
 * TeleChat client core, shared by the TeleChat GUI and the NovaTalk console
 * client: server key pinning, client-server transport encryption and sanitizing
 * of remote text. The server decrypts chat messages; this is not E2EE.
 */
import { SecurityAgent } from "@common/SecurityAgent";
import { PacketFlags } from "@common/PacketFlags";

export const DEFAULT_PORT = 2510;
export const CONFIG_DIR = "/etc/telechat";
export const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
export const HISTORY_PATH = `${CONFIG_DIR}/history.json`;
export const KNOWN_HOSTS_PATH = `${CONFIG_DIR}/known_hosts`;
export const LOBBY = "#lobby";
export const FLAG = PacketFlags.FLAG_DATA;

export interface ChatFs {
    stat(path: string): Promise<unknown>;
    readFile(path: string): Promise<string | null>;
    writeFile(path: string, content: string): Promise<unknown>;
    mkdir(path: string): Promise<unknown>;
}

export interface ChatNet {
    socket(): Promise<number>;
    bind(fd: number, port: number): Promise<unknown>;
    sendto(fd: number, addr: string, port: number, data: any, flag: PacketFlags, srcPort: number): Promise<unknown>;
    recv(fd: number): Promise<any>;
    ioctl(fd: number, cmd: number, arg: any): Promise<unknown>;
    close(fd: number): Promise<unknown>;
}

export interface KeyCheck {
    ok: boolean;
    fingerprint: string;
    /** Why the key was rejected, or a warning when it was accepted. */
    message?: string;
}

export interface Session {
    fd: number;
    localPort: number;
    fingerprint: string;
    warning?: string;
}

async function exists(fs: ChatFs, path: string): Promise<boolean> {
    try {
        return !!(await fs.stat(path));
    } catch (_) {
        return false;
    }
}

/**
 * Trust-on-first-use check of the server key (like SSH known_hosts).
 *
 * The fingerprint is computed from the public key itself: the value the server
 * sends alongside it proves nothing, because an impostor can copy it.
 */
export async function checkServerKey(
    fs: ChatFs,
    server: string,
    publicKey: string,
    claimed: string,
): Promise<KeyCheck> {
    const fingerprint = SecurityAgent.getFingerprint(publicKey);
    if (claimed !== fingerprint) {
        return { ok: false, fingerprint, message: "fingerprint does not match the server's public key" };
    }

    let known = "";
    if (await exists(fs, KNOWN_HOSTS_PATH)) {
        // An unreadable pin file must reject, not silently re-pin.
        try {
            known = (await fs.readFile(KNOWN_HOSTS_PATH)) || "";
        } catch (e: any) {
            return { ok: false, fingerprint, message: `cannot read ${KNOWN_HOSTS_PATH}: ${e?.message || e}` };
        }
    }

    const line = known.split("\n").find((l) => l.startsWith(server + " "));
    if (line) {
        return line.split(" ")[1]?.trim() === fingerprint
            ? { ok: true, fingerprint }
            : { ok: false, fingerprint, message: `the key of ${server} CHANGED (possible MITM)` };
    }

    try {
        if (!(await exists(fs, CONFIG_DIR))) await fs.mkdir(CONFIG_DIR);
        const head = known.trimEnd() ? known.trimEnd() + "\n" : "";
        if ((await fs.writeFile(KNOWN_HOSTS_PATH, `${head}${server} ${fingerprint}\n`)) === false) {
            throw new Error("write failed");
        }
    } catch (e: any) {
        return { ok: true, fingerprint, message: `server key not saved: ${e?.message || e}` };
    }
    return { ok: true, fingerprint };
}

async function waitFor(net: ChatNet, fd: number, prefix: string, timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const pkt = await net.recv(fd);
        if (pkt && typeof pkt.data === "string" && pkt.data.startsWith(prefix)) return pkt.data;
    }
    return null;
}

/** RSA handshake encrypts the client-server link; telechatd can decrypt its payloads. */
export async function openSession(
    net: ChatNet,
    fs: ChatFs,
    server: string,
    port: number,
    timeoutMs: number = 6000,
): Promise<Session> {
    const fd = await net.socket();
    if (fd < 0) throw new Error("failed to create a socket");
    const localPort = 5000 + Math.floor(Math.random() * 4000);
    try {
        if (!(await net.bind(fd, localPort))) throw new Error("failed to bind a local port");
        const send = (data: string) => net.sendto(fd, server, port, data, FLAG, localPort);

        await send("__request::key-exchange");
        const reply = await waitFor(net, fd, "__pubkey::", timeoutMs);
        if (!reply) throw new Error(`no reply from ${server}:${port}`);
        const [, publicKey, claimed] = reply.split("::");
        if (!publicKey || !claimed) throw new Error("the server did not send its public key");

        const check = await checkServerKey(fs, server, publicKey, claimed);
        if (!check.ok) throw new Error(check.message);

        const sessionKey = SecurityAgent.generateSessionKey();
        await send(`__secretkey::${SecurityAgent.encryptWithPublicKey(publicKey, sessionKey)}`);
        if (!(await waitFor(net, fd, "__status::done", timeoutMs))) throw new Error("the server rejected the key");

        // From here on the driver encrypts and decrypts this local port.
        await net.ioctl(fd, 0x1001, { port: localPort, sessionKey });
        await new Promise((r) => setTimeout(r, 200));
        return { fd, localPort, fingerprint: check.fingerprint, warning: check.message };
    } catch (e) {
        await net.close(fd);
        throw e;
    }
}

/**
 * JSON as pure ASCII. The VFS keeps one byte per character of a written string,
 * so emoji and other non-ASCII text must be stored as \uXXXX escapes.
 */
export function asciiJson(value: unknown, indent?: number): string {
    return JSON.stringify(value, null, indent).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
    );
}

/**
 * Make text from other users safe to print on a terminal: control characters
 * (including ESC) are removed, newlines survive.
 */
export function sanitize(value: unknown): string {
    return String(value ?? "")
        .replace(/\t/g, " ")
        .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}
