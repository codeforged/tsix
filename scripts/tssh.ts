/**
 * tssh — dumb terminal untuk tsshd, dijalankan langsung di Node (tanpa TSIX).
 *
 *   npm run tssh -- <node> [port] --broker mqtt://host:1883 --code-file kode.txt --save
 *   npm run tssh -- <node>                    # setelah --save
 *   npm run tssh -- root@<node> 'ls ~/'       # satu perintah lalu keluar
 *
 * Hanya MQTNL2. Login dan shell sepenuhnya urusan server (/bin/login).
 * Protokol dan kripto diambil dari src/common, sama dengan yang dipakai TSIX.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";
import * as mqtt from "mqtt";
import { deriveNetwork, senderKey, decodeJoinCode } from "../src/common/mqtnl2/Mqtnl2Keys";
import { Fmt, FrameType, isValidAddress, openFrame, sealFrame, unicastTopic, Mqtnl2Header } from "../src/common/mqtnl2/Mqtnl2Frame";
import { ReplayWindow } from "../src/common/mqtnl2/ReplayWindow";
import { SecurityAgent } from "../src/common/SecurityAgent";
import { TSSHProtocol, TSSHOpcode, TSSHChannel, TSSHPacket, TSSHConnectRequest, encodeConnectRequest, parseServerHello, TSSH_V2 } from "../src/common/protocols/TSSHProtocol";

/** Sama dengan driver kernel: frame tetap di bawah buffer MQTT ESP. */
const FRAGMENT = 5120;
/** Karakter per paket DATA; panjang payload TSSH hanya 16 bit. */
const INPUT_CHUNK = 4096;

/** Bagian klien MQTT yang dipakai (supaya bisa diganti broker tiruan di uji). */
export interface Transport {
    subscribe(topic: string): unknown;
    publish(topic: string, payload: Buffer): unknown;
    on(event: "message", cb: (topic: string, payload: Buffer) => void): unknown;
}

/** Satu "socket" MQTNL2: satu alamat, satu port lokal, satu lawan bicara. */
export class TsshLink {
    private readonly net;
    private readonly key: Buffer;
    private readonly instanceId = crypto.randomBytes(4).readUInt32LE(0);
    // Berbasis waktu: nonce tidak terulang walau --name tetap dan instanceId bertabrakan.
    private counter = BigInt(Date.now()) << 20n;
    private readonly replay = new ReplayWindow();
    private readonly peerKey: Buffer;
    private readonly parts = new Map<string, Map<number, Buffer>>();
    onPacket: (pkt: TSSHPacket) => void = () => undefined;

    constructor(
        private readonly transport: Transport,
        secret: Buffer,
        readonly address: string,
        readonly peer: string,
        private readonly peerPort: number,
        private readonly localPort = 4000 + crypto.randomInt(1000),
    ) {
        this.net = deriveNetwork(secret);
        this.key = senderKey(this.net.networkKey, address);
        this.peerKey = senderKey(this.net.networkKey, peer);
        transport.on("message", (topic, raw) => this.receive(topic, raw));
        transport.subscribe(unicastTopic(this.net.networkIdText, address));
    }

    send(opcode: TSSHOpcode, channel: TSSHChannel, payload?: Buffer | string): void {
        const body = TSSHProtocol.pack(opcode, channel, payload);
        const topic = unicastTopic(this.net.networkIdText, this.peer);
        const fragCount = Math.ceil(body.length / FRAGMENT);
        for (let i = 0; i < fragCount; i++) {
            const header: Mqtnl2Header = {
                type: FrameType.DATA,
                fmt: Fmt.BYTES,
                flags: 0,
                instanceId: this.instanceId,
                counter: this.counter++,
                src: this.address,
                dst: this.peer,
                srcPort: this.localPort,
                dstPort: this.peerPort,
                fragCount,
                fragIndex: i,
                totalSize: body.length,
            };
            const chunk = body.subarray(i * FRAGMENT, (i + 1) * FRAGMENT);
            this.transport.publish(topic, sealFrame({ header, payload: chunk }, this.key, topic));
        }
    }

    private receive(topic: string, raw: Buffer): void {
        // Hanya frame dari node tujuan: pengirim lain langsung gagal AEAD.
        const r = openFrame(raw, topic, () => this.peerKey);
        if (!r.ok) return;
        const h = r.frame.header;
        if (h.src !== this.peer || h.dst !== this.address || h.dstPort !== this.localPort) return;
        const replayKey = `${h.src}|${h.instanceId}`;
        if (!this.replay.check(replayKey, h.counter)) return;
        this.replay.accept(replayKey, h.counter);

        let body = r.frame.payload;
        if (h.fragCount > 1) {
            const key = `${replayKey}|${h.totalSize}|${h.fragCount}`;
            const parts = this.parts.get(key) ?? new Map<number, Buffer>();
            this.parts.set(key, parts.set(h.fragIndex, body));
            if (parts.size < h.fragCount) return;
            this.parts.delete(key);
            body = Buffer.concat([...parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]));
        }
        const pkt = TSSHProtocol.unpack(body);
        if (pkt) this.onPacket(pkt);
    }
}

export interface SessionIo {
    /** true = pakai public key ini (periksa known_hosts / tanya pemakai). */
    verifyHost(publicKey: string): Promise<boolean>;
    output(text: string): void;
    closed(reason: string): void;
}

export class TsshSession {
    private readonly agent = new SecurityAgent();
    private waiting: { opcode: TSSHOpcode; done: (p: TSSHPacket | null) => void } | null = null;
    private active = false;
    private lastSeen = Date.now();

    constructor(
        private readonly link: TsshLink,
        private readonly io: SessionIo,
        private readonly timeoutMs = 3000,
        private readonly request: TSSHConnectRequest = {},
    ) {
        link.onPacket = (pkt) => this.handle(pkt);
    }

    async connect(rows: number, cols: number): Promise<void> {
        let hello: TSSHPacket | null = null;
        // QoS 0: ulangi hello (server mengganti sesi yang masih pending).
        for (let i = 0; i < 3 && !hello; i++) {
            this.link.send(TSSHOpcode.HANDSHAKE_REQ, TSSHChannel.CONTROL, TSSH_V2);
            hello = await this.wait(TSSHOpcode.HANDSHAKE_RESP);
        }
        if (!hello) throw new Error("no handshake response (is tsshd running? same network? firewall?)");

        const { publicKey, fingerprint: claimed, nonce } = parseServerHello(hello.payload);
        if (!publicKey.includes("PUBLIC KEY")) throw new Error("invalid server public key");
        if (claimed && !SecurityAgent.verifyPinnedKey(publicKey, claimed)) {
            throw new Error("server fingerprint does not match its public key");
        }
        if (this.request.command && !nonce) {
            throw new Error("the server does not support remote commands (update tsshd)");
        }
        if (!(await this.io.verifyHost(publicKey))) throw new Error("host key not accepted");

        const sessionKey = SecurityAgent.generateSessionKey();
        this.link.send(TSSHOpcode.KEY_EXCHANGE, TSSHChannel.CONTROL, SecurityAgent.encryptWithPublicKey(publicKey, sessionKey));
        if (!(await this.wait(TSSHOpcode.CONNECT_ACK))) throw new Error("key exchange failed");
        this.agent.setSessionKey(nonce ? SecurityAgent.bindSessionKey(sessionKey, nonce) : sessionKey);

        this.active = true;
        this.lastSeen = Date.now();
        this.link.send(TSSHOpcode.CONNECT_REQ, TSSHChannel.CONTROL, this.agent.securePacketOut(encodeConnectRequest(this.request)));
        this.resize(rows, cols);
    }

    input(text: string): void {
        if (!this.active) return;
        const chars = Array.from(text); // jangan membelah pasangan surrogate
        for (let i = 0; i < chars.length; i += INPUT_CHUNK) {
            const part = chars.slice(i, i + INPUT_CHUNK).join("");
            this.link.send(TSSHOpcode.DATA, TSSHChannel.SHELL, this.agent.securePacketOut(part));
        }
    }

    resize(rows: number, cols: number): void {
        if (!this.active) return;
        const buf = Buffer.alloc(4);
        buf.writeUInt16BE(rows, 0);
        buf.writeUInt16BE(cols, 2);
        this.link.send(TSSHOpcode.RESIZE, TSSHChannel.CONTROL, buf);
    }

    /** Panggil berkala: kirim PING dan tutup sesi kalau server lama diam. */
    keepAlive(): void {
        if (!this.active) return;
        if (Date.now() - this.lastSeen > 100_000) return this.close("server not responding");
        this.link.send(TSSHOpcode.PING, TSSHChannel.CONTROL);
    }

    close(reason = "closed by client"): void {
        if (!this.active) return;
        this.link.send(TSSHOpcode.EXIT, TSSHChannel.CONTROL);
        this.active = false;
        this.io.closed(reason);
    }

    private wait(opcode: TSSHOpcode): Promise<TSSHPacket | null> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => done(null), this.timeoutMs);
            const done = (p: TSSHPacket | null) => {
                clearTimeout(timer);
                this.waiting = null;
                resolve(p);
            };
            this.waiting = { opcode, done };
        });
    }

    private handle(pkt: TSSHPacket): void {
        this.lastSeen = Date.now();
        if (this.waiting?.opcode === pkt.opcode) return this.waiting.done(pkt);
        if (!this.active) return;
        if (pkt.opcode === TSSHOpcode.DATA) {
            const text = this.agent.securePacketIn(pkt.payload.toString("utf8"));
            if (text) this.io.output(text);
        } else if (pkt.opcode === TSSHOpcode.EXIT) {
            this.active = false;
            this.io.closed("session ended");
        }
    }
}

// ─────────────────────────────── CLI ───────────────────────────────

const USAGE = `Usage: tssh [options] [user@]<node> [port] [command...]
With a command, run it and exit (the password is still asked). Put options
before the command, and quote it so your own shell does not expand it.
  --broker <url>       mqtt://host:1883 or mqtts://host:8883
  --code-file <path>   file containing the join code (tsixnet2-...)
  --username <u>       broker login (password: env TSSH_BROKER_PASSWORD)
  --ca <path>          CA certificate for mqtts
  --name <address>     this client's address (default: random)
  --save               remember broker, code, username and CA
The join code may also be given in env TSIX_NETWORK_CODE.
Settings and known_hosts are kept in ~/.tssh/. Quit with Enter then ~.
`;

interface Saved {
    broker?: string;
    code?: string;
    username?: string;
    password?: string;
    ca?: string;
}

const HOME = path.join(os.homedir(), ".tssh");

function writePrivate(file: string, content: string): void {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
    try {
        fs.chmodSync(file, 0o600);
    } catch {
        /* Windows */
    }
}

function readText(file: string): string {
    try {
        return fs.readFileSync(file, "utf8");
    } catch (e: any) {
        if (e.code === "ENOENT") return "";
        throw e;
    }
}

function ask(question: string): Promise<string> {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) =>
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer.trim());
        }),
    );
}

async function verifyKnownHost(host: string, publicKey: string): Promise<boolean> {
    const file = path.join(HOME, "known_hosts");
    const fingerprint = SecurityAgent.publicKeyFingerprint(publicKey);
    const content = readText(file);
    const entry = content.split("\n").find((l) => l.startsWith(`${host} `));
    if (entry) {
        if (SecurityAgent.verifyPinnedKey(publicKey, entry.split(" ")[1])) return true;
        console.error(`\nWARNING: HOST KEY OF '${host}' HAS CHANGED!\nGot ${fingerprint}\nIf this is expected, remove its line from ${file}.`);
        return false;
    }
    console.log(`The authenticity of host '${host}' can't be established.\nSHA256 fingerprint: ${fingerprint}`);
    if ((await ask("Are you sure you want to continue connecting (yes/no)? ")).toLowerCase() !== "yes") return false;
    writePrivate(file, content + (content && !content.endsWith("\n") ? "\n" : "") + `${host} ${fingerprint}\n`);
    return true;
}

export function parseArgs(argv: string[]): { rest: string[]; opts: Record<string, string>; command: string } {
    let command = "";
    const rest: string[] = [];
    const opts: Record<string, string> = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--save" || a === "--help" || a === "-h") opts[a.replace(/^-+/, "")] = "1";
        else if (a.startsWith("--")) {
            if (!["--broker", "--code-file", "--username", "--ca", "--name"].includes(a)) throw new Error(`unknown option ${a}`);
            if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
            opts[a.slice(2)] = argv[++i];
        } else if (rest.length === 0 || (rest.length === 1 && /^\d+$/.test(a))) rest.push(a);
        else {
            command = argv.slice(i).join(" "); // verbatim from here on
            break;
        }
    }
    return { rest, opts, command };
}

async function main(): Promise<void> {
    const { rest, opts, command } = parseArgs(process.argv.slice(2));
    if (opts.help || opts.h || rest.length < 1) return void process.stdout.write(USAGE);

    const configFile = path.join(HOME, "config.json");
    const saved: Saved = JSON.parse(readText(configFile) || "{}");
    const codeText = opts["code-file"] ? readText(opts["code-file"]) : process.env.TSIX_NETWORK_CODE || saved.code;
    const config: Saved = {
        broker: opts.broker ?? saved.broker,
        code: codeText?.trim(),
        username: opts.username ?? saved.username,
        password: process.env.TSSH_BROKER_PASSWORD ?? saved.password,
        ca: opts.ca ? path.resolve(opts.ca) : saved.ca,
    };
    if (!config.broker) throw new Error("no broker: use --broker mqtt://host:1883");
    if (!config.code) throw new Error("no join code: use --code-file or env TSIX_NETWORK_CODE ('sudo tsix-net show' on a node)");
    const decoded = decodeJoinCode(config.code);
    if ("error" in decoded) throw new Error(decoded.error);

    const at = rest[0].lastIndexOf("@");
    const user = at > 0 ? rest[0].slice(0, at) : undefined;
    const host = rest[0].slice(at + 1);
    const quiet = command !== ""; // only the command's output
    const port = Number(rest[1] ?? 24);
    const name = opts.name ?? `tssh-${crypto.randomBytes(4).toString("hex")}`;
    if (!isValidAddress(host)) throw new Error(`invalid node address: ${host}`);
    if (!isValidAddress(name)) throw new Error(`invalid client address: ${name}`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${rest[1]}`);
    if (opts.save) writePrivate(configFile, JSON.stringify(config, null, 2) + "\n");

    if (!quiet) console.log(`[tssh] Connecting to ${host}:${port} as ${name}...`);
    const client = await mqtt.connectAsync(config.broker, {
        username: config.username,
        password: config.password,
        ca: config.ca ? fs.readFileSync(config.ca) : undefined,
    });
    client.on("error", (e) => process.stderr.write(`\r\n[tssh] broker: ${e.message}\r\n`));

    const tty = process.stdin.isTTY;
    const size = () => [process.stdout.rows || 24, process.stdout.columns || 80] as const;
    let timer: NodeJS.Timeout | undefined;
    const finish = (reason: string, code = 0) => {
        if (timer) clearInterval(timer);
        if (tty) process.stdin.setRawMode(false);
        if (!quiet || reason !== "session ended") process.stdout.write(`\r\n[tssh] Connection closed (${reason}).\r\n`);
        client.end(false, {}, () => process.exit(code));
    };

    const link = new TsshLink(
        {
            subscribe: (t) => client.subscribe(t),
            publish: (t, p) => client.publish(t, p, { qos: 0, retain: false }),
            on: (e, cb) => client.on(e, cb),
        },
        decoded.secret,
        name,
        host,
        port,
    );
    const session = new TsshSession(link, {
        verifyHost: (key) => verifyKnownHost(host, key),
        output: (text) => process.stdout.write(text),
        closed: (reason) => finish(reason),
    }, undefined, { user, command: command || undefined });

    try {
        await session.connect(...size());
    } catch (e: any) {
        return finish(e.message, 1);
    }

    if (tty) process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    let lineStart = true;
    let tilde = false;
    process.stdin.on("data", (data) => {
        let text = String(data);
        if (tilde) {
            if (text === ".") return session.close();
            text = text === "~" ? "~" : "~" + text;
            tilde = false;
        } else if (lineStart && text === "~") {
            tilde = true;
            return;
        }
        lineStart = text.endsWith("\r");
        session.input(text);
    });
    process.stdin.resume();
    process.stdout.on("resize", () => session.resize(...size()));
    process.on("SIGTERM", () => session.close("terminated"));
    timer = setInterval(() => session.keepAlive(), 30_000);
}

if (require.main === module) {
    main().catch((e) => {
        console.error(`tssh: ${e.message}`);
        process.exit(1);
    });
}
