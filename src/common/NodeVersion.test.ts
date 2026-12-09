import { describe, it, expect } from "vitest";
import { assertSupportedNode, meetsMinNode, MIN_NODE_VERSION } from "./NodeVersion";

describe("NodeVersion", () => {
    it("menerima 22.15 ke atas", () => {
        for (const v of ["22.15.0", "22.15.1", "22.20.3", "v22.15.0", "23.0.0", "24.1.2", "26.14.0"]) {
            expect(meetsMinNode(v), v).toBe(true);
        }
    });

    it("menolak versi di bawah 22.15", () => {
        for (const v of ["22.14.9", "22.0.0", "20.19.0", "18.20.4", "v21.7.3"]) {
            expect(meetsMinNode(v), v).toBe(false);
        }
    });

    it("menolak format yang tidak dikenal (fail closed)", () => {
        for (const v of ["", "abc", "22", "v"]) {
            expect(meetsMinNode(v), JSON.stringify(v)).toBe(false);
        }
    });

    it("assertSupportedNode melempar dengan pesan yang menyebut syarat dan versi", () => {
        expect(() => assertSupportedNode("20.19.0")).toThrow(`>= ${MIN_NODE_VERSION}`);
        expect(() => assertSupportedNode("20.19.0")).toThrow("20.19.0");
        expect(() => assertSupportedNode("22.15.0")).not.toThrow();
    });

    it("Node yang menjalankan test ini memenuhi syarat", () => {
        expect(() => assertSupportedNode()).not.toThrow();
    });
});
