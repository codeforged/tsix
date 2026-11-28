import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as path from "path";

/**
 * Firmware menguji dirinya dengan mqtnl2_vectors.h (varian mqtnl2-selftest).
 * Header itu harus selalu sama dengan test-vectors.json yang dipakai uji node,
 * kalau tidak device bisa "lulus" terhadap vektor lama.
 */
describe("firmware: mqtnl2_vectors.h sinkron dengan test-vectors.json", () => {
    it("scripts/mqtnl2-vectors-c.ts --check lulus", () => {
        const root = path.resolve(__dirname, "../..");
        const out = execFileSync(process.execPath, ["-r", "esbuild-register", "scripts/mqtnl2-vectors-c.ts", "--check"], {
            cwd: root,
            encoding: "utf8",
        });
        expect(out).toContain("OK");
    });
});
