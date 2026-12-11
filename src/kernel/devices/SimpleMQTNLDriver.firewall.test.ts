import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Firewall paket masuk di driver (broker tiruan yang sama dengan uji MQTNL2).
 */
interface FakeClient {
    subs: string[];
    published: Array<{ topic: string; payload: Buffer }>;
    handlers: Record<string, (...a: any[]) => void>;
}
const clients: FakeClient[] = [];

vi.mock("mqtt", () => ({
    connect: vi.fn(() => {
        const c: FakeClient = { subs: [], published: [], handlers: {} };
        clients.push(c);
        return {
            connected: true,
            on: (ev: string, cb: (...a: any[]) => void) => {
                c.handlers[ev] = cb;
            },
            subscribe: (t: string) => c.subs.push(t),
            publish: (topic: string, payload: Buffer, _o: any, cb?: (e?: any) => void) => {
                c.published.push({ topic, payload: Buffer.from(payload) });
                cb?.();
            },
        };
    }),
}));

import { SimpleMQTNLDriver } from "./SimpleMQTNLDriver";
import { parseNodeFirewall } from "../../common/NodeFirewall";
import { deriveNetwork, senderKey, generateNetworkSecret } from "../../common/mqtnl2/Mqtnl2Keys";
import { FrameType, Fmt, openFrame, sealFrame, unicastTopic, Mqtnl2Frame } from "../../common/mqtnl2/Mqtnl2Frame";

const SECRET = Buffer.from([...Array(32).keys()]);
const NET = deriveNetwork(SECRET);
const keyFor = (src: string) => senderKey(NET.networkKey, src);

let dir: string;
let seq = 0;

function makeDriver(address: string) {
    const drv = new SimpleMQTNLDriver(`smqtnl${++seq}`, "mqtt://broker", address, {}, {
        networkSecret: SECRET,
        stateFile: path.join(dir, `${address}-${seq}.json`),
    });
    drv.init({ syslog: () => undefined } as any);
    const client = clients.at(-1)!;
    client.handlers["connect"]?.();
    return { drv, client };
}

function frameFrom(src: string, dst: string, payload: Buffer | string, over: Partial<Mqtnl2Frame["header"]> = {}) {
    const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    const topic = unicastTopic(NET.networkIdText, dst);
    const f: Mqtnl2Frame = {
        header: {
            type: FrameType.DATA,
            fmt: Buffer.isBuffer(payload) ? Fmt.BYTES : Fmt.TEXT,
            flags: 0,
            instanceId: 0xabcdef01,
            counter: 1n,
            src,
            dst,
            srcPort: 5000,
            dstPort: 24,
            fragCount: 1,
            fragIndex: 0,
            totalSize: p.length,
            ...over,
        },
        payload: p,
    };
    return { topic, wire: sealFrame(f, keyFor(src), topic) };
}

const inject = (client: FakeClient, f: { topic: string; wire: Buffer }) => client.handlers["message"](f.topic, f.wire);

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtnl2-drv-"));
    clients.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));


async function useRules(text: string | null) {
    SimpleMQTNLDriver.setFirewallLoader(async () =>
        text === null ? { status: "none" } : { status: "ok", ...parseNodeFirewall(text) },
    );
    return SimpleMQTNLDriver.reloadFirewall(false);
}

function listen(drv: SimpleMQTNLDriver, ...ports: number[]) {
    const got: any[] = [];
    for (const p of ports) drv.registerHandler(p, (m) => got.push(m));
    return got;
}

describe("driver firewall (MQTNL2)", () => {
    let counter = 0n;
    const from = (src: string, dst: string, dstPort: number) =>
        frameFrom(src, dst, "x", { dstPort, counter: ++counter });

    afterEach(async () => {
        await useRules(null);
    });

    it("tanpa berkas: semua port dan pengirim lolos", async () => {
        await useRules(null);
        const { drv, client } = makeDriver("node-a");
        const got = listen(drv, 22, 24);
        inject(client, from("siapa", "node-a", 22));
        inject(client, from("siapa", "node-a", 24));
        expect(got).toHaveLength(2);
        expect(drv.getStats().firewall).toEqual({ active: false, drops: 0 });
    });

    it("allow-port dan deny-address berlaku untuk paket masuk", async () => {
        await useRules("[input]\nallow-port = 24\ndeny-address = jahat\n");
        const { drv, client } = makeDriver("node-b");
        const got = listen(drv, 22, 24);
        inject(client, from("teman", "node-b", 24));
        inject(client, from("teman", "node-b", 22));
        inject(client, from("jahat", "node-b", 24));
        expect(got.map((m) => [m.src, m.localPort])).toEqual([["teman", 24]]);
        expect(drv.getStats().firewall).toEqual({ active: true, drops: 2 });
    });

    it("balasan koneksi keluar lolos, sampai port ditutup; deny tetap menang", async () => {
        await useRules("[input]\nallow-port = 24\n");
        const { drv, client } = makeDriver("node-c");
        const got = listen(drv, 4001);
        inject(client, from("server", "node-c", 4001)); // belum pernah dikirimi
        await drv.send("Server", 24, "halo", 0, 4001);
        inject(client, from("server", "node-c", 4001)); // balasan
        inject(client, from("orang-lain", "node-c", 4001));
        expect(got.map((m) => m.src)).toEqual(["server"]);

        await useRules("[input]\ndeny-address = server\n");
        inject(client, from("server", "node-c", 4001));
        expect(got).toHaveLength(1);

        await useRules("[input]\nallow-port = 24\n");
        drv.unregisterHandler(4001);
        const again = listen(drv, 4001);
        inject(client, from("server", "node-c", 4001));
        expect(again).toHaveLength(0);
    });

    it("setelah broadcast, balasan dari alamat mana pun lolos", async () => {
        await useRules("[input]\nallow-port = 24\n");
        const { drv, client } = makeDriver("node-d");
        const got = listen(drv, 4002);
        await drv.send("*", 65534, "", 0, 4002);
        inject(client, from("siapa", "node-d", 4002));
        expect(got).toHaveLength(1);
    });

    it("loopback tidak pernah disaring", async () => {
        await useRules("[input]\ndeny-address = *\ndeny-port = *\n");
        const { drv } = makeDriver("node-e");
        const got = listen(drv, 22);
        await drv.send("localhost", 22, "lokal", 0, 4003);
        expect(got.map((m) => m.data)).toEqual(["lokal"]);
    });

    it("jalur inject (tunnel) ikut disaring", async () => {
        await useRules("[input]\nallow-port = 24\n");
        const { drv } = makeDriver("node-f");
        const got = listen(drv, 22, 24);
        expect(drv.deliverLocal("jauh", 1, 22, "a")).toBe(false);
        expect(drv.deliverLocal("jauh", 1, 24, "b")).toBe(true);
        expect(got).toHaveLength(1);
    });

    it("ioctl reload menolak berkas yang salah dan mempertahankan aturan lama", async () => {
        await useRules("[input]\nallow-port = 24\n");
        const { drv, client } = makeDriver("node-g");
        const got = listen(drv, 22);
        SimpleMQTNLDriver.setFirewallLoader(async () => ({ status: "ok", ...parseNodeFirewall("[input]\nalow-port = 22\n") }));
        expect(await drv.ioctl(0x1003, null)).toMatchObject({ ok: false, active: true });
        inject(client, from("teman", "node-g", 22));
        expect(got).toHaveLength(0);
    });

    it("MQTNL 1.x (tanpa kode jaringan) juga disaring, termasuk loopback bebas", async () => {
        await useRules("[input]\nallow-port = 24\n");
        const drv = new SimpleMQTNLDriver("smqtnl-v1", "mqtt://broker", "node-v1");
        drv.init({ syslog: () => undefined } as any);
        const client = clients.at(-1)!;
        client.handlers["connect"]?.();
        const got = listen(drv, 22);
        const wire = (drv as any).activeProtocol.pack({
            header: { srcAddress: "teman", srcPort: 5000, dstAddress: "node-v1", dstPort: 22, packetCount: 1, packetIndex: 0, dataSize: 1, packetHeaderFlag: 0, forwarded: 0 },
            payload: "x",
        });
        client.handlers["message"]("mqtnl@1.0/node-v1", wire);
        expect(got).toHaveLength(0);
        await drv.send("node-v1", 22, "lokal", 0, 4004);
        expect(got).toHaveLength(1);
    });
});
