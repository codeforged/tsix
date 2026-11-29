import { describe, it, expect } from "vitest";
import {
    createDefaultSysConfig,
    formatSysConfigIni,
    misplacedSections,
    mergeSysConfig,
    parseSysConfigIni,
    stripSecretLines,
} from "./SysConfigIni";

/**
 * SEC-35: konfigurasi node dipecah dua.
 *   - bootloader.conf (host): [kernel] [logger] [scheduler] — dibutuhkan SEBELUM root terpasang.
 *   - /etc/sysconfig.conf (VFS, root 0600): [shell] [network] [iface.*] [tunnel.*] [device.*].
 */
function sample() {
    const cfg = createDefaultSysConfig();
    cfg.kernel.database = "node.db";
    cfg.shell.defaultHostname = "kebun";
    cfg.network.interfaces[0].address = "kebun";
    cfg.network.interfaces[0].password = "rahasia-broker";
    cfg.network.tunnels = [{ deviceName: "tun0", broker: "mqtt://relay", address: "kebun-tun", defaultPort: 1883, peer: "relay", psk: "ab".repeat(32) }];
    cfg.devices = { tft: { mode: 0o666, uid: 0, gid: 0 } };
    return cfg;
}

describe("SysConfigIni — bagian boot vs sistem (SEC-35)", () => {
    it("format 'boot' hanya berisi kernel/logger/scheduler, tanpa rahasia", () => {
        const text = formatSysConfigIni(sample(), undefined, "boot");
        expect(text).toMatch(/\[kernel\]/);
        expect(text).toMatch(/\[logger\]/);
        expect(text).toMatch(/\[scheduler\]/);
        expect(text).not.toMatch(/\[shell\]|\[network\]|\[iface\.|\[tunnel\.|\[device\./);
        expect(text).not.toMatch(/rahasia|abab/);
    });

    it("format 'system' berisi sisanya, tanpa kernel/logger/scheduler", () => {
        const text = formatSysConfigIni(sample(), undefined, "system");
        expect(text).not.toMatch(/\[kernel\]|\[logger\]|\[scheduler\]/);
        expect(text).toMatch(/\[shell\]/);
        expect(text).toMatch(/\[iface\.smqtnl0\]/);
        expect(text).toMatch(/password = rahasia-broker/);
        expect(text).toMatch(/\[tunnel\.tun0\]/);
        expect(text).toMatch(/\[device\.tft\]/);
    });

    it("merge(boot, system) = konfigurasi utuh yang sama", () => {
        const cfg = sample();
        const boot = parseSysConfigIni(formatSysConfigIni(cfg, undefined, "boot")).config;
        const system = parseSysConfigIni(formatSysConfigIni(cfg, undefined, "system")).config;
        const merged = mergeSysConfig(boot, system);
        expect(merged).toEqual(parseSysConfigIni(formatSysConfigIni(cfg)).config);
        expect(merged.kernel.database).toBe("node.db");
        expect(merged.network.interfaces[0].password).toBe("rahasia-broker");
    });

    it("section di berkas yang salah terdeteksi", () => {
        const all = formatSysConfigIni(sample());
        expect(misplacedSections(all, "boot")).toEqual(
            expect.arrayContaining(["shell", "network", "iface.smqtnl0", "tunnel.tun0", "device.tft"]),
        );
        expect(misplacedSections(all, "system")).toEqual(["kernel", "logger", "scheduler"]);
        expect(misplacedSections(formatSysConfigIni(sample(), undefined, "boot"), "boot")).toEqual([]);
    });

    it("stripSecretLines: password/psk/networkCode dibuang (juga yang dikomentari), sisanya utuh", () => {
        const text = [
            "[iface.smqtnl0]",
            "broker = mqtt://x",
            "password = p1",
            "# password = p0",
            "networkCode = tsixnet2-x",
            "[tunnel.tun0]",
            "psk = abcd",
            ";psk=old",
            "peer = relay",
        ].join("\r\n");
        const out = stripSecretLines(text);
        expect(out).not.toMatch(/p1|p0|abcd|old|tsixnet2/);
        expect(out).toContain("broker = mqtt://x");
        expect(out).toContain("peer = relay");
        expect(out).toContain("\r\n");
    });
});
