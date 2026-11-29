import { describe, it, expect } from "vitest";
import { bootloaderForDistro } from "./distro-sysconfig";
import { parseSysConfigIni } from "../../src/common/SysConfigIni";

const DEV = [
    "# konfigurasi builder",
    "[kernel]",
    "version = 1.0",
    "database = system.db",
    "",
    "[logger]",
    "logFile = jsix.log",
    "",
    "[shell]",
    "defaultHostname = wintsix",
    "",
    "[network]",
    "interfaces = smqtnl0",
    "defaultDevice = smqtnl0",
    "",
    "[iface.smqtnl0]",
    "broker = mqtt://192.168.1.204",
    "address = wintsix",
    "password = rahasia-broker",
    "",
    "[tunnel.tun0]",
    "broker   = mqtt://192.168.1.191",
    "psk = 81ff71ed574e54597690ae7b04e4ef5fc87497fe10b6b037cb031af7c7d67619",
    "",
    "[scheduler]",
    "defaultShell = tsh.ts",
    "",
].join("\r\n");

describe("distro: hanya bootloader.conf yang dikemas (SEC-35)", () => {
    const out = bootloaderForDistro(DEV);

    it("hanya section boot; tidak ada jaringan, tunnel, hostname, rahasia", () => {
        expect(out).not.toMatch(/^\[(shell|network|iface\.|tunnel\.)/m);
        expect(out).not.toMatch(/wintsix|192\.168|rahasia-broker|81ff71ed/);
    });

    it("section boot tetap utuh (termasuk yang letaknya setelah section sistem), CRLF", () => {
        const { config, warnings } = parseSysConfigIni(out);
        expect(warnings).toEqual([]);
        expect(config.kernel.database).toBe("system.db");
        expect(config.logger.logFile).toBe("jsix.log");
        expect(config.scheduler.defaultShell).toBe("tsh.ts");
        expect(out).toContain("\r\n");
    });

    it("header builder diganti header bootloader.conf", () => {
        expect(out).not.toContain("# konfigurasi builder");
        expect(out).toMatch(/^# src\/bootloader\.conf/);
    });
});
