import { describe, it, expect, vi, beforeAll } from "vitest";
import { SecurityAgent } from "@common/SecurityAgent";
import { TSSHProtocol, TSSHOpcode, TSSHChannel, TSSH_V2 } from "@common/protocols/TSSHProtocol";
import TSSHDaemon from "./tsshd";

/**
 * tsshd — CONNECT_REQ selalu berakhir di /bin/login.js.
 *
 * Mode perintah langsung (`tssh -c`) dihapus: daemon berjalan sebagai root,
 * jadi apa pun yang di-spawn tanpa lewat login ikut berjalan sebagai root.
 * Payload hanya mengisi argumen login; autentikasi selalu dilakukan oleh login.
 */

let keys: { publicKey: string; privateKey: string };

beforeAll(() => {
    keys = SecurityAgent.generateKeyPair();
});

function makeLib() {
    return {
        net: { sendto: vi.fn(async () => undefined) },
        pty: {
            alloc: vi.fn(async () => ({ id: 7 })),
            free: vi.fn(async () => undefined),
        },
        shell: { exec: vi.fn(async () => ({ pid: 42 })) },
        std: { print: vi.fn(), log: vi.fn(async () => undefined) },
    } as any;
}

function makeDaemon() {
    const d = new TSSHDaemon() as any;
    d.publicKey = keys.publicKey;
    d.privateKey = keys.privateKey;
    d.fingerprint = SecurityAgent.getFingerprint(keys.publicKey);
    // Bridge I/O shell <-> jaringan tidak diuji di sini.
    d.startBridges = vi.fn();
    return d;
}

/** Jalankan HANDSHAKE_REQ → KEY_EXCHANGE → CONNECT_REQ(payload) dari satu klien. */
async function connectWith(command: string, { v2 = false, kex = true } = {}) {
    const lib = makeLib();
    const d = makeDaemon();
    const raw = { src: "client", port: 4500, localPort: 24 };
    const sid = `${raw.src}:${raw.port}`;
    const send = async (opcode: TSSHOpcode, payload?: any) => {
        const pkt = TSSHProtocol.unpack(TSSHProtocol.pack(opcode, TSSHChannel.CONTROL, payload));
        await d.handlePacket(lib, 3, sid, raw, pkt);
    };

    await send(TSSHOpcode.HANDSHAKE_REQ, v2 ? TSSH_V2 : undefined);

    const sessionKey = SecurityAgent.generateSessionKey();
    const agent = new SecurityAgent();
    let kexPayload = "";
    if (kex) {
        kexPayload = SecurityAgent.encryptWithPublicKey(keys.publicKey, sessionKey);
        await send(TSSHOpcode.KEY_EXCHANGE, kexPayload);
        const { nonce } = d.sessions.get(sid);
        agent.setSessionKey(nonce ? SecurityAgent.bindSessionKey(sessionKey, nonce) : sessionKey);
    }
    const connect = agent.securePacketOut(command);
    await send(TSSHOpcode.CONNECT_REQ, connect);

    return { lib, d, sid, send, kexPayload, connect };
}

describe("tsshd CONNECT_REQ with user and command", () => {
    const request = (extra: object) => JSON.stringify(extra);

    it("v2: hands both to login and never spawns the command itself", async () => {
        const { lib } = await connectWith(request({ user: "alice", command: "ls ~/" }), { v2: true });
        expect(lib.shell.exec).toHaveBeenCalledTimes(1);
        const [path, args] = lib.shell.exec.mock.calls[0];
        expect(path).toBe("/bin/login.js");
        expect(args).toEqual(["--remote", "--command", "ls ~/", "alice"]);
    });

    it("v2: drops a user name that looks like an option", async () => {
        const { lib } = await connectWith(request({ user: "--verify" }), { v2: true });
        expect(lib.shell.exec.mock.calls[0][1]).toEqual(["--remote"]);
    });

    it("v1: ignores the payload", async () => {
        const { lib } = await connectWith(request({ command: "reboot" }));
        expect(lib.shell.exec.mock.calls[0][1]).toEqual(["--remote"]);
    });

    it("v2: a recorded key exchange and request do nothing in a new session", async () => {
        const first = await connectWith(request({ command: "reboot" }), { v2: true });
        for (const v2 of [true, false]) {
            first.d.sessions.clear();
            first.lib.shell.exec.mockClear();
            await first.send(TSSHOpcode.HANDSHAKE_REQ, v2 ? TSSH_V2 : undefined);
            await first.send(TSSHOpcode.KEY_EXCHANGE, first.kexPayload);
            await first.send(TSSHOpcode.CONNECT_REQ, first.connect);
            expect(first.lib.shell.exec).not.toHaveBeenCalled();
        }
    });

    it("ignores a plaintext CONNECT_REQ sent without a key exchange", async () => {
        const { lib } = await connectWith(request({ command: "reboot" }), { kex: false });
        expect(lib.shell.exec).not.toHaveBeenCalled();
    });

    it("v2: a retried hello keeps the same nonce", async () => {
        const lib = makeLib();
        const d = makeDaemon();
        const hello = TSSHProtocol.unpack(TSSHProtocol.pack(TSSHOpcode.HANDSHAKE_REQ, TSSHChannel.CONTROL, TSSH_V2));
        const raw = { src: "client", port: 4500, localPort: 24 };
        await d.handlePacket(lib, 3, "client:4500", raw, hello);
        const { nonce } = d.sessions.get("client:4500");
        await d.handlePacket(lib, 3, "client:4500", raw, hello);
        expect(d.sessions.get("client:4500").nonce).toBe(nonce);
    });

    it("--require-v2 ignores a v1 hello", async () => {
        const lib = makeLib();
        const d = makeDaemon();
        d.requireV2 = true;
        const hello = TSSHProtocol.unpack(TSSHProtocol.pack(TSSHOpcode.HANDSHAKE_REQ, TSSHChannel.CONTROL));
        await d.handlePacket(lib, 3, "client:4500", { src: "client", port: 4500, localPort: 24 }, hello);
        expect(d.sessions.size).toBe(0);
        expect(lib.net.sendto).not.toHaveBeenCalled();
    });
});

describe("tsshd CONNECT_REQ", () => {
    it("payload kosong → spawn /bin/login.js di PTY sesi", async () => {
        const { lib, d, sid } = await connectWith("");
        expect(lib.shell.exec).toHaveBeenCalledTimes(1);
        const call = lib.shell.exec.mock.calls[0];
        expect(call[0]).toBe("/bin/login.js");
        expect(call[1]).toEqual(["--remote"]); // login tahu sesinya remote (SEC-20)
        expect(call[5]).toBe(7);
        expect(d.sessions.get(sid).active).toBe(true);
    });

    it("payload berisi perintah → perintah TIDAK dijalankan; tetap /bin/login.js", async () => {
        const { lib } = await connectWith("cat /etc/shadow");
        expect(lib.shell.exec).toHaveBeenCalledTimes(1);
        const [path, args] = lib.shell.exec.mock.calls[0];
        expect(path).toBe("/bin/login.js");
        expect(args).toEqual(["--remote"]);
        for (const c of lib.shell.exec.mock.calls) {
            expect(c[0]).not.toBe("cat");
        }
    });
});

/** SEC-14 — siklus hidup & kuota sesi tsshd. */
describe("tsshd sesi (SEC-14)", () => {
    function rig() {
        const lib = makeLib();
        const d = makeDaemon();
        const agents = new Map<string, SecurityAgent>();
        const send = async (src: string, port: number, opcode: TSSHOpcode, payload?: any) => {
            const raw = { src, port, localPort: 24 };
            const pkt = TSSHProtocol.unpack(TSSHProtocol.pack(opcode, TSSHChannel.CONTROL, payload));
            await d.handlePacket(lib, 3, `${src}:${port}`, raw, pkt);
        };
        const connect = async (src: string, port: number) => {
            await send(src, port, TSSHOpcode.HANDSHAKE_REQ);
            const key = SecurityAgent.generateSessionKey();
            await send(src, port, TSSHOpcode.KEY_EXCHANGE, SecurityAgent.encryptWithPublicKey(keys.publicKey, key));
            const a = new SecurityAgent();
            a.setSessionKey(key);
            agents.set(`${src}:${port}`, a);
            await send(src, port, TSSHOpcode.CONNECT_REQ, a.securePacketOut(""));
        };
        return { lib, d, send, connect };
    }

    it("HANDSHAKE_REQ ke sid yang sesinya aktif → sesi lama tetap (tidak digusur)", async () => {
        const { d, send, connect } = rig();
        await connect("admin", 4500);
        const before = d.sessions.get("admin:4500");
        expect(before.active).toBe(true);

        await send("admin", 4500, TSSHOpcode.HANDSHAKE_REQ); // paket palsu dengan src:port korban

        const after = d.sessions.get("admin:4500");
        expect(after).toBe(before);
        expect(after.active).toBe(true);
    });

    it("melebihi batas sesi global → handshake baru diabaikan, tidak ada spawn tambahan", async () => {
        const { lib, d, connect } = rig();
        const max = (d.constructor as any).MAX_SESSIONS as number;
        expect(typeof max).toBe("number");
        for (let i = 0; i < max + 3; i++) await connect(`n${i}`, 5000 + i);

        expect(d.sessions.size).toBe(max);
        expect(lib.shell.exec).toHaveBeenCalledTimes(max);
    });

    it("melebihi batas per alamat sumber → sesi berikutnya dari alamat itu ditolak", async () => {
        const { d, connect } = rig();
        const perSrc = (d.constructor as any).MAX_SESSIONS_PER_SOURCE as number;
        for (let i = 0; i < perSrc + 2; i++) await connect("banjir", 6000 + i);
        await connect("lain", 7000);

        const fromBanjir = [...d.sessions.values()].filter((s: any) => s.src === "banjir").length;
        expect(fromBanjir).toBe(perSrc);
        expect(d.sessions.has("lain:7000")).toBe(true);
    });

    it("handshake ulang pada sesi PENDING membebaskan PTY yang sempat dialokasikan", async () => {
        const { lib, d, send } = rig();
        await send("x", 4600, TSSHOpcode.HANDSHAKE_REQ);
        d.sessions.get("x:4600").ptyId = 9; // simulasi PTY yatim pada sesi pending
        await send("x", 4600, TSSHOpcode.HANDSHAKE_REQ);
        expect(lib.pty.free).toHaveBeenCalledWith(9);
    });
});

describe("tsshd start", () => {
    it("bukan root → pesan jelas 'must be root', bukan 'Keys missing'", async () => {
        const lib = makeLib();
        lib.shell.whoami = vi.fn(async () => ({ uid: 1000, gid: 100, ruid: 1000, groups: [], username: "andri" }));
        lib.fs = { readFile: vi.fn(async () => { throw new Error("Permission denied"); }) };
        await new TSSHDaemon().execute(lib, []);
        const out = lib.std.print.mock.calls.map((c: any[]) => c[0]).join("");
        expect(out).toMatch(/must be root/);
        expect(out).not.toMatch(/Keys missing/);
        expect(lib.fs.readFile).not.toHaveBeenCalled();
    });
});

describe("tsshd anti-replay (SEC-09)", () => {
    it("paket DATA yang diputar ulang tidak ditulis ke shell untuk kedua kalinya", async () => {
        const lib = makeLib();
        lib.shell.write = vi.fn(async () => true);
        const d = makeDaemon();
        const raw = { src: "client", port: 4600, localPort: 24 };
        const sid = `${raw.src}:${raw.port}`;
        const send = async (opcode: TSSHOpcode, payload?: any) => {
            const pkt = TSSHProtocol.unpack(TSSHProtocol.pack(opcode, TSSHChannel.CONTROL, payload));
            await d.handlePacket(lib, 3, sid, raw, pkt);
        };
        await send(TSSHOpcode.HANDSHAKE_REQ);
        const key = SecurityAgent.generateSessionKey();
        await send(TSSHOpcode.KEY_EXCHANGE, SecurityAgent.encryptWithPublicKey(keys.publicKey, key));
        const agent = new SecurityAgent();
        agent.setSessionKey(key);
        await send(TSSHOpcode.CONNECT_REQ, agent.securePacketOut(""));

        const data = agent.securePacketOut("rm -rf /tmp/x\n");
        await send(TSSHOpcode.DATA, data);
        await send(TSSHOpcode.DATA, data); // replay oleh penyadap
        expect(lib.shell.write).toHaveBeenCalledTimes(1);
        expect(lib.shell.write).toHaveBeenCalledWith(42, "rm -rf /tmp/x\n");
    });
});

describe("tsshd after the login process is gone", () => {
    // Ctrl+C at the password prompt ends login, but the client may still send
    // packets (its SIGINT relay and raw-mode input both forward \x03).
    const gone = async () => {
        throw new Error("Target PID 42 not found");
    };

    async function session() {
        const s = await connectWith("", { v2: true });
        // Encrypt with the session's own key, as the real client does.
        const data = () => s.d.sessions.get(s.sid).agent.securePacketOut("\x03");
        return { ...s, data };
    }

    it("ignores input for a dead process", async () => {
        const { lib, send, data } = await session();
        lib.shell.write = vi.fn(gone);
        await expect(send(TSSHOpcode.DATA, data())).resolves.toBeUndefined();
        expect(lib.shell.write).toHaveBeenCalled();
    });

    it("still cleans up on EXIT", async () => {
        const { lib, d, sid, send } = await session();
        lib.shell.kill = vi.fn(gone);
        await send(TSSHOpcode.EXIT);
        expect(lib.pty.free).toHaveBeenCalledWith(7);
        expect(d.sessions.has(sid)).toBe(false);
    });
});
