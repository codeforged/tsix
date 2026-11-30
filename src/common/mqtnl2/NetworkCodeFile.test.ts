import { describe, it, expect } from "vitest";
import { RamFS } from "../../vfs/RamFS";
import { BKFS } from "../../vfs/BKFS";
import { encodeJoinCode } from "./Mqtnl2Keys";
import {
    loadTunnelNetwork,
    codeFsFromVfs,
    loadNetworkCode as loadRaw,
    mqtnl2AddressProblem,
    networkCodePath,
    saveNetworkCode as saveRaw,
    removeNetworkCode as removeRaw,
    MQTNL2_DIR,
} from "./NetworkCodeFile";

const loadNetworkCode = (v: any, d: string) => loadRaw(codeFsFromVfs(v), d);
const saveNetworkCode = (v: any, d: string, c: string) => saveRaw(codeFsFromVfs(v), d, c);
const removeNetworkCode = (v: any, d: string) => removeRaw(codeFsFromVfs(v), d);

const SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const CODE = encodeJoinCode(SECRET);

function fsWithDir(): RamFS {
    const fs = new RamFS("test", 0, 0, 0o755);
    fs.mkdir("/etc", 0, 0, 0o755);
    return fs;
}

describe("kode jaringan MQTNL2 di VFS: /etc/mqtnl2/<iface>.code (SEC-21c)", () => {
    it("tidak ada berkas → interface tetap MQTNL 1.x", async () => {
        expect(await loadNetworkCode(fsWithDir(), "smqtnl0")).toEqual({ status: "none" });
    });

    it("save → load: root:root 0600, direktori 0700, secret kembali utuh", async () => {
        const fs = fsWithDir();
        await saveNetworkCode(fs, "smqtnl0", CODE);
        const st = await fs.stat(networkCodePath("smqtnl0"));
        expect(st.uid).toBe(0);
        expect(st.mode & 0o777).toBe(0o600);
        expect((await fs.stat(MQTNL2_DIR)).mode & 0o777).toBe(0o700);
        const r = await loadNetworkCode(fs, "smqtnl0");
        expect(r.status).toBe("ok");
        if (r.status === "ok") expect(r.secret.equals(SECRET)).toBe(true);
    });

    it("berkas bukan milik root → ditolak (jaringan pilihan penyerang)", async () => {
        const fs = fsWithDir();
        fs.mkdir(MQTNL2_DIR, 0, 0, 0o700);
        fs.touch(networkCodePath("smqtnl0"), CODE + "\n", 1000, 1000, 0o600);
        const r = await loadNetworkCode(fs, "smqtnl0");
        expect(r.status).toBe("error");
    });

    it("berkas terbaca group/other → ditolak (rahasia bocor)", async () => {
        const fs = fsWithDir();
        fs.mkdir(MQTNL2_DIR, 0, 0, 0o700);
        fs.touch(networkCodePath("smqtnl0"), CODE + "\n", 0, 0, 0o644);
        const r = await loadNetworkCode(fs, "smqtnl0");
        expect(r.status).toBe("error");
        if (r.status === "error") expect(r.reason).toMatch(/0600/);
    });

    it("isi rusak → error (interface dimatikan, bukan turun ke 1.x)", async () => {
        const fs = fsWithDir();
        await saveNetworkCode(fs, "smqtnl0", CODE);
        fs.touch(networkCodePath("smqtnl0"), "tsixnet2-rusak\n", 0, 0, 0o600);
        expect((await loadNetworkCode(fs, "smqtnl0")).status).toBe("error");
    });

    it("save menolak kode tidak valid; nama interface aneh ditolak", async () => {
        const fs = fsWithDir();
        await expect(saveNetworkCode(fs, "smqtnl0", "bukan-kode")).rejects.toThrow();
        await expect(saveNetworkCode(fs, "../shadow", CODE)).rejects.toThrow();
    });

    it("save menimpa berkas lama tetap 0600; remove menghapusnya", async () => {
        const fs = fsWithDir();
        await saveNetworkCode(fs, "smqtnl0", CODE);
        fs.chmod(networkCodePath("smqtnl0"), 0o644);
        await saveNetworkCode(fs, "smqtnl0", CODE);
        expect((await fs.stat(networkCodePath("smqtnl0"))).mode & 0o777).toBe(0o600);
        expect(await removeNetworkCode(fs, "smqtnl0")).toBe(true);
        expect(await loadNetworkCode(fs, "smqtnl0")).toEqual({ status: "none" });
        expect(await removeNetworkCode(fs, "smqtnl0")).toBe(false);
    });

    it("BKFS (system.db): save menimpa berkas lama yang longgar, hasil tetap root 0600", async () => {
        const db = new BKFS(":memory:");
        db.mkdir("/etc", 0, 0, 0o755);
        db.mkdir(MQTNL2_DIR, 0, 0, 0o755);
        db.touch(networkCodePath("smqtnl0"), "lama\n", 1000, 1000, 0o644);
        await saveNetworkCode(db, "smqtnl0", CODE);
        const st = db.stat(networkCodePath("smqtnl0"));
        expect(st.uid).toBe(0);
        expect(st.mode & 0o777).toBe(0o600);
        expect(db.stat(MQTNL2_DIR).mode & 0o777).toBe(0o700);
        const r = await loadNetworkCode(db, "smqtnl0");
        expect(r.status).toBe("ok");
        db.close();
    });

    it("alamat untuk MQTNL2: huruf besar/spasi ditolak dengan saran", () => {
        expect(mqtnl2AddressProblem("kebun_2")).toBeNull();
        expect(mqtnl2AddressProblem("Kebun")).toMatch(/kebun/);
        expect(mqtnl2AddressProblem("a b")).toBeTruthy();
    });
});

describe("loadTunnelNetwork: kode untuk interface tunnel", () => {
    const A = Buffer.alloc(32, 1);
    const B = Buffer.alloc(32, 2);
    function setup() {
        const vfs = new RamFS("t", 0, 0, 0o755);
        vfs.mkdir("/etc", 0, 0, 0o755);
        const cfs = codeFsFromVfs(vfs);
        return { vfs, cfs, save: (dev: string, s: Buffer) => saveRaw(cfs, dev, encodeJoinCode(s)) };
    }
    const secretOf = (r: any) => (r.status === "ok" ? r.secret : null);

    it("tanpa berkas sendiri: memakai kode node, urut sesuai kandidat", async () => {
        const t = setup();
        await t.save("smqtnl0", A);
        await t.save("smqtnl1", B);
        expect(secretOf(await loadTunnelNetwork(t.cfs, "tun0", ["smqtnl1", "smqtnl0"]))).toEqual(B);
        expect(secretOf(await loadTunnelNetwork(t.cfs, "tun0", ["tidak-ada", "smqtnl0"]))).toEqual(A);
    });

    it("berkas sendiri mengalahkan kode node", async () => {
        const t = setup();
        await t.save("smqtnl0", A);
        await t.save("tun0", B);
        expect(secretOf(await loadTunnelNetwork(t.cfs, "tun0", ["smqtnl0"]))).toEqual(B);
    });

    it("tidak ada kode sama sekali: none; berkas rusak: error, tidak loncat ke jaringan lain", async () => {
        const t = setup();
        expect((await loadTunnelNetwork(t.cfs, "tun0", ["smqtnl0"])).status).toBe("none");
        await t.save("smqtnl0", A);
        await t.save("smqtnl1", B);
        t.vfs.chmod(networkCodePath("smqtnl0"), 0o644);
        expect((await loadTunnelNetwork(t.cfs, "tun0", ["smqtnl0", "smqtnl1"])).status).toBe("error");
        await t.save("tun0", A);
        t.vfs.chmod(networkCodePath("tun0"), 0o644);
        expect((await loadTunnelNetwork(t.cfs, "tun0", ["smqtnl1"])).status).toBe("error");
    });
});
