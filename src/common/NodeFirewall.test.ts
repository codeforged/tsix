import { describe, it, expect } from "vitest";
import { loadNodeFirewall, nodeFirewallBlocks, parseNodeFirewall } from "./NodeFirewall";

const fsWith = (text: string | null, uid = 0, mode = 0o600) => ({
    stat: () => (text === null ? null : { uid, mode }),
    read: () => text,
});

describe("NodeFirewall", () => {
    it("contoh yang seluruhnya dikomentari = mati, tanpa error", () => {
        expect(parseNodeFirewall("# komentar\n[input]\n# allow-port = 24\n")).toEqual({ rules: null, errors: [] });
    });

    it("kutip, daftar, dan huruf besar", () => {
        const { rules, errors } = parseNodeFirewall('[input]\nallow-address = "Tsix-Z", tsix-c\nallow-port = 24, 80\n');
        expect(errors).toEqual([]);
        expect(nodeFirewallBlocks(rules!, "TSIX-Z", 24, false)).toBeNull();
        expect(nodeFirewallBlocks(rules!, "tsix-y", 24, false)).toBe("allow-address");
        expect(nodeFirewallBlocks(rules!, "tsix-c", 22, false)).toBe("allow-port");
    });

    it("nilai allow yang salah ketik menutup, bukan membuka", () => {
        const { rules, errors } = parseNodeFirewall("[input]\nallow-port = 2a\n");
        expect(errors).toHaveLength(1);
        expect(nodeFirewallBlocks(rules!, "a", 24, false)).toBe("allow-port");
    });

    it("pola wildcard sebagian dan section asing dilaporkan", () => {
        expect(parseNodeFirewall("[input]\ndeny-address = tsix-*\n[output]\nx = 1\n").errors).toHaveLength(2);
    });

    it("berkas tidak ada / bukan root / bisa ditulis orang lain", async () => {
        expect(await loadNodeFirewall(fsWith(null))).toEqual({ status: "none" });
        expect((await loadNodeFirewall(fsWith("", 1000))).status).toBe("error");
        expect((await loadNodeFirewall(fsWith("", 0, 0o666))).status).toBe("error");
        expect((await loadNodeFirewall(fsWith("", 0, 0o100644))).status).toBe("ok");
    });
});
