import { describe, expect, it, vi } from "vitest";
import {
    askModel,
    Bot,
    createClient,
    formatConf,
    mention,
    parseConf,
    RateLimit,
    withDefaults,
} from "./novatalk-bot";
import type { DeepSeekClient } from "./novatalk-bot";

const cfg = withDefaults({ server: "hub", api_key: "secret-key", max_per_minute: 2, memory: 1 });

function fakeIo(answer: () => Promise<string> = async () => "42") {
    return {
        say: vi.fn(async (_text: string) => undefined),
        ask: vi.fn(async (_input: string) => answer()),
        log: vi.fn(async (_text: string) => undefined),
    };
}

describe("novatalk-bot", () => {
    it("reacts only to its own mention", () => {
        expect(mention("@gemini what time is it", "gemini")).toBe("what time is it");
        expect(mention("hey @Gemini: hi", "gemini")).toBe("hey  hi");
        expect(mention("@gemini-two hi", "gemini")).toBeNull();
        expect(mention("mail me at x@gemini.com", "gemini")).toBeNull();
        expect(mention("gemini is nice", "gemini")).toBeNull();
    });

    it("limits answers per minute and per day", () => {
        const limit = new RateLimit(2, 3);
        expect([limit.take(0), limit.take(1), limit.take(2)]).toEqual([true, true, false]);
        expect(limit.take(61_000)).toBe(true);
        expect(limit.take(200_000)).toBe(false);
    });

    it("sends only mentions to the model and keeps a bounded memory", async () => {
        const io = fakeIo();
        const bot = new Bot(cfg, io);
        await bot.onChat("om", "private talk");
        await bot.onChat("deepseek", "@deepseek talking to myself");
        expect(io.ask).not.toHaveBeenCalled();

        await bot.onChat("om", "@deepseek first", 0);
        await bot.onChat("om", "@deepseek second", 1);
        expect(io.ask.mock.calls[1][0]).toContain("first");
        expect(io.ask.mock.calls[1][0]).not.toContain("private talk");
        expect(io.say).toHaveBeenLastCalledWith("@om 42");

        await bot.onChat("om", "@deepseek third", 2);
        await bot.onChat("om", "@deepseek fourth", 3);
        expect(io.ask).toHaveBeenCalledTimes(2);
        expect(io.say.mock.calls.filter(([t]) => t.includes("limit"))).toHaveLength(1);
    });

    it("reports a failed request without leaking details into the room", async () => {
        const io = fakeIo(async () => {
            throw Object.assign(new Error("HTTP 429 quota details"), { status: 429 });
        });
        await new Bot(cfg, io).onChat("om", "@deepseek hi");
        expect(io.say).toHaveBeenCalledWith("@om I could not get an answer (HTTP 429).");
        expect(io.log).toHaveBeenCalledWith(expect.stringContaining("quota details"));
    });

    it("calls the DeepSeek chat API and rejects an empty answer", async () => {
        const requests: Parameters<DeepSeekClient["create"]>[0][] = [];
        const create: DeepSeekClient["create"] = async (params) => {
            requests.push(params);
            return { choices: [{ message: { content: " hello om " } }] };
        };

        expect(await askModel(cfg, "q", { create })).toBe("hello om");
        expect(requests[0]).toMatchObject({
            model: "deepseek-chat",
            messages: [{ role: "system" }, { role: "user", content: "q" }],
            stream: false,
        });
        await expect(askModel(cfg, "q", { create: async () => ({ choices: [] }) })).rejects.toThrow("no text");
    });

    it("posts authenticated chat completions to DeepSeek and surfaces HTTP errors", async () => {
        const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
            new Response(JSON.stringify({ choices: [{ message: { content: "answer" } }] }), { status: 200 }),
        );
        const client = createClient(cfg, request);
        await client.create({ model: cfg.model, messages: [{ role: "user", content: "hi" }], stream: false });
        expect(request).toHaveBeenCalledWith(
            "https://api.deepseek.com/chat/completions",
            expect.objectContaining({
                method: "POST",
                headers: { authorization: "Bearer secret-key", "content-type": "application/json" },
                body: JSON.stringify({ model: cfg.model, messages: [{ role: "user", content: "hi" }], stream: false }),
            }),
        );

        const failed = createClient(cfg, async () =>
            new Response(JSON.stringify({ error: { message: "invalid key" } }), { status: 401 }),
        );
        await expect(failed.create({ model: cfg.model, messages: [], stream: false })).rejects.toMatchObject({
            message: "DeepSeek API returned HTTP 401: invalid key",
            status: 401,
        });
    });

    it("reads novatalk-bot.conf and writes it back unchanged", () => {
        const parsed = withDefaults(parseConf('# note\nserver = hub\nroom = dev\napi_key = "abc"\nmemory = 0\n'));
        expect(parsed).toMatchObject({ server: "hub", room: "#dev", apiKey: "abc", memory: 0, nickname: "deepseek" });
        expect(withDefaults(parseConf(formatConf(parsed)))).toEqual(parsed);
        expect(withDefaults({ model: "gemini-3.5-flash-lite" }).model).toBe("deepseek-chat");
    });
});
