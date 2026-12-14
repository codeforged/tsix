import { UserLib } from "@tsix/UserLib";
import { PacketFlags } from "@common/PacketFlags";
import { SecurityAgent } from "@common/SecurityAgent";
import { TSSHProtocol, TSSHOpcode, TSSHChannel, encodeConnectRequest, parseServerHello, TSSH_V2 } from "@common/protocols/TSSHProtocol";

const USAGE =
    "Usage: tssh [-p port] [-i interface] [user@]<address> [port] [command...]\n" +
    "TSIX Secure Shell Client. With a command, run it and exit (password is still asked).\n";

/**
 * Own options end at the command: everything after it is sent verbatim, so
 * `tssh host df -h` passes `-h` to `df`.
 */
export function parseClientArgs(args: string[]) {
    let dest = "";
    let port: number | undefined;
    let iface: string | undefined;
    let help = false;
    let i = 0;
    for (; i < args.length; i++) {
        const a = args[i];
        if (a === "--help" || a === "-h") help = true;
        else if (a === "-p") port = Number(args[++i]);
        else if (a === "-i") iface = args[++i];
        else if (!dest) dest = a;
        else if (port === undefined && /^\d+$/.test(a)) port = Number(a);
        else if (iface === undefined && /^s?mqtnl\d+$/.test(a)) iface = a;
        else break;
    }
    const at = dest.lastIndexOf("@");
    return {
        help: help || !dest,
        user: at > 0 ? dest.slice(0, at) : undefined,
        host: dest.slice(at + 1),
        port: port || 24,
        iface,
        command: args.slice(i).join(" "),
    };
}

export default class TSSHClient {
    async execute(lib: UserLib, args: string[]) {
        const netstat = await lib.net.netstat();
        const defaultInterface = netstat.defaultDevice;

        const opts = parseClientArgs(args);
        if (opts.help) {
            await lib.std.print(USAGE);
            return;
        }

        const remoteAddr = opts.host;
        const remotePort = opts.port;
        const iface = opts.iface || defaultInterface;
        const quiet = opts.command !== ""; // only the command's output
        const localPort = 4000 + Math.floor(Math.random() * 1000);

        if (!quiet) lib.std.print(`[tssh] Connecting to ${remoteAddr}:${remotePort}...\n`);

        const fd = await lib.net.socket();
        await lib.net.bind(fd, localPort, iface);
        // Binfeo PER-PORT (port lokal klien), bukan global — supaya aplikasi
        // lain (ping/scanif) tetap memakai JSON v1.0 di port mereka. Binfeo =
        // protocol biner TERSANDI utk komunikasi normal (bukan OTA Binary).
        await lib.net.ioctl(fd, 0x1002, { port: localPort, protocol: "Binfeo" });

        try {
            // --- PHASE 1: HANDSHAKE ---
            const reqPkt = TSSHProtocol.pack(TSSHOpcode.HANDSHAKE_REQ, TSSHChannel.CONTROL, TSSH_V2);
            await lib.net.sendto(fd, remoteAddr, remotePort, reqPkt, PacketFlags.FLAG_DATA, localPort);

            const resp = await this.waitForOpcode(lib, fd, TSSHOpcode.HANDSHAKE_RESP, 5000);
            if (!resp) {
                lib.std.print(`[tssh] Connection failed (No handshake response).\n`);
                return;
            }

            const { nonce } = parseServerHello(resp.payload);
            if (opts.command && !nonce) {
                lib.std.print(`[tssh] The server does not support remote commands (update tsshd).\n`);
                return;
            }

            const serverPubKey = await this.acceptServerKey(lib, remoteAddr, resp.payload.toString("utf8"));
            if (!serverPubKey) return;

            // --- PHASE 2: KEY EXCHANGE ---
            const sessionKey = SecurityAgent.generateSessionKey();
            const encryptedKeyHex = SecurityAgent.encryptWithPublicKey(serverPubKey, sessionKey);

            const kexPkt = TSSHProtocol.pack(TSSHOpcode.KEY_EXCHANGE, TSSHChannel.CONTROL, encryptedKeyHex);
            await lib.net.sendto(fd, remoteAddr, remotePort, kexPkt, PacketFlags.FLAG_DATA, localPort);

            const ack = await this.waitForOpcode(lib, fd, TSSHOpcode.CONNECT_ACK, 5000);
            if (!ack) {
                lib.std.print(`[tssh] Key exchange failed.\n`);
                return;
            }

            // Enkripsi/deskripsi ditangani MANUAL oleh agent di app level
            // (per-session key), BUKAN oleh driver. tsshd melayani banyak session
            // di SATU port dengan key berbeda-beda — model security driver
            // per-port (1 key/port) tidak cukup. Jadi driver dibiarkan plain
            // (jangan upgrade ioctl 0x1001), hanya framing biner-nya pakai Binfeo.
            const agent = new SecurityAgent();
            agent.setSessionKey(nonce ? SecurityAgent.bindSessionKey(sessionKey, nonce) : sessionKey);

            // --- PHASE 3: SESSION CONNECT ---
            // The server always runs /bin/login.js; user and command only pre-fill it.
            const request = encodeConnectRequest({ user: opts.user, command: opts.command || undefined });
            const connReq = TSSHProtocol.pack(TSSHOpcode.CONNECT_REQ, TSSHChannel.CONTROL, agent.securePacketOut(request));
            await lib.net.sendto(fd, remoteAddr, remotePort, connReq, PacketFlags.FLAG_DATA, localPort);

            if (!quiet) lib.std.print(`[tssh] Session encrypted. Requesting TTY...\n`);

            // --- PHASE 4: BINARY TERMINAL BRIDGE ---
            let active = true;

            // Send Initial Window Size
            await this.sendWindowSize(lib, fd, remoteAddr, remotePort, localPort);

            // Signal Relay (SIGWINCH & SIGINT)
            await lib.shell.onSignal("SIGWINCH", async () => {
                await this.sendWindowSize(lib, fd, remoteAddr, remotePort, localPort);
            });

            await lib.shell.onSignal("SIGINT", async () => {
                const encryptedInt = agent.securePacketOut("\x03");
                const intMsg = TSSHProtocol.pack(TSSHOpcode.DATA, TSSHChannel.SHELL, encryptedInt);
                await lib.net.sendto(fd, remoteAddr, remotePort, intMsg, PacketFlags.FLAG_DATA, localPort);
            });

            await lib.std.setRawMode(true);
            // lib.std.print("\x1b[2J\x1b[H"); // Clear screen

            // Bridge Input (Keyboard -> Net)
            // getChar() sudah menunggu input secara internal (blocking, polling 50ms),
            // jadi tidak perlu sleep ekstra di sini — event-driven.
            const bridgeIn = async () => {
                while (active) {
                    const char = await lib.std.getChar();
                    if (char) {
                        let sequence = char;
                        if (char === "\x1b") {
                            const n1 = await lib.std.getChar();
                            if (n1) sequence += n1;
                            if (n1 === "[") {
                                const n2 = await lib.std.getChar();
                                if (n2) sequence += n2;
                            }
                        }
                        const encryptedSeq = agent.securePacketOut(sequence);
                        const pkt = TSSHProtocol.pack(TSSHOpcode.DATA, TSSHChannel.SHELL, encryptedSeq);
                        await lib.net.sendto(fd, remoteAddr, remotePort, pkt, PacketFlags.FLAG_DATA, localPort);
                    }
                }
            };

            // Bridge Output (Net -> Terminal)
            // net.recv() sudah event-driven (waitForData membangunkan saat data datang),
            // jadi polling 15ms redundan — dihapus.
            const bridgeOut = async () => {
                while (active) {
                    const rawPkt = await lib.net.recv(fd);
                    if (rawPkt && rawPkt.data) {
                        const pkt = TSSHProtocol.unpack(rawPkt.data);
                        if (pkt) {
                            if (pkt.opcode === TSSHOpcode.DATA) {
                                const decrypted = agent.securePacketIn(pkt.payload.toString("utf8"));
                                if (decrypted) {
                                    await lib.std.print(decrypted);
                                }
                            } else if (pkt.opcode === TSSHOpcode.EXIT) {
                                active = false;
                                return;
                            }
                            // PING/PONG (keep-alive) diabaikan di client
                        }
                    }
                }
            };

            // Keep-alive: kirim PING tiap 30 detik supaya koneksi idle tidak
            // dianggap putus oleh server (server balas PONG otomatis).
            const keepAlive = async () => {
                while (active) {
                    await new Promise((r) => setTimeout(r, 30000));
                    if (!active) break;
                    const pingPkt = TSSHProtocol.pack(TSSHOpcode.PING, TSSHChannel.CONTROL);
                    try {
                        await lib.net.sendto(fd, remoteAddr, remotePort, pingPkt, PacketFlags.FLAG_DATA, localPort);
                    } catch (_) {
                        /* koneksi mati — bridgeOut akan menangani */
                    }
                }
            };

            bridgeIn();
            keepAlive();
            await bridgeOut();

            await lib.std.setRawMode(false);
            if (!quiet) lib.std.print("\n[tssh] Connection closed.\n");
        } catch (e: any) {
            await lib.std.setRawMode(false);
            lib.std.print(`\n[tssh] Error: ${e.message}\n`);
        }
    }

    private async sendWindowSize(lib: UserLib, fd: number, rAddr: string, rPort: number, lPort: number) {
        const rows = parseInt((await lib.shell.getenv("LINES")) || "24");
        const cols = parseInt((await lib.shell.getenv("COLUMNS")) || "80");
        const buf = Buffer.alloc(4);
        buf.writeUInt16BE(rows, 0);
        buf.writeUInt16BE(cols, 2);

        const pkt = TSSHProtocol.pack(TSSHOpcode.RESIZE, TSSHChannel.CONTROL, buf);
        await lib.net.sendto(fd, rAddr, rPort, pkt, PacketFlags.FLAG_DATA, lPort);
    }

    private async waitForOpcode(lib: UserLib, fd: number, expectedOpcode: TSSHOpcode, timeout: number) {
        const start = Date.now();
        while (Date.now() - start < timeout) {
            const raw = await lib.net.recv(fd);
            if (raw && raw.data) {
                const pkt = TSSHProtocol.unpack(raw.data);
                if (pkt && pkt.opcode === expectedOpcode) return pkt;
            }
            await new Promise((r) => setTimeout(r, 50));
        }
        return null;
    }

    /**
     * acceptServerKey(): ambil public key dari HANDSHAKE_RESP (`<pubKey>::<fp>`)
     * dan periksa terhadap known_hosts. Mengembalikan public key yang boleh
     * dipakai untuk key exchange, atau null jika koneksi harus dibatalkan.
     *
     * Fingerprint SELALU dihitung client dari public key itu sendiri. Field
     * `<fp>` kiriman server hanya pemeriksaan konsistensi: kalau tidak cocok
     * dengan hasil hitung, respons ditolak.
     */
    private async acceptServerKey(lib: UserLib, host: string, payload: string): Promise<string | null> {
        const { publicKey: serverPubKey, fingerprint: claimedFp } = parseServerHello(payload);
        if (!serverPubKey.includes("PUBLIC KEY")) {
            lib.std.print(`[tssh] Security Error: Invalid server public key.\n`);
            return null;
        }
        if (claimedFp && !SecurityAgent.verifyPinnedKey(serverPubKey, claimedFp)) {
            lib.std.print(`[tssh] Security Error: Server fingerprint mismatch (public key does not match). Aborting.\n`);
            return null;
        }
        const verified = await this.verifyHost(lib, host, serverPubKey);
        return verified ? serverPubKey : null;
    }

    private async verifyHost(lib: UserLib, host: string, serverPubKey: string): Promise<boolean> {
        const fingerprint = SecurityAgent.publicKeyFingerprint(serverPubKey);
        const home = (await lib.shell.getenv("HOME")) || "/root";
        const knownHostsPath = `${home}/.ssh/known_hosts`;
        let content = "";
        try {
            content = (await lib.fs.readFile(knownHostsPath)) || "";
        } catch (_) {}

        const lines = content.split("\n").filter((l) => l.trim());
        const entry = lines.find((l) => l.startsWith(`${host} `));

        if (entry) {
            const knownFp = entry.split(" ")[1];
            if (!SecurityAgent.verifyPinnedKey(serverPubKey, knownFp)) {
                lib.std.print("\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n");
                lib.std.print("@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!   @\n");
                lib.std.print("@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n");
                lib.std.print("Host identity mismatch! Aborting connection.\n");
                return false;
            }
            return true;
        }

        lib.std.print(`\nThe authenticity of host '${host}' can't be established.\n`);
        lib.std.print(`SHA256 fingerprint is ${fingerprint.substring(0, 16)}...\n`);
        lib.std.print("Are you sure you want to continue connecting (yes/no)? ");

        const answer = await lib.std.readLine();
        if (answer?.trim().toLowerCase() !== "yes") return false;

        try {
            await lib.fs.mkdir(`${home}/.ssh`);
        } catch (_) {}
        await lib.fs.writeFile(knownHostsPath, content + (content ? "\n" : "") + `${host} ${fingerprint}\n`);
        return true;
    }
}
