/**
 * mqtnl2-vectors-c — tulis vektor uji MQTNL2 sebagai header C untuk firmware.
 *
 *   node -r esbuild-register scripts/mqtnl2-vectors-c.ts          (tulis)
 *   node -r esbuild-register scripts/mqtnl2-vectors-c.ts --check  (cek sinkron)
 *
 * Sumber: src/common/mqtnl2/test-vectors.json (sama dengan uji node).
 * Hasil : platformio/TSIX-All-in-One/src/variants/mqtnl2_vectors.h, dipakai
 *         varian `mqtnl2-selftest` yang menjalankannya di ESP.
 */
import * as fs from "fs";
import * as path from "path";

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src/common/mqtnl2/test-vectors.json");
const OUT = path.join(ROOT, "platformio/TSIX-All-in-One/src/variants/mqtnl2_vectors.h");

const v = JSON.parse(fs.readFileSync(SRC, "utf8"));

const bytes = (hex: string) => {
    if (!hex) return "{0}";
    const parts = hex.match(/../g)!.map((b) => `0x${b}`);
    const lines: string[] = [];
    for (let i = 0; i < parts.length; i += 16) lines.push("    " + parts.slice(i, i + 16).join(", "));
    return `{\n${lines.join(",\n")}\n}`;
};
const str = (s: string) => JSON.stringify(s);

let out = `// DIBANGKITKAN oleh scripts/mqtnl2-vectors-c.ts dari src/common/mqtnl2/test-vectors.json.
// Jangan diedit manual.
#ifndef MQTNL2_VECTORS_H
#define MQTNL2_VECTORS_H
#include <stdint.h>
#include <stddef.h>

static const uint8_t V_SECRET[32] = ${bytes(v.networkSecretHex)};
static const char V_JOIN_CODE[] = ${str(v.joinCode)};
static const uint8_t V_NETWORK_ID[16] = ${bytes(v.networkIdHex)};
static const char V_NETWORK_ID_TEXT[] = ${str(v.networkIdText)};
static const uint8_t V_NETWORK_KEY[32] = ${bytes(v.networkKeyHex)};

struct VSenderKey { const char *src; uint8_t key[32]; };
static const VSenderKey V_SENDER_KEYS[] = {
${Object.entries(v.senderKeys as Record<string, string>)
    .map(([src, hex]) => `  { ${str(src)}, ${bytes(hex)} }`)
    .join(",\n")}
};
static const size_t V_SENDER_KEY_COUNT = sizeof(V_SENDER_KEYS) / sizeof(V_SENDER_KEYS[0]);

`;

const frames = v.frames as any[];
frames.forEach((f, i) => {
    out += `static const uint8_t V_F${i}_PAYLOAD[] = ${bytes(f.payloadHex)};\n`;
    out += `static const uint8_t V_F${i}_WIRE[] = ${bytes(f.wireHex)};\n`;
});
out += `
struct VFrame {
  const char *name; const char *topic;
  uint8_t type, fmt, flags; uint32_t instanceId; uint64_t counter;
  const char *src; const char *dst; uint16_t srcPort, dstPort, fragCount, fragIndex; uint32_t totalSize;
  const uint8_t *payload; size_t payloadLen; const uint8_t *wire; size_t wireLen;
};
static const VFrame V_FRAMES[] = {
${frames
    .map((f, i) => {
        const h = f.header;
        return `  { ${str(f.name)}, ${str(f.topic)}, ${h.type}, ${h.fmt}, ${h.flags}, ${h.instanceId}u, ${h.counter}ull,\n    ${str(h.src)}, ${str(h.dst)}, ${h.srcPort}, ${h.dstPort}, ${h.fragCount}, ${h.fragIndex}, ${h.totalSize}u,\n    V_F${i}_PAYLOAD, ${f.payloadHex.length / 2}, V_F${i}_WIRE, ${f.wireHex.length / 2} }`;
    })
    .join(",\n")}
};
static const size_t V_FRAME_COUNT = sizeof(V_FRAMES) / sizeof(V_FRAMES[0]);

#endif
`;

if (process.argv.includes("--check")) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
    if (cur !== out) {
        console.error("[mqtnl2-vectors-c] mqtnl2_vectors.h tidak sinkron; jalankan ulang tanpa --check.");
        process.exit(1);
    }
    console.log("[mqtnl2-vectors-c] OK");
} else {
    fs.writeFileSync(OUT, out);
    console.log(`[mqtnl2-vectors-c] ditulis: ${path.relative(ROOT, OUT)}`);
}
