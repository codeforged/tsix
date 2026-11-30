import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Interface tunnel berjalan di MQTNL2: amplop ke relay dan balasannya. */

const published: Array<{ topic: string; payload: Buffer }> = [];
const subscribed: string[] = [];
const connects: Array<() => void> = [];

vi.mock("mqtt", () => ({
    connect: vi.fn(() => ({
        connected: true,
        on: (ev: string, cb: () => void) => {
            if (ev === "connect") connects.push(cb);
        },
        subscribe: (t: string) => subscribed.push(t),
        publish: (topic: string, payload: Buffer, _o: any, cb?: (e?: any) => void) => {
            published.push({ topic, payload: Buffer.from(payload) });
            cb?.();
        },
    })),
}));

import { SimpleMQTNLDriver } from "./SimpleMQTNLDriver";
import { SimpleMQTNLDriverTunnel, DEFAULT_TUNNEL_PORT } from "./SimpleMQTNLDriverTunnel";
import { deriveNetwork, senderKey } from "../../common/mqtnl2/Mqtnl2Keys";
import { openFrame } from "../../common/mqtnl2/Mqtnl2Frame";
import { TunnelKind, TunnelProto, decodeTunnelFrame, encodeTunnelFrame } from "../../common/protocols/TunnelEnvelope";
import { PacketFlags } from "../../common/PacketFlags";

const SECRET = Buffer.alloc(32, 9);
const NET = deriveNetwork(SECRET);
const PSK = "81ff71ed574e54597690ae7b04e4ef5fc87497fe10b6b037cb031af7c7d67619";

let dir: string;
let seq = 0;
const mqtnl2 = () => ({ networkSecret: SECRET, stateFile: path.join(dir, `state-${++seq}.json`) });

function tunnel(peer: string) {
    const drv = new SimpleMQTNLDriverTunnel(
        { deviceName: `tun${++seq}`, broker: "mqtt://dummy", address: `klien-${seq}`, peer, psk: PSK },
        mqtnl2(),
    );
    drv.init({ syslog: () => undefined } as any);
    connects.at(-1)!();
    return drv;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtnl2-tun-"));
    published.length = 0;
    subscribed.length = 0;
    connects.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("SimpleMQTNLDriverTunnel di MQTNL2", () => {
    it("subscribe di namespace jaringan dan melaporkan networkId", () => {
        const drv = tunnel("relay-jauh");

        expect(subscribed).toContain(`mqtnl2/${NET.networkIdText}/${drv.nodeAddress}`);
        expect(subscribed.some((t) => t.startsWith("mqtnl@"))).toBe(false);
        expect(drv.getStats().mqtnl2?.networkId).toBe(NET.networkIdText);
    });

    it("amplop keluar sebagai frame MQTNL2 ke relay", async () => {
        const drv = tunnel("relay-jauh");
        published.length = 0;

        expect(await drv.send("node-y", 24, "halo", PacketFlags.FLAG_DATA, 5000)).toBe(true);

        expect(published.map((p) => p.topic)).toEqual([`mqtnl2/${NET.networkIdText}/relay-jauh`]);
        const opened = openFrame(published[0].payload, published[0].topic, (s) => senderKey(NET.networkKey, s));
        expect(opened.ok).toBe(true);
        // isi masih terbungkus kunci tunnel: alamat tujuan asli tidak terbaca
        expect(opened.ok && opened.frame.payload.includes("node-y")).toBe(false);
    });

    it("pergi-pulang lewat relay MQTNL2: identitas pengirim asli sampai ke aplikasi", async () => {
        const relay = new SimpleMQTNLDriver(`relay${++seq}`, "mqtt://dummy", `relay-${seq}`, {}, mqtnl2());
        relay.ioctl(0x1002, { port: DEFAULT_TUNNEL_PORT, protocol: "Binfeo" });
        relay.ioctl(0x1001, { port: DEFAULT_TUNNEL_PORT, sessionKey: PSK, agent: "chacha20" });
        const atRelay: any[] = [];
        relay.registerHandler(DEFAULT_TUNNEL_PORT, (pkt: any) => atRelay.push(pkt));
        const drv = tunnel(relay.getStats().address);
        const atApp: any[] = [];
        drv.registerHandler(5000, (pkt: any) => atApp.push(pkt));

        await drv.send("node-y", 24, "halo", PacketFlags.FLAG_DATA, 5000);
        const request = decodeTunnelFrame(Buffer.from(atRelay[0].data));
        expect(request?.dstAddress).toBe("node-y");

        const reply = encodeTunnelFrame({
            version: 1,
            kind: TunnelKind.DATA,
            hops: 2,
            flag: PacketFlags.FLAG_DATA,
            proto: TunnelProto.JSON,
            srcAddress: "node-y",
            srcPort: 24,
            dstAddress: drv.nodeAddress,
            dstPort: 5000,
            payload: Buffer.from("balasan"),
        });
        await relay.send(drv.nodeAddress, DEFAULT_TUNNEL_PORT, reply, PacketFlags.FLAG_DATA, DEFAULT_TUNNEL_PORT);
        await new Promise((r) => setImmediate(r));

        expect(atApp).toHaveLength(1);
        expect(atApp[0].src).toBe("node-y");
        expect(String(atApp[0].data)).toBe("balasan");
    });
});
