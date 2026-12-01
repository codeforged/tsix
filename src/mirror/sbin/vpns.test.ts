import { afterEach, describe, expect, it, vi } from "vitest";
import Vpns from "./vpns";

const PSK = "81ff71ed574e54597690ae7b04e4ef5fc87497fe10b6b037cb031af7c7d67619";

/** Lib tiruan: socket tidak pernah menerima paket, sinyal bisa dipicu manual. */
function fakeLib() {
    const signals: Record<string, () => Promise<void>> = {};
    const lib = {
        std: { print: vi.fn(async () => undefined), log: vi.fn(async () => undefined) },
        shell: {
            daemonize: vi.fn(async () => true),
            exit: vi.fn(async () => undefined),
            onSignal: vi.fn(async (sig: string, cb: () => Promise<void>) => {
                signals[sig] = cb;
            }),
        },
        net: {
            socket: vi.fn(async () => 3),
            bind: vi.fn(async (_fd: number, port: number) => port),
            ioctl: vi.fn(async () => true),
            recv: vi.fn(() => new Promise(() => undefined)),
            close: vi.fn(async () => true),
        },
    };
    (globalThis as any)._tsixLib = lib;
    return { lib, signals };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("vpns", () => {
    afterEach(() => {
        delete (globalThis as any)._tsixLib;
    });

    // WorkerEntry memanggil exit(0) begitu execute() selesai: relay harus bertahan.
    it.each([[[] as string[]], [["--foreground"]]])("execute() tidak selesai selama relay hidup %j", async (extra) => {
        const { lib, signals } = fakeLib();
        let done = false;
        void new Vpns().execute(lib as any, ["--listen", "9360", "--psk", PSK, ...extra]).then(() => (done = true));
        await settle();

        expect(done).toBe(false);
        expect(lib.net.close).not.toHaveBeenCalled();

        await signals.SIGTERM();
        expect(lib.shell.exit).toHaveBeenCalledWith(143);
        expect(lib.std.log).toHaveBeenCalledWith(expect.stringContaining("vpns berhenti"), "vpns");
    });

    it("--foreground mencetak log ke terminal", async () => {
        const { lib, signals } = fakeLib();
        void new Vpns().execute(lib as any, ["--listen", "9360", "--psk", PSK, "--foreground"]);
        await settle();
        await signals.SIGTERM();

        expect(lib.std.print).toHaveBeenCalledWith(expect.stringContaining("vpns berhenti"));
    });
});
