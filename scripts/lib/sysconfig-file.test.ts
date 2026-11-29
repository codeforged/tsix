import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BKFS } from "../../src/vfs/BKFS";
import { createDefaultSysConfig, formatSysConfigIni } from "../../src/common/SysConfigIni";
import { codeFsFromVfs } from "../../src/common/mqtnl2/NetworkCodeFile";
import { SYSTEM_CONFIG_PATH, saveSystemConfig } from "../../src/common/SystemConfigFile";
import { readInstallerConfig, retireLegacyHostConfig, writeBootloader } from "./sysconfig-file";

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsix-inst-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function legacy() {
    const c = createDefaultSysConfig();
    c.kernel.database = "node.db";
    c.shell.defaultHostname = "kebun";
    c.network.interfaces[0].password = "rahasia-broker";
    return c;
}

describe("installer: bootloader.conf (host) + /etc/sysconfig.conf (VFS) — SEC-35", () => {
    it("writeBootloader: hanya bagian boot, tanpa rahasia", () => {
        const file = path.join(dir, "bootloader.conf");
        writeBootloader(file, legacy());
        const text = fs.readFileSync(file, "utf8");
        expect(text).toMatch(/^database = node\.db/m);
        expect(text).not.toMatch(/^\[(shell|network|iface\.)/m);
        expect(text).not.toMatch(/rahasia-broker/);
    });

    it("readInstallerConfig: berkas lama dipakai sebagai default prompt", () => {
        fs.writeFileSync(path.join(dir, "sysconfig.conf"), formatSysConfigIni(legacy()));
        const { config } = readInstallerConfig(dir, createDefaultSysConfig());
        expect(config.shell.defaultHostname).toBe("kebun");
        expect(config.kernel.database).toBe("node.db");
    });

    it("readInstallerConfig: bootloader.conf + /etc/sysconfig.conf dari system.db yang ada", async () => {
        // Tata letak proyek: <root>/src/bootloader.conf, <root>/node.db
        const src = path.join(dir, "src");
        const c = legacy();
        writeBootloader(path.join(src, "bootloader.conf"), c);
        const db = new BKFS(path.join(dir, "node.db"));
        db.mkdir("/etc", 0, 0, 0o755);
        c.shell.defaultHostname = "dari-db";
        await saveSystemConfig(codeFsFromVfs(db), c);
        db.close();

        const { config } = readInstallerConfig(src, createDefaultSysConfig());
        expect(config.kernel.database).toBe("node.db");
        expect(config.shell.defaultHostname).toBe("dari-db");
        expect(config.network.interfaces[0].password).toBe("rahasia-broker");
    });

    it("sysconfig.json usang diabaikan bila bootloader.conf sudah ada (sama dengan kernel)", () => {
        const old = legacy();
        old.shell.defaultHostname = "dari-json";
        fs.writeFileSync(path.join(dir, "sysconfig.json"), JSON.stringify(old));
        expect(readInstallerConfig(dir, createDefaultSysConfig()).config.shell.defaultHostname).toBe("dari-json");
        writeBootloader(path.join(dir, "bootloader.conf"), legacy());
        expect(readInstallerConfig(dir, createDefaultSysConfig()).config.shell.defaultHostname).not.toBe("dari-json");
    });

    it("retireLegacyHostConfig: sysconfig.conf → .migrated tanpa rahasia; tidak ada → no-op", () => {
        expect(retireLegacyHostConfig(dir)).toBeNull();
        fs.writeFileSync(path.join(dir, "sysconfig.conf"), formatSysConfigIni(legacy()));
        const retired = retireLegacyHostConfig(dir);
        expect(retired).toBe(path.join(dir, "sysconfig.conf.migrated"));
        expect(fs.existsSync(path.join(dir, "sysconfig.conf"))).toBe(false);
        const text = fs.readFileSync(retired!, "utf8");
        expect(text).not.toMatch(/rahasia-broker/);
        expect(text).toMatch(/defaultHostname = kebun/);
    });

    it("SYSTEM_CONFIG_PATH tetap /etc/sysconfig.conf", () => {
        expect(SYSTEM_CONFIG_PATH).toBe("/etc/sysconfig.conf");
    });
});
