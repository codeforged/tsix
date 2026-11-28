/**
 * mqtnl2-vectors — bangkitkan vektor uji bersama MQTNL2 (wiki/mqtnl2-spec.md §13).
 *
 * Output: src/common/mqtnl2/test-vectors.json. File itu adalah KONTRAK untuk
 * implementasi lain (firmware tsixlib C++, app Flutter Dart): mereka harus
 * menghasilkan byte yang persis sama dari input yang sama.
 *
 *   node -r esbuild-register scripts/mqtnl2-vectors.ts          # tulis ulang
 *   node -r esbuild-register scripts/mqtnl2-vectors.ts --check  # bandingkan saja
 */
import * as fs from "fs";
import * as path from "path";
import { deriveNetwork, encodeJoinCode, senderKey } from "../src/common/mqtnl2/Mqtnl2Keys";
import { FrameType, Fmt, Flags, sealFrame, unicastTopic } from "../src/common/mqtnl2/Mqtnl2Frame";

export function buildVectors() {
    const secret = Buffer.from([...Array(32).keys()]); // 00..1f
    const net = deriveNetwork(secret);
    const topicKebun = unicastTopic(net.networkIdText, "kebun");
    const topicAll = unicastTopic(net.networkIdText, "*");

    const textPayload = Buffer.from("halo kebun", "utf8");
    const bytesPayload = Buffer.from([...Array(48).keys()].map((i) => (i * 7 + 0x80) & 0xff));

    const frames = [
        {
            name: "data-text",
            topic: topicKebun,
            header: {
                type: FrameType.DATA,
                fmt: Fmt.TEXT,
                flags: 0,
                instanceId: 0x01020304,
                counter: 5n,
                src: "rumah",
                dst: "kebun",
                srcPort: 1000,
                dstPort: 24,
                fragCount: 1,
                fragIndex: 0,
                totalSize: textPayload.length,
            },
            payload: textPayload,
        },
        {
            name: "data-bytes-session-flag",
            topic: topicKebun,
            header: {
                type: FrameType.DATA,
                fmt: Fmt.BYTES,
                flags: Flags.SESSION_ENCRYPTED,
                instanceId: 0xa1b2c3d4,
                counter: 0x0102030405060708n,
                src: "esp-relay-01",
                dst: "kebun",
                srcPort: 101,
                dstPort: 1000,
                fragCount: 2,
                fragIndex: 1,
                totalSize: 96,
            },
            payload: bytesPayload,
        },
        {
            name: "broadcast-ping",
            topic: topicAll,
            header: {
                type: FrameType.BROADCAST_PING,
                fmt: Fmt.TEXT,
                flags: 0,
                instanceId: 7,
                counter: 0n,
                src: "rumah",
                dst: "*",
                srcPort: 65534,
                dstPort: 65534,
                fragCount: 1,
                fragIndex: 0,
                totalSize: 0,
            },
            payload: Buffer.alloc(0),
        },
    ];

    return {
        spec: "wiki/mqtnl2-spec.md v0.1",
        note: "Semua nilai biner dalam hex. counter dalam desimal (string) karena 64-bit.",
        networkSecretHex: secret.toString("hex"),
        joinCode: encodeJoinCode(secret),
        networkIdHex: net.networkId.toString("hex"),
        networkIdText: net.networkIdText,
        networkKeyHex: net.networkKey.toString("hex"),
        senderKeys: Object.fromEntries(
            ["rumah", "kebun", "esp-relay-01"].map((a) => [a, senderKey(net.networkKey, a).toString("hex")]),
        ),
        frames: frames.map((f) => ({
            name: f.name,
            topic: f.topic,
            header: { ...f.header, counter: f.header.counter.toString() },
            payloadHex: f.payload.toString("hex"),
            wireHex: sealFrame(f, senderKey(net.networkKey, f.header.src), f.topic).toString("hex"),
        })),
    };
}

export const VECTORS_PATH = path.resolve(__dirname, "../src/common/mqtnl2/test-vectors.json");

if (require.main === module) {
    const text = `${JSON.stringify(buildVectors(), null, 2)}\n`;
    if (process.argv.includes("--check")) {
        const current = fs.existsSync(VECTORS_PATH) ? fs.readFileSync(VECTORS_PATH, "utf8") : "";
        if (current.replace(/\r\n/g, "\n") !== text) {
            console.error("[mqtnl2-vectors] test-vectors.json tidak cocok dengan implementasi.");
            process.exit(1);
        }
        console.log("[mqtnl2-vectors] OK");
    } else {
        fs.writeFileSync(VECTORS_PATH, text);
        console.log(`[mqtnl2-vectors] ditulis: ${VECTORS_PATH}`);
    }
}
