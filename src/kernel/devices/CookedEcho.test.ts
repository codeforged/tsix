import { describe, expect, it, vi } from "vitest";
import { UserLib } from "@tsix/UserLib";
import { TTY } from "../tty/TTY";
import { eraseEchoedLine } from "./CookedEcho";
import { PTYSlaveDevice } from "./PTYSlaveDevice";

describe("Ctrl+U in line input", () => {
    it("erases only the characters that were echoed", () => {
        expect(eraseEchoedLine("abc")).toBe("\b \b".repeat(3));
        expect(eraseEchoedLine("a\x1b[Ab")).toBe("\b \b".repeat(2));
        expect(eraseEchoedLine("")).toBe("");
    });

    it("TTY cooked mode drops the typed line", () => {
        const tty = new TTY(1);
        const write = vi.spyOn(tty, "write");
        tty.pushInput("wrong\u0015right\r");

        expect(tty.read()).toBe("right\n");
        expect(write).toHaveBeenCalledWith("\b \b".repeat(5));
    });

    it("PTY cooked mode drops the typed line", () => {
        const pty = new PTYSlaveDevice(0);
        pty.injectInput("ab\u0015cd\r");

        expect(pty.read()).toBe("cd\n");
        expect(pty.getOutput()).toBe("ab" + "\b \b".repeat(2) + "cd\n");
    });

    it("readPassword restarts the password", async () => {
        const keys = [..."bad\u0015good\r"];
        const self = {
            print: vi.fn(async () => undefined),
            setRawMode: vi.fn(async () => undefined),
            getChar: vi.fn(async () => keys.shift() ?? null),
        };
        const proto = Object.getPrototypeOf(new (UserLib as any)().std);

        expect(await proto.readPassword.call(self, "Password: ")).toBe("good");
    });
});
