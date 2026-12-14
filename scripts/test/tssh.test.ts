import { describe, it, expect, vi, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Broker tiruan: driver kernel (server) memakai mqtt.connect() tiruan ini.
const bus: Array<{ topics: Set<string>; deliver: (t: string, p: Buffer) => void }> = [];
function endpoint() {
    const e = { topics: new Set<string>(), deliver: (_t: string, _p: Buffer) => undefined as void };
    bus.push(e);
    return {
        connected: true,
        subscribe: (t: string) => e.topics.add(t),
        publish: (t: string, p: Buffer, _o?: any, cb?: () => void) => {
            for (const other of bus) if (other.topics.has(t)) queueMicrotask(() => other.deliver(t, Buffer.from(p)));
            cb?.();
        },
        on: (ev: string, cb: any) => {
            if (ev === "message") e.deliver = cb;
            if (ev === "connect") queueMicrotask(cb);
        },
    };
}
vi.mock("mqtt", () => ({ connect: vi.fn(() => endpoint()) }));

import { SimpleMQTNLDriver } from "../../src/kernel/devices/SimpleMQTNLDriver";
import { SecurityAgent } from "../../src/common/SecurityAgent";
import { TSSHProtocol, TSSHOpcode, TSSHChannel } from "../../src/common/protocols/TSSHProtocol";
import { TsshLink, TsshSession, parseArgs } from "../tssh";

const SECRET = Buffer.alloc(32, 7);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tssh-"));
afterEach(() => (bus.length = 0));

/** Meniru tsshd di atas driver kernel asli (framing dan urutan yang sama). */
function server() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "pkcs1", format: "pem" },
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const drv = new SimpleMQTNLDriver("smqtnl0", "mqtt://x", "server", {}, {
        networkSecret: SECRET,
        stateFile: path.join(dir, `${Math.random()}.json`),
    });
    drv.init({ syslog: () => undefined } as any);
    drv.ioctl(0x1002, { port: 24, protocol: "Binfeo" });
    const agent = new SecurityAgent();
    const input: string[] = [];
    const sizes: number[][] = [];
    let reply = (_op: TSSHOpcode, _payload: Buffer | string = "") => undefined as unknown;
    drv.registerHandler(24, (m) => {
        const pkt = TSSHProtocol.unpack(m.data)!;
        reply = (op, payload = "") => drv.send(m.src, m.port, TSSHProtocol.pack(op, TSSHChannel.CONTROL, payload), 0, 24);
        if (pkt.opcode === TSSHOpcode.HANDSHAKE_REQ) {
            reply(TSSHOpcode.HANDSHAKE_RESP, `${publicKey}::${SecurityAgent.publicKeyFingerprint(publicKey)}`);
        } else if (pkt.opcode === TSSHOpcode.KEY_EXCHANGE) {
            agent.setSessionKey(SecurityAgent.decryptWithPrivateKey(privateKey, pkt.payload.toString()));
            reply(TSSHOpcode.CONNECT_ACK, "OK");
        } else if (pkt.opcode === TSSHOpcode.CONNECT_REQ) {
            reply(TSSHOpcode.DATA, agent.securePacketOut("login: " + "x".repeat(9000)));
        } else if (pkt.opcode === TSSHOpcode.DATA) {
            input.push(agent.securePacketIn(pkt.payload.toString()));
        } else if (pkt.opcode === TSSHOpcode.RESIZE) {
            sizes.push([pkt.payload.readUInt16BE(0), pkt.payload.readUInt16BE(2)]);
        }
    });
    return { input, sizes, publicKey, exit: () => reply(TSSHOpcode.EXIT) };
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("scripts/tssh", () => {
    it("handshake, output terfragmentasi, input panjang, resize, dan exit", async () => {
        const srv = server();
        let out = "";
        let closed = "";
        let seenKey = "";
        const t = endpoint();
        const link = new TsshLink(t as any, SECRET, "tssh-uji", "server", 24);
        const session = new TsshSession(link, {
            verifyHost: async (k) => ((seenKey = k), true),
            output: (s) => (out += s),
            closed: (r) => (closed = r),
        });
        await session.connect(40, 200);
        await settle();
        expect(seenKey).toBe(srv.publicKey);
        expect(out).toBe("login: " + "x".repeat(9000));
        expect(srv.sizes).toEqual([[40, 200]]);

        session.input("ls\r");
        session.input("é".repeat(5000));
        await settle();
        expect(srv.input.join("")).toBe("ls\r" + "é".repeat(5000));

        srv.exit();
        await settle();
        expect(closed).toBe("session ended");
    });

    it("host key ditolak = tidak ada key exchange; join code lain = tidak ada jawaban", async () => {
        server();
        const io = { verifyHost: async () => false, output: () => undefined, closed: () => undefined };
        const a = new TsshLink(endpoint() as any, SECRET, "tssh-a", "server", 24);
        await expect(new TsshSession(a, io).connect(24, 80)).rejects.toThrow("host key not accepted");
        const b = new TsshLink(endpoint() as any, Buffer.alloc(32, 9), "tssh-b", "server", 24);
        await expect(new TsshSession(b, io, 30).connect(24, 80)).rejects.toThrow("no handshake response");
    });

    it("parseArgs", () => {
        expect(parseArgs(["tsix", "24", "--broker", "mqtt://b", "--save"])).toEqual({
            rest: ["tsix", "24"],
            opts: { broker: "mqtt://b", save: "1" },
            command: "",
        });
        // Everything after the destination (and port) belongs to the command.
        expect(parseArgs(["--save", "root@tsix", "24", "df", "-h", "--x"])).toEqual({
            rest: ["root@tsix", "24"],
            opts: { save: "1" },
            command: "df -h --x",
        });
        expect(() => parseArgs(["tsix", "--code", "x"])).toThrow("unknown option");
    });
});
