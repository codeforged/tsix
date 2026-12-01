import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Koneksi broker: keepalive pendek, putus/sambung ulang tercatat dengan waktu. */

const clients: Array<{ url: string; options: any; emit: (ev: string) => void }> = [];

vi.mock("mqtt", () => ({
    connect: vi.fn((url: string, options: any) => {
        const handlers: Record<string, Array<(...a: any[]) => void>> = {};
        const client = {
            url,
            options,
            emit: (ev: string) => (handlers[ev] ?? []).forEach((h) => h()),
            on: (ev: string, cb: (...a: any[]) => void) => (handlers[ev] ??= []).push(cb),
            subscribe: () => undefined,
        };
        clients.push(client);
        return client;
    }),
}));

import { PacketForwarder } from "./PacketForwarder";

let lines: string[] = [];

beforeEach(() => {
    clients.length = 0;
    lines = [];
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05Z"));
    vi.spyOn(console, "log").mockImplementation((m: any) => void lines.push(String(m)));
    vi.spyOn(console, "warn").mockImplementation((m: any) => void lines.push(String(m)));
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("PacketForwarder — koneksi broker", () => {
    it("quiet: tidak mencetak apa pun ke console", async () => {
        await new PacketForwarder("a.local", "b.local", { quiet: true }).startForward();
        for (const c of clients) {
            c.emit("connect");
            c.emit("close");
        }
        expect(lines).toEqual([]);
    });

    it("memakai keepalive 15 detik di kedua broker", async () => {
        await new PacketForwarder("a.local", "b.local").startForward();
        expect(clients.map((c) => c.options?.keepalive)).toEqual([15, 15]);
    });

    it("mencatat putus sekali, lalu lamanya putus saat tersambung lagi", async () => {
        await new PacketForwarder("a.local", "b.local").startForward();
        const b = clients[1];
        b.emit("connect");
        lines = [];

        b.emit("close");
        vi.advanceTimersByTime(4000);
        b.emit("close"); // percobaan sambung ulang yang gagal: tidak dicatat lagi
        vi.advanceTimersByTime(3000);
        b.emit("connect");

        expect(lines).toEqual([
            "[PacketForwarder] 2026-01-02T03:04:05.000Z Disconnected from Broker B: mqtt://b.local",
            "[PacketForwarder] 2026-01-02T03:04:12.000Z Reconnected to Broker B: mqtt://b.local (down 7s)",
        ]);
    });

    it("tidak melaporkan putus bila belum pernah tersambung atau sengaja dihentikan", async () => {
        const fwd = new PacketForwarder("a.local", "b.local") as any;
        await fwd.startForward();
        const [a, b] = clients;
        b.emit("close");
        a.emit("connect");
        lines = [];
        fwd.isRunning = false; // stopForward()
        a.emit("close");

        expect(lines).toEqual([]);
    });
});
