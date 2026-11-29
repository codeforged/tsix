import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * SEC-21c langkah 2 — driver memakai MQTNL2 bila interface punya networkCode.
 * Broker tiruan: setiap mqtt.connect() = satu klien; publish dicatat, dan test
 * menyuntik frame masuk lewat handler "message".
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

describe("SimpleMQTNLDriver + MQTNL2", () => {
    it("subscribe tepat 2 topik namespace, tanpa topik mqtnl@1.x", () => {
        const { client } = makeDriver("kebun-a");
        expect(client.subs.sort()).toEqual(
            [unicastTopic(NET.networkIdText, "kebun-a"), unicastTopic(NET.networkIdText, "*")].sort(),
        );
    });

    it("send(): frame terenkripsi ke mqtnl2/<id>/<dst>, payload tidak terlihat, counter naik", async () => {
        const { drv, client } = makeDriver("rumah-a");
        client.published.length = 0; // abaikan ADDR_PROBE
        await drv.send("remote-1", 24, "halo rahasia", 0, 1000);
        await drv.send("remote-1", 24, "lagi", 0, 1000);
        const data = client.published.filter((p) => p.topic.endsWith("/remote-1"));
        expect(data).toHaveLength(2);
        expect(data[0].topic).toBe(unicastTopic(NET.networkIdText, "remote-1"));
        expect(data[0].payload.includes(Buffer.from("halo rahasia"))).toBe(false);
        const a = openFrame(data[0].payload, data[0].topic, keyFor);
        const b = openFrame(data[1].payload, data[1].topic, keyFor);
        expect(a.ok && a.frame.payload.toString()).toBe("halo rahasia");
        expect(a.ok && a.frame.header.src).toBe("rumah-a");
        expect(a.ok && b.ok && b.frame.header.counter > a.frame.header.counter).toBe(true);
    });

    it("frame sah diterima aplikasi; frame kunci salah, replay, dan untuk alamat lain dibuang", () => {
        const { drv, client } = makeDriver("kebun-b");
        const got: any[] = [];
        const drops: any[] = [];
        drv.registerHandler(24, (m) => got.push(m));
        drv.onSniff((s) => s.type === "NET_DROP" && drops.push(s));

        const ok = frameFrom("rumah-x", "kebun-b", "halo");
        inject(client, ok);
        inject(client, ok); // replay
        const otherNet = deriveNetwork(generateNetworkSecret());
        const topic = unicastTopic(NET.networkIdText, "kebun-b");
        const forged = sealFrame(
            {
                header: { type: 0, fmt: Fmt.TEXT, flags: 0, instanceId: 9, counter: 2n, src: "rumah-x", dst: "kebun-b", srcPort: 1, dstPort: 24, fragCount: 1, fragIndex: 0, totalSize: 4 },
                payload: Buffer.from("palsu"),
            },
            senderKey(otherNet.networkKey, "rumah-x"),
            topic,
        );
        client.handlers["message"](topic, forged);
        inject(client, frameFrom("rumah-x", "gudang", "bukan untukmu", { counter: 3n })); // alamat lain: diabaikan
        client.handlers["message"](`mqtnl2/${otherNet.networkIdText}/kebun-b`, Buffer.from("x")); // jaringan lain

        expect(got).toHaveLength(1);
        expect(got[0]).toEqual(expect.objectContaining({ src: "rumah-x", port: 5000, localPort: 24, data: "halo" }));
        expect(drops.map((d) => d.reason).sort()).toEqual(["aead", "foreign-network", "replay"].sort());
        expect(drv.getStats().mqtnl2?.drops).toEqual(expect.objectContaining({ aead: 1, replay: 1, "foreign-network": 1 }));
    });

    it("payload byte (fmt BYTES) diteruskan sebagai Buffer utuh; isBinary true", () => {
        const { drv, client } = makeDriver("kebun-c");
        const got: any[] = [];
        drv.registerHandler(24, (m) => got.push(m));
        const bytes = Buffer.from([0x55, 0x00, 0xff, 0x80, 0x01]);
        inject(client, frameFrom("esp-1", "kebun-c", bytes));
        expect(Buffer.isBuffer(got[0].data) && got[0].data.equals(bytes)).toBe(true);
        expect(got[0].isBinary).toBe(true);
    });

    it("fragmentasi: payload besar dikirim beberapa frame (tiap frame counter sendiri) dan disusun ulang", async () => {
        const a = makeDriver("rumah-f");
        const b = makeDriver("kebun-f");
        const got: any[] = [];
        b.drv.registerHandler(24, (m) => got.push(m));
        a.client.published.length = 0;
        const big = Buffer.alloc(12000, 0xa5);
        await a.drv.send("remote-f", 24, big, 0, 1000);
        const frames = a.client.published.filter((p) => p.topic.endsWith("/remote-f"));
        expect(frames.length).toBeGreaterThan(1);
        // Salurkan ke B seolah broker mengubah tujuan (re-seal dengan dst B).
        for (const f of frames) {
            const r = openFrame(f.payload, f.topic, keyFor);
            expect(r.ok).toBe(true);
            if (!r.ok) continue;
            const t = unicastTopic(NET.networkIdText, "kebun-f");
            b.client.handlers["message"](t, sealFrame({ ...r.frame, header: { ...r.frame.header, dst: "kebun-f" } }, keyFor("rumah-f"), t));
        }
        expect(got).toHaveLength(1);
        expect(Buffer.isBuffer(got[0].data) && got[0].data.equals(big)).toBe(true);
    });

    it("lapisan sesi per port tetap jalan di atas MQTNL2 (kunci sesi dari ioctl 0x1001)", async () => {
        const a = makeDriver("rumah-s");
        const b = makeDriver("kebun-s");
        const key = "11".repeat(32);
        a.drv.ioctl(0x1001, { port: 1000, sessionKey: key });
        b.drv.ioctl(0x1001, { port: 24, sessionKey: key });
        const got: any[] = [];
        b.drv.registerHandler(24, (m) => got.push(m));
        // rumah-s → kebun-s lewat loopback (dua driver di satu proses).
        await a.drv.send("kebun-s", 24, "perintah", 0, 1000);
        expect(got[0]?.data).toBe("perintah");
    });

    it("lapisan sesi: pesan biner KOSONG tetap sampai (tidak didekripsi dua kali lalu kena anti-replay, SEC-09)", async () => {
        const a = makeDriver("rumah-e");
        const b = makeDriver("kebun-e");
        const key = "22".repeat(32);
        a.drv.ioctl(0x1001, { port: 1000, sessionKey: key });
        b.drv.ioctl(0x1001, { port: 24, sessionKey: key });
        const got: any[] = [];
        b.drv.registerHandler(24, (m) => got.push(m));
        await a.drv.send("kebun-e", 24, Buffer.alloc(0), 0, 1000);
        await a.drv.send("kebun-e", 24, Buffer.from([0x80, 0x01]), 0, 1000);
        expect(got).toHaveLength(2);
        expect(Buffer.isBuffer(got[1].data) && got[1].data.equals(Buffer.from([0x80, 0x01]))).toBe(true);
    });

    it("PING_REQUEST ke port 65535 dijawab PING_REPLY (terenkripsi jaringan)", () => {
        const { client } = makeDriver("kebun-p");
        client.published.length = 0;
        inject(client, frameFrom("remote-p", "kebun-p", "", { type: FrameType.PING_REQUEST, dstPort: 65535, srcPort: 7000 }));
        const reply = client.published.find((p) => p.topic.endsWith("/remote-p"));
        expect(reply).toBeTruthy();
        const r = openFrame(reply!.payload, reply!.topic, keyFor);
        expect(r.ok && r.frame.header.type).toBe(FrameType.PING_REPLY);
        expect(r.ok && r.frame.header.dstPort).toBe(7000);
    });

    it("ADDR_PROBE: node lain dengan alamat sama dijawab ADDR_CONFLICT; penerima konflik berhenti mengirim", async () => {
        const { drv, client } = makeDriver("rumah-dup");
        client.published.length = 0;
        // Probe dari instance lain yang memakai alamat yang sama.
        inject(client, frameFrom("rumah-dup", "*", "rumah-dup", { type: FrameType.ADDR_PROBE, instanceId: 0x11111111, counter: 1n }));
        const conflict = client.published.find((p) => {
            const r = openFrame(p.payload, p.topic, keyFor);
            return r.ok && r.frame.header.type === FrameType.ADDR_CONFLICT;
        });
        expect(conflict).toBeTruthy();

        // Driver menerima ADDR_CONFLICT untuk alamatnya dari instance lain.
        inject(client, frameFrom("rumah-dup", "rumah-dup", "", { type: FrameType.ADDR_CONFLICT, instanceId: 0x22222222, counter: 1n }));
        expect(drv.getStats().mqtnl2?.addressConflict).toBe(true);
        expect(await drv.send("remote-z", 24, "x", 0, 1000)).toBe(false);
    });

    it("tanpa networkCode: perilaku lama (mqtnl@1.x) tidak berubah", () => {
        const drv = new SimpleMQTNLDriver("smqtnl-legacy", "mqtt://broker", "lama-1");
        drv.init({ syslog: () => undefined } as any);
        const c = clients.at(-1)!;
        c.handlers["connect"]();
        expect(c.subs).toContain("mqtnl@1.0/lama-1");
        expect(c.subs.some((t) => t.startsWith("mqtnl2/"))).toBe(false);
    });
});
