import { describe, expect, it } from "vitest";
import { SecurityAgent } from "@common/SecurityAgent";
import { formatMessage, inputView, roomName } from "../opt/novatalk/novatalk";
import { asciiJson, checkServerKey, KNOWN_HOSTS_PATH, sanitize } from "./telechat-client";

function fakeFs(initial: Record<string, string> = {}) {
    const files = new Map(Object.entries(initial));
    return {
        files,
        stat: async (p: string) => {
            if (!files.has(p) && p !== "/etc/telechat") throw new Error("File not found");
            return {};
        },
        readFile: async (p: string) => {
            if (!files.has(p)) throw new Error("File not found");
            return files.get(p)!;
        },
        writeFile: async (p: string, c: string) => void files.set(p, c),
        mkdir: async () => undefined,
    };
}

const KEY = "-----BEGIN PUBLIC KEY-----\nserver\n-----END PUBLIC KEY-----\n";
const FP = SecurityAgent.getFingerprint(KEY);

describe("telechat server key check", () => {
    it("pins the key on first use, even when known_hosts does not exist yet", async () => {
        const fs = fakeFs();
        expect(await checkServerKey(fs, "hub", KEY, FP)).toMatchObject({ ok: true, fingerprint: FP });
        expect(fs.files.get(KNOWN_HOSTS_PATH)).toBe(`hub ${FP}\n`);
    });

    it("rejects an impostor key that copies the real fingerprint", async () => {
        const fs = fakeFs({ [KNOWN_HOSTS_PATH]: `hub ${FP}\n` });
        expect(await checkServerKey(fs, "hub", "impostor key", FP)).toMatchObject({ ok: false });
    });

    it("rejects a changed key and leaves the pin alone", async () => {
        const fs = fakeFs({ [KNOWN_HOSTS_PATH]: `hub ${FP}\n` });
        const other = "another key";
        const result = await checkServerKey(fs, "hub", other, SecurityAgent.getFingerprint(other));
        expect(result.ok).toBe(false);
        expect(fs.files.get(KNOWN_HOSTS_PATH)).toBe(`hub ${FP}\n`);
    });
});

describe("novatalk helpers", () => {
    it("strips terminal control characters from remote text", () => {
        expect(sanitize("a\x1b[2Jb\x07\rc\u009bd\ne")).toBe("a[2Jbcd\ne");
    });

    it("stores non-ASCII text as ASCII that parses back unchanged", () => {
        const data = { text: "hi \u{1F44B} \u00e9" };
        expect(asciiJson(data)).toMatch(/^[\x20-\x7e]+$/);
        expect(JSON.parse(asciiJson(data))).toEqual(data);
    });

    it("wraps long messages to the screen width", () => {
        const lines = formatMessage({ from: "x\x1b[31m", text: "y".repeat(50), ts: 0 }, 20);
        expect(lines.every((l) => l.length <= 20 && !l.includes("\x1b"))).toBe(true);
        expect(lines.join("")).toContain("y".repeat(10));
    });

    it("keeps the end of a long input visible and normalizes room names", () => {
        expect(inputView("abcdef", 3)).toBe("def");
        expect(roomName(" #My Room ")).toBe("#my-room");
        expect(roomName("#")).toBe("");
    });
});
