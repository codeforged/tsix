import { describe, expect, it } from "vitest";
import { PacketForwarder, SeenFrames, resolveNetworkIds } from "./PacketForwarder";
import { Firewall } from "./Firewall";
import { deriveNetwork, senderKey } from "../../common/mqtnl2/Mqtnl2Keys";
import { Fmt, FrameType, openFrame, sealFrame, unicastTopic } from "../../common/mqtnl2/Mqtnl2Frame";

/** Bridge MQTNL2: frame diteruskan byte-exact, tanpa kunci jaringan. */

const mine = deriveNetwork(Buffer.alloc(32, 1));
const other = deriveNetwork(Buffer.alloc(32, 2));

function frame(counter: number, dst = "tsix-b", net = mine, src = "tsix-a") {
    const topic = unicastTopic(net.networkIdText, dst);
    const wire = sealFrame(
        {
            header: {
                type: FrameType.DATA, fmt: Fmt.TEXT, flags: 0, instanceId: 7, counter: BigInt(counter),
                src, dst, srcPort: 5000, dstPort: 24, fragCount: 1, fragIndex: 0, totalSize: 4,
            },
            payload: Buffer.from("halo"),
        },
        senderKey(net.networkKey, src),
        topic,
    );
    return { topic, wire };
}

type Sent = { topic: string; message: Buffer };

function rig(networkIds: string[] = [mine.networkIdText]) {
    const fwd = new PacketForwarder("a.local", "b.local", { networkIds }) as any;
    const toA: Sent[] = [];
    const toB: Sent[] = [];
    const client = (sink: Sent[]) => ({
        connected: true,
        publish: (topic: string, message: Buffer, cb: (e?: Error) => void) => {
            sink.push({ topic, message });
            cb();
        },
    });
    fwd.clientA = client(toA);
    fwd.clientB = client(toB);
    return {
        fwd: fwd as PacketForwarder,
        toA,
        toB,
        fromA: (topic: string, m: Buffer) => fwd.bridge(m, topic, fwd.clientB, "A->B"),
        fromB: (topic: string, m: Buffer) => fwd.bridge(m, topic, fwd.clientA, "B->A"),
        topics: () => fwd.topics as string[],
    };
}

describe("PacketForwarder — MQTNL2", () => {
    it("subscribe hanya jaringan yang diminta, tidak pernah mqtnl2/#", () => {
        expect(rig().topics()).toContain(`mqtnl2/${mine.networkIdText}/#`);
        expect(rig().topics()).not.toContain("mqtnl2/#");
        expect(rig([]).topics().some((t) => t.startsWith("mqtnl2"))).toBe(false);
        // 1.x tetap diteruskan (kompatibilitas ke belakang)
        expect(rig([]).topics()).toContain("mqtnl@1.0/#");
    });

    it("menolak networkId yang bukan base32 26 karakter (termasuk wildcard)", () => {
        for (const bad of ["+", "#", "abc", mine.networkIdText + "/x"]) {
            expect(() => new PacketForwarder("a", "b", { networkIds: [bad] })).toThrow(/networkId/);
        }
    });

    it("meneruskan frame byte-exact ke topik yang sama, dua arah", () => {
        const r = rig();
        const ab = frame(1);
        const ba = frame(2, "tsix-a", mine, "tsix-b");
        r.fromA(ab.topic, ab.wire);
        r.fromB(ba.topic, ba.wire);

        expect(r.toB).toEqual([{ topic: ab.topic, message: ab.wire }]);
        expect(r.toA).toEqual([{ topic: ba.topic, message: ba.wire }]);
        // penerima di seberang masih bisa memverifikasi tag
        const opened = openFrame(r.toB[0].message, r.toB[0].topic, (s) => senderKey(mine.networkKey, s));
        expect(opened.ok).toBe(true);
    });

    it("frame yang sama tidak diteruskan dua kali (echo maupun loop)", () => {
        const r = rig();
        const f = frame(1);
        r.fromA(f.topic, f.wire);
        r.fromB(f.topic, f.wire); // echo dari broker tujuan
        r.fromB(f.topic, f.wire); // salinan lain lewat bridge paralel
        r.fromA(f.topic, f.wire);

        expect(r.toB).toHaveLength(1);
        expect(r.toA).toHaveLength(0);

        const next = frame(2); // isi sama, counter beda → frame baru
        r.fromA(next.topic, next.wire);
        expect(r.toB).toHaveLength(2);
    });

    it("membuang jaringan lain, topik yang tidak cocok dengan dst, dan frame rusak", () => {
        const r = rig();
        const foreign = frame(1, "tsix-b", other);
        r.fromA(foreign.topic, foreign.wire);
        const f = frame(2);
        r.fromA(unicastTopic(mine.networkIdText, "tsix-c"), f.wire);
        r.fromA(f.topic, Buffer.from("bukan frame"));

        expect(r.toB).toHaveLength(0);
    });

    it("firewall berlaku untuk frame MQTNL2", async () => {
        const r = rig();
        r.fwd.setFirewall(await Firewall.fromText("[address]\ndeny-dst = tsix-b\n"));
        const blocked = frame(1);
        const allowed = frame(2, "tsix-c");
        r.fromA(blocked.topic, blocked.wire);
        r.fromA(allowed.topic, allowed.wire);

        expect(r.toB.map((s) => s.topic)).toEqual([allowed.topic]);
        expect(r.fwd.getStats().firewall.blocked).toBe(1);
    });

    it("MQTNL 1.x tetap menaikkan penanda forwarded", () => {
        const r = rig();
        const v1 = Buffer.from(JSON.stringify(["a", 1, "b", 2, 0, 0, "x", 0, 0]));
        r.fromA("mqtnl@1.0/b", v1);
        expect(JSON.parse(r.toB[0].message.toString())[8]).toBe(1);
    });

    it("URL dengan skema (mqtts://, wss://) tidak diberi prefix kedua", () => {
        const s = new PacketForwarder("mqtts://x:8883", "broker.local").getStats();
        expect(s.brokerA).toBe("mqtts://x:8883");
        expect(s.brokerB).toBe("mqtt://broker.local");
    });
});

describe("SeenFrames", () => {
    it("entri kedaluwarsa setelah TTL dan kapasitas dibatasi", () => {
        const seen = new SeenFrames(100, 2);
        seen.remember("a", 0);
        expect(seen.has("a", 50)).toBe(true);
        expect(seen.has("a", 50)).toBe(true); // tidak sekali pakai
        expect(seen.has("a", 200)).toBe(false);
        seen.remember("b", 300);
        seen.remember("c", 300);
        seen.remember("d", 300);
        expect(seen.size).toBe(2);
        expect(seen.has("d", 300)).toBe(true);
    });
});

describe("resolveNetworkIds (opsi --network)", () => {
    const id = mine.networkIdText;
    const id2 = other.networkIdText;
    const ifaces = [{ mqtnl2: { networkId: id } }, { mqtnl2: { networkId: id } }, {}];

    it("tanpa opsi: jaringan node ini, tanpa duplikat", () => {
        expect(resolveNetworkIds(["-s", "a"], ifaces)).toEqual({ ids: [id] });
        expect(resolveNetworkIds([], [])).toEqual({ ids: [] });
    });

    it("--network menggantikan default, boleh diulang atau dipisah koma", () => {
        expect(resolveNetworkIds(["--network", id2], ifaces)).toEqual({ ids: [id2] });
        expect(resolveNetworkIds(["--network", `${id},${id2}`, "--network", id], ifaces)).toEqual({ ids: [id, id2] });
    });

    it("nilai kosong atau tidak sah dilaporkan", () => {
        expect(resolveNetworkIds(["--network"], ifaces)).toHaveProperty("error");
        expect(resolveNetworkIds(["--network", "#"], ifaces)).toHaveProperty("error");
        // kode bergabung adalah rahasia, bukan networkId
        expect(resolveNetworkIds(["--network", "tsixnet2-abcdef"], ifaces)).toHaveProperty("error");
    });
});
