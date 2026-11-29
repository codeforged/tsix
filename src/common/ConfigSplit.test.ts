import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Config } from "./Config";
import { RamFS } from "../vfs/RamFS";
import { codeFsFromVfs } from "./mqtnl2/NetworkCodeFile";
import { createDefaultSysConfig, formatSysConfigIni } from "./SysConfigIni";
import { SYSTEM_CONFIG_PATH, saveSystemConfig } from "./SystemConfigFile";

/**
 * SEC-35: boot dua tahap.
 *   Config.load()       → src/bootloader.conf (host), TANPA efek samping.
 *   Config.loadSystem() → /etc/sysconfig.conf (VFS) setelah root terpasang;
 *                         migrasi src/sysconfig.conf lama terjadi di sini.
 */
let dir: string;

function legacyConfig() {
    const c = createDefaultSysConfig();
    c.kernel.database = "node.db";
    c.shell.defaultHostname = "kebun";
    c.network.interfaces[0].address = "kebun";
    c.network.interfaces[0].password = "rahasia-broker";
    c.network.tunnels = [{ deviceName: "tun0", broker: "mqtt://relay", address: "kebun-tun", defaultPort: 1883, peer: "relay", psk: "ab".repeat(32) }];
    return c;
}

function vfs() {
    const v = new RamFS("t", 0, 0, 0o755);
    v.mkdir("/etc", 0, 0, 0o755);
    return v;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsix-config-"));
    Config.configure({ baseDir: dir });
});
afterEach(() => {
    Config.configure({ baseDir: undefined });
    fs.rmSync(dir, { recursive: true, force: true });
});

const file = (name: string) => path.join(dir, name);

describe("Config dua tahap (SEC-35)", () => {
    it("tanpa bootloader.conf maupun sysconfig.conf → error jelas", () => {
        expect(() => Config.load()).toThrow(/bootloader\.conf/);
    });

    it("hanya sysconfig.conf lama: load() membaca semuanya TANPA menulis apa pun", () => {
        fs.writeFileSync(file("sysconfig.conf"), formatSysConfigIni(legacyConfig()));
        const cfg = Config.load();
        expect(cfg.kernel.database).toBe("node.db");
        expect(cfg.network.interfaces[0].password).toBe("rahasia-broker");
        expect(fs.readdirSync(dir).sort()).toEqual(["sysconfig.conf"]);
    });

    it("migrasi saat loadSystem: bootloader.conf + /etc/sysconfig.conf; berkas lama dipensiunkan tanpa rahasia", async () => {
        fs.writeFileSync(file("sysconfig.conf"), formatSysConfigIni(legacyConfig()));
        const cfg = Config.load();
        const v = vfs();
        const msgs = await Config.loadSystem(codeFsFromVfs(v));
        expect(msgs.join(" ")).toMatch(/migrated/i);

        const boot = fs.readFileSync(file("bootloader.conf"), "utf8");
        expect(boot).toMatch(/^\[kernel\]/m);
        expect(boot).not.toMatch(/^\[(shell|network|iface\.|tunnel\.)/m);
        expect(boot).not.toMatch(/rahasia-broker|abab/);

        expect(v.stat(SYSTEM_CONFIG_PATH).mode & 0o777).toBe(0o600);
        expect(v.read(SYSTEM_CONFIG_PATH)).toMatch(/password = rahasia-broker/);

        expect(fs.existsSync(file("sysconfig.conf"))).toBe(false);
        const retired = fs.readFileSync(file("sysconfig.conf.migrated"), "utf8");
        expect(retired).not.toMatch(/rahasia-broker|abab/);
        expect(retired).toMatch(/defaultHostname = kebun/);

        // Objek yang sama dipakai terus (kernel menyimpan referensinya sejak awal boot).
        expect(Config.get()).toBe(cfg);
        expect(cfg.network.interfaces[0].password).toBe("rahasia-broker");
    });

    it("boot normal: bootloader.conf + VFS; bagian sistem dari VFS", async () => {
        const c = legacyConfig();
        fs.writeFileSync(file("bootloader.conf"), formatSysConfigIni(c, undefined, "boot"));
        const v = vfs();
        c.shell.defaultHostname = "dari-vfs";
        await saveSystemConfig(codeFsFromVfs(v), c);

        const cfg = Config.load();
        expect(cfg.kernel.database).toBe("node.db");
        expect(cfg.shell.defaultHostname).toBe("tsix"); // default sampai VFS dibaca
        await Config.loadSystem(codeFsFromVfs(v));
        expect(cfg.shell.defaultHostname).toBe("dari-vfs");
        expect(cfg.network.tunnels?.[0].psk).toBe("ab".repeat(32));
    });

    it("VFS sudah ada + sysconfig.conf lama masih tertinggal → VFS menang, berkas lama dipensiunkan", async () => {
        const c = legacyConfig();
        fs.writeFileSync(file("bootloader.conf"), formatSysConfigIni(c, undefined, "boot"));
        fs.writeFileSync(file("sysconfig.conf"), formatSysConfigIni(c));
        const v = vfs();
        const inVfs = legacyConfig();
        inVfs.shell.defaultHostname = "vfs-menang";
        await saveSystemConfig(codeFsFromVfs(v), inVfs);

        const cfg = Config.load();
        const msgs = await Config.loadSystem(codeFsFromVfs(v));
        expect(cfg.shell.defaultHostname).toBe("vfs-menang");
        expect(fs.existsSync(file("sysconfig.conf"))).toBe(false);
        expect(msgs.join(" ")).toMatch(/sysconfig\.conf\.migrated/);
    });

    it("VFS ditanam user biasa → tidak dipakai; berkas lama TIDAK dipensiunkan", async () => {
        const c = legacyConfig();
        fs.writeFileSync(file("bootloader.conf"), formatSysConfigIni(c, undefined, "boot"));
        fs.writeFileSync(file("sysconfig.conf"), formatSysConfigIni(c));
        const v = vfs();
        v.touch(SYSTEM_CONFIG_PATH, "[shell]\ndefaultHostname = jahat\n", 1000, 1000, 0o600);

        const cfg = Config.load();
        const msgs = await Config.loadSystem(codeFsFromVfs(v));
        expect(cfg.shell.defaultHostname).toBe("kebun");
        expect(msgs.join(" ")).toMatch(/must be owned by root/);
        expect(fs.existsSync(file("sysconfig.conf"))).toBe(true);
    });

    it("bootloader.conf yang memuat section sistem → diperingatkan, diabaikan", async () => {
        fs.writeFileSync(file("bootloader.conf"), formatSysConfigIni(legacyConfig()));
        const cfg = Config.load();
        const msgs = await Config.loadSystem(codeFsFromVfs(vfs()));
        expect(msgs.join(" ")).toMatch(/\[iface\.smqtnl0\].*bootloader\.conf.*ignored/);
        expect(cfg.network.interfaces[0].password).toBeUndefined();
    });
});
