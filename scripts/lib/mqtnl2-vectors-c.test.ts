import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as path from "path";
import * as fs from "fs";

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

describe("app Flutter: salinan vektor uji sama dengan sumbernya", () => {
    const root = path.resolve(__dirname, "../..");
    const copy = path.join(root, "flutter/test/fixtures/mqtnl2_test_vectors.json");
    // flutter/ repo terpisah; uji hanya bila ada di checkout ini.
    const dashCopy = path.join(root, "flutter/test/fixtures/dash2_test_vectors.json");
    it.skipIf(!fs.existsSync(dashCopy))("flutter/test/fixtures/dash2_test_vectors.json == scripts/fixtures/dash2-test-vectors.json (SEC-04)", () => {
        const src = JSON.parse(fs.readFileSync(path.join(root, "scripts/fixtures/dash2-test-vectors.json"), "utf8"));
        expect(JSON.parse(fs.readFileSync(dashCopy, "utf8"))).toEqual(src);
    });

    it.skipIf(!fs.existsSync(copy))("flutter/test/fixtures/mqtnl2_test_vectors.json == test-vectors.json", () => {
        const src = JSON.parse(fs.readFileSync(path.join(root, "src/common/mqtnl2/test-vectors.json"), "utf8"));
        expect(JSON.parse(fs.readFileSync(copy, "utf8"))).toEqual(src);
    });
});
