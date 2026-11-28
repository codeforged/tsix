import { describe, it, expect } from "vitest";
import { scrubSysconfigForDistro } from "./distro-sysconfig";
import { parseSysConfigIni } from "../../src/common/SysConfigIni";

const DEV = [
    "# konfigurasi builder",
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
    "username = andri",
    "password = rahasia-broker",
    "# password = rahasia-lama",
    "networkCode = tsixnet2-abc",
    "defaultPort = 1883",
    "",
    "[tunnel.tun0]",
    "broker   = mqtt://192.168.1.191",
    "address  = wintsix-tun",
    "psk = 81ff71ed574e54597690ae7b04e4ef5fc87497fe10b6b037cb031af7c7d67619",
    "# broker = mqtt://192.168.1.191",
    "",
    "[kernel]",
    "version = 1.0",
    "",
].join("\r\n");

describe("distro: sysconfig.conf builder tidak membawa rahasia / identitas node", () => {
    const out = scrubSysconfigForDistro(DEV);

    it("password broker, PSK tunnel, networkCode (aktif maupun dikomentari) dibuang", () => {
        expect(out).not.toMatch(/rahasia/);
        expect(out).not.toMatch(/81ff71ed/);
        expect(out).not.toMatch(/networkCode/);
    });

    it("seksi [tunnel.*] milik node builder dibuang seluruhnya", () => {
        expect(out).not.toMatch(/\[tunnel\./);
        expect(out).not.toMatch(/wintsix-tun|192\.168\.1\.191/);
    });

    it("hostname & alamat builder diganti default (installer meminta nama unik)", () => {
        expect(out).not.toMatch(/wintsix/);
        const { config } = parseSysConfigIni(out);
        expect(config.shell.defaultHostname).toBe("tsix");
        expect(config.network.interfaces[0].address).toBe("tsix");
    });

    it("sisanya utuh: broker, username, port, seksi lain, komentar, CRLF", () => {
        expect(out).toContain("broker = mqtt://192.168.1.204");
        expect(out).toContain("username = andri");
        expect(out).toContain("defaultPort = 1883");
        expect(out).toContain("[kernel]");
        expect(out).toContain("# konfigurasi builder");
        expect(out).toContain("\r\n");
    });
});
