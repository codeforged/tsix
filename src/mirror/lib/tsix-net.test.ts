import { describe, it, expect } from "vitest";
import { RamFS } from "../../vfs/RamFS";
import { codeFsFromVfs, networkCodePath, MQTNL2_DIR } from "@common/mqtnl2/NetworkCodeFile";
import { decodeJoinCode, deriveNetwork, encodeJoinCode } from "@common/mqtnl2/Mqtnl2Keys";
import { runTsixNet, NetIface } from "./tsix-net";

const SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const CODE = encodeJoinCode(SECRET);
const NETID = deriveNetwork(SECRET).networkIdText;

function setup(ifaces: NetIface[] = [{ deviceName: "smqtnl0", address: "kebun" }], isRoot = true) {
    const vfs = new RamFS("t", 0, 0, 0o755);
    vfs.mkdir("/etc", 0, 0, 0o755);
    const out: string[] = [];
    const ctx = {
        fs: { ...codeFsFromVfs(vfs), list: (d: string) => (vfs.ls(d) || []).map((e: any) => e.name) },
        interfaces: ifaces,
        isRoot,
        print: (s: string) => void out.push(s),
    };
    const run = (...args: string[]) => runTsixNet(args, ctx);
    const text = () => out.join("");
    return { vfs, run, text, out };
}

describe("tsix-net (SEC-21c): kelola kode jaringan MQTNL2 di /etc/mqtnl2", () => {
    it("bukan root → ditolak, tidak ada berkas dibuat", async () => {
        const t = setup(undefined, false);
        expect(await t.run("create")).not.toBe(0);
        expect(t.text()).toMatch(/root/);
        expect(t.vfs.exists(MQTNL2_DIR)).toBe(false);
    });

    it("create: kode baru untuk semua interface (sama), root 0600, minta restart", async () => {
        const t = setup([
            { deviceName: "smqtnl0", address: "kebun" },
            { deviceName: "smqtnl1", address: "kebun_2" },
        ]);
        expect(await t.run("create")).toBe(0);
        const a = t.vfs.read(networkCodePath("smqtnl0"))!.trim();
        const b = t.vfs.read(networkCodePath("smqtnl1"))!.trim();
        expect(a).toBe(b);
        expect("secret" in decodeJoinCode(a)).toBe(true);
        expect(t.vfs.stat(networkCodePath("smqtnl0")).mode & 0o777).toBe(0o600);
        expect(t.text()).toContain(a);
        expect(t.text()).toMatch(/reboot/i);
    });

    it("create tidak menimpa jaringan yang ada tanpa --force", async () => {
        const t = setup();
        await t.run("join", CODE);
        expect(await t.run("create")).not.toBe(0);
        expect(t.vfs.read(networkCodePath("smqtnl0"))!.trim()).toBe(CODE);
        expect(await t.run("create", "--force")).toBe(0);
        expect(t.vfs.read(networkCodePath("smqtnl0"))!.trim()).not.toBe(CODE);
    });

    it("join: kode dinormalisasi; salah ketik ditolak", async () => {
        const t = setup();
        expect(await t.run("join", CODE.toUpperCase())).toBe(0);
        expect(t.vfs.read(networkCodePath("smqtnl0"))!.trim()).toBe(CODE);
        const t2 = setup();
        const typo = CODE.slice(0, -1) + (CODE.endsWith("a") ? "b" : "a");
        expect(await t2.run("join", typo)).not.toBe(0);
        expect(t2.vfs.exists(networkCodePath("smqtnl0"))).toBe(false);
    });

    it("join ke satu interface saja", async () => {
        const t = setup([
            { deviceName: "smqtnl0", address: "kebun" },
            { deviceName: "smqtnl1", address: "kebun_2" },
        ]);
        expect(await t.run("join", CODE, "smqtnl1")).toBe(0);
        expect(t.vfs.exists(networkCodePath("smqtnl0"))).toBe(false);
        expect(t.vfs.exists(networkCodePath("smqtnl1"))).toBe(true);
    });

    it("interface tidak dikenal → error; alamat tidak sah MQTNL2 → error", async () => {
        const t = setup();
        expect(await t.run("join", CODE, "eth9")).not.toBe(0);
        const t2 = setup([{ deviceName: "smqtnl0", address: "Kebun" }]);
        expect(await t2.run("join", CODE)).not.toBe(0);
        expect(t2.text()).toMatch(/kebun/);
        expect(t2.vfs.exists(networkCodePath("smqtnl0"))).toBe(false);
    });

    it("tanpa nama: tunnel tidak diberi berkas sendiri (memakai kode node)", async () => {
        const t = setup([
            { deviceName: "smqtnl0", address: "kebun" },
            { deviceName: "tun0", address: "kebun-tun", tunnel: true },
        ]);
        expect(await t.run("join", CODE)).toBe(0);
        expect(t.vfs.exists(networkCodePath("tun0"))).toBe(false);
    });

    it("tunnel bisa diberi jaringan sendiri dengan menyebut namanya", async () => {
        const t = setup([
            { deviceName: "smqtnl0", address: "kebun", networkId: NETID },
            { deviceName: "tun0", address: "kebun-tun", tunnel: true, networkId: NETID },
        ]);
        await t.run("join", CODE, "smqtnl0");
        t.out.length = 0;
        expect(await t.run("status")).toBe(0);
        expect(t.text()).toMatch(/tun0.*MQTNL2/);
        expect(t.text()).not.toContain("configured: MQTNL 1.x");

        expect(await t.run("join", CODE, "tun0")).toBe(0);
        expect(t.vfs.exists(networkCodePath("tun0"))).toBe(true);
        t.out.length = 0;
        expect(await t.run("leave", "tun0")).toBe(0);
        expect(t.vfs.exists(networkCodePath("tun0"))).toBe(false);
        expect(t.text()).toMatch(/node's network/);
        expect(t.text()).not.toContain("1.x");
    });

    it("show: mencetak kode dan networkId", async () => {
        const t = setup();
        await t.run("join", CODE);
        t.out.length = 0;
        expect(await t.run("show")).toBe(0);
        expect(t.text()).toContain(CODE);
        expect(t.text()).toContain(NETID);
    });

    it("show --qr: QR berisi kode bergabung persis (untuk dipindai app)", async () => {
        const t = setup();
        await t.run("join", CODE);
        t.out.length = 0;
        expect(await t.run("show", "--qr")).toBe(0);
        const s = t.text();
        expect(s).toContain(CODE);
        expect(s).toMatch(/[▀▄█]/);
        const { encodeQr, qrToTerminal } = await import("@common/QrCode");
        expect(s).toContain(qrToTerminal(encodeQr(CODE)));
        // Tanpa --qr tidak ada QR.
        t.out.length = 0;
        await t.run("show");
        expect(t.text()).not.toMatch(/[▀▄█]/);
    });

    it("status: berkas vs yang sedang berjalan (perlu reboot), berkas rusak terlihat", async () => {
        const t = setup([
            { deviceName: "smqtnl0", address: "kebun", networkId: NETID },
            { deviceName: "smqtnl1", address: "kebun_2" },
        ]);
        await t.run("join", CODE, "smqtnl0");
        await t.run("join", CODE, "smqtnl1");
        t.vfs.touch(networkCodePath("smqtnl2"), CODE + "\n", 0, 0, 0o644); // interface mati karena izin
        t.out.length = 0;
        expect(await t.run()).toBe(0);
        const s = t.text();
        expect(s).toMatch(/smqtnl0.*MQTNL2/);
        expect(s).toMatch(/smqtnl1[\s\S]*reboot/i);
        expect(s).toMatch(/smqtnl2[\s\S]*0600/);
        expect(s).not.toContain(CODE); // status tidak mencetak rahasia
    });

    it("leave: berkas dihapus, kembali ke MQTNL 1.x", async () => {
        const t = setup();
        await t.run("join", CODE);
        expect(await t.run("leave")).toBe(0);
        expect(t.vfs.exists(networkCodePath("smqtnl0"))).toBe(false);
        expect(t.text()).toMatch(/1\.x/);
    });

    it("rotate: kode baru menggantikan yang lama, dengan peringatan", async () => {
        const t = setup();
        await t.run("join", CODE);
        expect(await t.run("rotate")).toBe(0);
        const now = t.vfs.read(networkCodePath("smqtnl0"))!.trim();
        expect(now).not.toBe(CODE);
        expect(t.text()).toMatch(/every|all/i);
    });

    it("perintah tidak dikenal / --help", async () => {
        const t = setup();
        expect(await t.run("frobnicate")).not.toBe(0);
        expect(await t.run("--help")).toBe(0);
        expect(t.text()).toMatch(/Usage: tsix-net/);
    });
});
