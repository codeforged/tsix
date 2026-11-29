import { describe, it, expect } from "vitest";
import { RamFS } from "../vfs/RamFS";
import { codeFsFromVfs } from "./mqtnl2/NetworkCodeFile";
import { createDefaultSysConfig } from "./SysConfigIni";
import { SYSTEM_CONFIG_PATH, loadSystemConfig, saveSystemConfig } from "./SystemConfigFile";

function vfs() {
    const v = new RamFS("t", 0, 0, 0o755);
    v.mkdir("/etc", 0, 0, 0o755);
    return v;
}

function cfg() {
    const c = createDefaultSysConfig();
    c.shell.defaultHostname = "kebun";
    c.network.interfaces[0].address = "kebun";
    c.network.interfaces[0].password = "rahasia";
    return c;
}

describe("/etc/sysconfig.conf di VFS (SEC-35)", () => {
    it("tidak ada berkas → status none", async () => {
        expect((await loadSystemConfig(codeFsFromVfs(vfs()))).status).toBe("none");
    });

    it("save → load: root 0600, isi bagian sistem saja, rahasia kembali utuh", async () => {
        const v = vfs();
        await saveSystemConfig(codeFsFromVfs(v), cfg());
        const st = v.stat(SYSTEM_CONFIG_PATH);
        expect(st.uid).toBe(0);
        expect(st.mode & 0o777).toBe(0o600);
        const text = v.read(SYSTEM_CONFIG_PATH)!;
        expect(text).not.toMatch(/^\[kernel\]/m);
        expect(text).toMatch(/^\[iface\.smqtnl0\]/m);
        const r = await loadSystemConfig(codeFsFromVfs(v));
        expect(r.status).toBe("ok");
        if (r.status !== "ok") return;
        expect(r.config.shell.defaultHostname).toBe("kebun");
        expect(r.config.network.interfaces[0].password).toBe("rahasia");
    });

    it("bukan milik root → error (konfigurasi tanaman user biasa tidak dipakai)", async () => {
        const v = vfs();
        v.touch(SYSTEM_CONFIG_PATH, "[shell]\ndefaultHostname = jahat\n", 1000, 1000, 0o600);
        const r = await loadSystemConfig(codeFsFromVfs(v));
        expect(r.status).toBe("error");
    });

    it("bukan milik root tapi trustOwnership (root mode host) → dipakai dengan peringatan", async () => {
        const v = vfs();
        v.touch(SYSTEM_CONFIG_PATH, "[shell]\ndefaultHostname = kebun\n", 1000, 1000, 0o600);
        const r = await loadSystemConfig(codeFsFromVfs(v), { trustOwnership: true });
        expect(r.status).toBe("ok");
        expect(r.warnings.join(" ")).toMatch(/owner/i);
    });

    it("terbaca user lain → diperbaiki ke 0600 dan diperingatkan (rahasia mungkin bocor)", async () => {
        const v = vfs();
        await saveSystemConfig(codeFsFromVfs(v), cfg());
        v.chmod(SYSTEM_CONFIG_PATH, 0o644);
        const r = await loadSystemConfig(codeFsFromVfs(v));
        expect(r.status).toBe("ok");
        expect(r.warnings.join(" ")).toMatch(/0600/);
        expect(v.stat(SYSTEM_CONFIG_PATH).mode & 0o777).toBe(0o600);
    });

    it("section boot di berkas VFS → diperingatkan dan diabaikan", async () => {
        const v = vfs();
        v.touch(SYSTEM_CONFIG_PATH, "[kernel]\ndatabase = lain.db\n[shell]\ndefaultHostname = kebun\n", 0, 0, 0o600);
        const r = await loadSystemConfig(codeFsFromVfs(v));
        expect(r.status).toBe("ok");
        expect(r.warnings.join(" ")).toMatch(/\[kernel\].*bootloader\.conf/);
    });
});
