import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Distro twrapper hanya membawa berkas installer yang terdaftar di
 * `INSTALLER_FILES` (scripts/twrapper/build.ts), seluruh src/common dan src/vfs
 * (disalin utuh), dan berkas host milik paket (hostDst). Modul baru yang di-import installer
 * tetapi lupa didaftarkan baru ketahuan saat `npm run tsix:install` di distro
 * ("Cannot find module"). Test ini menelusuri import relatif installer.
 */
const ROOT = path.resolve(__dirname, "../..");

function installerFiles(): Set<string> {
    const src = fs.readFileSync(path.join(ROOT, "scripts/twrapper/build.ts"), "utf8");
    const block = /const INSTALLER_FILES = \[([\s\S]*?)\];/.exec(src);
    if (!block) throw new Error("INSTALLER_FILES tidak ditemukan di build.ts");
    return new Set([...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

function baseSystemHostFiles(): Set<string> {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "src/mirror/etc/tpkg/packages.json"), "utf8"));
    const out = new Set<string>();
    for (const pkg of manifest.packages) for (const item of pkg.items ?? []) if (item.hostDst) out.add(item.hostDst);
    return out;
}

function resolveTs(fromFile: string, spec: string): string | null {
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const cand of [base, `${base}.ts`, `${base}.js`, path.join(base, "index.ts")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
    return null;
}

function relativeImports(file: string): string[] {
    const src = fs.readFileSync(file, "utf8");
    const specs = [...src.matchAll(/(?:import|export)[^"';]*?from\s+["'](\.{1,2}\/[^"']+)["']|require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)]
        .map((m) => m[1] || m[2]);
    return specs.map((s) => resolveTs(file, s)).filter((p): p is string => !!p);
}

describe("distro installer: semua modul yang di-import ikut terkemas", () => {
    it("import relatif scripts/install.ts (transitif) ada di INSTALLER_FILES atau base-system", () => {
        const listed = installerFiles();
        const host = baseSystemHostFiles();
        const missing: string[] = [];
        const seen = new Set<string>();
        const queue = [path.join(ROOT, "scripts/install.ts")];
        while (queue.length) {
            const file = queue.pop()!;
            const rel = path.relative(ROOT, file).replace(/\\/g, "/");
            if (seen.has(rel)) continue;
            seen.add(rel);
            const wholeTree = rel.startsWith("src/common/") || rel.startsWith("src/vfs/");
            if (!listed.has(rel) && !host.has(rel) && !wholeTree) missing.push(rel);
            queue.push(...relativeImports(file));
        }
        expect(missing).toEqual([]);
    });
});
