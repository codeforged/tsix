import { describe, it, expect } from "vitest";
import { Utf8ByteDecoder } from "./Utf8ByteDecoder";

/** Byte UTF-8 dari teks, dalam bentuk string byte VFS (1 char = 1 byte). */
const bytes = (text: string) => Buffer.from(text, "utf8").toString("latin1");

describe("Utf8ByteDecoder — byte UTF-8 di output terminal (bug karakter rusak)", () => {
    it("byte UTF-8 (cat berkas VFS) menjadi karakter: — · … → ✓", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push(bytes("sysconfig.conf — konfigurasi · a … b → ✓"))).toBe(
            "sysconfig.conf — konfigurasi · a … b → ✓",
        );
    });

    it("teks Unicode biasa dan ASCII tidak berubah", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push("Halo — dunia ✓ \x1b[32mOK\x1b[0m\r\n")).toBe("Halo — dunia ✓ \x1b[32mOK\x1b[0m\r\n");
    });

    it("rangkaian yang terpotong antar write disambung", () => {
        const d = new Utf8ByteDecoder();
        const b = bytes("a—b");
        expect(d.push(b.slice(0, 2))).toBe("a"); // 'a' + byte pertama em dash ditahan
        expect(d.push(b.slice(2))).toBe("—b");
    });

    it("byte yang bukan UTF-8 valid dibiarkan apa adanya (biner/latin1)", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push("ÿþ x \u0080 y")).toBe("ÿþ x \u0080 y");
        // lead byte diikuti non-continuation: dibiarkan
        expect(d.push("é z")).toBe("é z");
    });

    it("sisa tertahan bisa di-flush (tidak ada lanjutan)", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push("okâ\u0080")).toBe("ok");
        expect(d.flush()).toBe("â\u0080");
        expect(d.flush()).toBe("");
    });

    it("overlong / surrogate tidak di-decode", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push("À¯")).toBe("À¯"); // overlong '/'
        expect(d.push("í \u0080")).toBe("í \u0080"); // surrogate D800
    });

    it("emoji 4 byte", () => {
        const d = new Utf8ByteDecoder();
        expect(d.push(bytes("x 🌱 y"))).toBe("x 🌱 y");
    });
});
