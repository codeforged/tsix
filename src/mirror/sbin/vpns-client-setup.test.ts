import { describe, expect, it, vi } from "vitest";
import { createDefaultSysConfig, formatSysConfigIni, parseSysConfigIni } from "@common/SysConfigIni";
import VpnsClientSetup, { parseBroker, parsePeer, parsePsk, upsertTunnelSection } from "./vpns-client-setup";

const PSK = "1".repeat(64);
const BASE = "# admin note\n" + formatSysConfigIni(createDefaultSysConfig(), undefined, "system");

function fakeLib(content: string, answers: string[], uid = 0) {
    const lib = {
        std: {
            print: vi.fn(async () => undefined),
            read: vi.fn(async () => answers.shift() ?? ""),
            readPassword: vi.fn(async () => answers.shift() ?? ""),
        },
        shell: { whoami: vi.fn(async () => ({ uid })) },
        fs: {
            readFile: vi.fn(async () => content),
            writeFile: vi.fn(async (_path: string, _content: string) => true),
            chmod: vi.fn(async () => true),
        },
    };
    return lib;
}

describe("vpns-client-setup", () => {
    it("validates input", () => {
        expect(parseBroker("10.0.0.1:1883")).toBe("mqtt://10.0.0.1:1883");
        expect(parseBroker("mqtts://broker.local:8883")).toBe("mqtts://broker.local:8883");
        expect(parseBroker("10.0.0.1")).toBeNull();
        expect(parsePeer("relay-b:9360")).toBe("relay-b:9360");
        expect(parsePeer("relay-b:70000")).toBeNull();
        expect(parsePsk("")).toBe("");
        expect(parsePsk("abc")).toBeNull();
    });

    it("writes a parseable tunnel with a random 16-hex address", async () => {
        const lib = fakeLib(BASE, ["10.0.0.1:1883", "relay-b:9360", PSK]);
        expect(await new VpnsClientSetup().execute(lib as any, [])).toBe(0);

        const written = lib.fs.writeFile.mock.calls[0][1];
        expect(written).toContain("# admin note");
        const { config, warnings } = parseSysConfigIni(written);
        expect(warnings).toEqual([]);
        expect(config.network.tunnels).toHaveLength(1);
        expect(config.network.tunnels![0]).toMatchObject({
            deviceName: "smqtnltun0",
            broker: "mqtt://10.0.0.1:1883",
            peer: "relay-b:9360",
            psk: PSK,
        });
        expect(config.network.tunnels![0].address).toMatch(/^[0-9a-f]{16}$/);
        expect(lib.fs.chmod).toHaveBeenCalledWith("/etc/sysconfig.conf", 0o600);
    });

    it("replaces the old section without touching the next one", () => {
        const before = "[tunnel.smqtnltun0]\nbroker = mqtt://old\npeer = old:1\n# keep\n\n[device.tft]\nuid = 0\n";
        const next = upsertTunnelSection(before, { broker: "mqtt://new:1", address: "ab", peer: "new:2", psk: "" });

        expect(next).not.toContain("old");
        expect(next).toContain("# keep");
        expect(next).toContain("[device.tft]\nuid = 0");
        expect(next.match(/\[tunnel\.smqtnltun0\]/g)).toHaveLength(1);
    });

    it("writes nothing when not root or input stays invalid", async () => {
        const nonRoot = fakeLib(BASE, [], 1000);
        expect(await new VpnsClientSetup().execute(nonRoot as any, [])).toBe(1);
        expect(nonRoot.fs.writeFile).not.toHaveBeenCalled();

        const bad = fakeLib(BASE, ["x", "y", "z"]);
        expect(await new VpnsClientSetup().execute(bad as any, [])).toBe(1);
        expect(bad.fs.writeFile).not.toHaveBeenCalled();
    });
});
