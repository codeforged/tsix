import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Mqtnl2CounterStore } from "./Mqtnl2CounterStore";

describe("Mqtnl2CounterStore (spec §5.1)", () => {
    let dir: string;
    let file: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtnl2-state-"));
        file = path.join(dir, "sub", "smqtnl0.json");
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("instanceId acak dibuat sekali dan tetap sama setelah 'reboot'", () => {
        const a = new Mqtnl2CounterStore(file);
        const b = new Mqtnl2CounterStore(file);
        expect(a.instanceId).toBe(b.instanceId);
        expect(Number.isInteger(a.instanceId) && a.instanceId >= 0 && a.instanceId <= 0xffffffff).toBe(true);
    });

    it("counter naik terus dan TIDAK pernah mundur atau berulang setelah reboot", () => {
        const seen = new Set<bigint>();
        let last = -1n;
        for (let boot = 0; boot < 5; boot++) {
            const s = new Mqtnl2CounterStore(file, 4);
            for (let i = 0; i < 6; i++) {
                const c = s.next();
                expect(c > last).toBe(true);
                expect(seen.has(c)).toBe(false);
                seen.add(c);
                last = c;
            }
        }
    });

    it("file hanya ditulis sekali per blok (bukan per frame)", () => {
        const s = new Mqtnl2CounterStore(file, 1024);
        const mtimes = new Set<string>();
        for (let i = 0; i < 1000; i++) {
            s.next();
            mtimes.add(fs.readFileSync(file, "utf8"));
        }
        expect(mtimes.size).toBe(1);
        expect(s.writes).toBe(1);
    });

    it("file rusak / hilang → instanceId baru (nonce tetap aman karena memuat instanceId)", () => {
        const a = new Mqtnl2CounterStore(file);
        fs.writeFileSync(file, "{rusak");
        const b = new Mqtnl2CounterStore(file);
        expect(b.instanceId).not.toBe(a.instanceId);
        expect(b.next()).toBe(0n);
    });

    it("file state 0600", () => {
        new Mqtnl2CounterStore(file).next();
        if (process.platform !== "win32") {
            expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        }
    });
});
