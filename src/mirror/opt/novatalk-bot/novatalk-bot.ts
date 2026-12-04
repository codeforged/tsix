/**
 * NovaTalk bot: an AI member of a TeleChat room, running as a daemon.
 *
 *   sudo novatalk-bot setup | start | stop | status | run
 *
 * It joins telechatd like any user and answers only messages that mention it
 * ("@deepseek ..."). Only those messages and its own answers are sent to the
 * DeepSeek API; the rest of the room stays in the room.
 *
 * It uses DeepSeek's OpenAI-compatible Chat Completions API.
 *
 * Settings live in /etc/novatalk-bot/novatalk-bot.conf (root only: it holds the API key).
 */
import { Program, std, shell, net, fs } from "@tsix/Application";
import { DEFAULT_PORT, FLAG, LOBBY, openSession, sanitize, Session } from "@tsix/telechat-client";

const NAME = "novatalk-bot";
const CONFIG_DIR = "/etc/novatalk-bot";
const CONFIG_PATH = `${CONFIG_DIR}/novatalk-bot.conf`;
const PID_FILE = "/var/run/novatalk-bot.pid";
const DEFAULT_API_URL = "https://api.deepseek.com";

const MAX_QUESTION = 2000;
const MAX_ANSWER = 1500;
const MAX_QUEUE = 3;
const SILENCE_MS = 20000;
const RETRY_MS = 10000;
const PING_MS = 15000;

const USAGE = `Usage: sudo ${NAME} <command>

  setup    ask for server, name and API key, then save ${CONFIG_PATH}
  start    run in the background
  stop     stop the background bot
  status   show whether it is running
  run      run in the foreground (for debugging)

Get a DeepSeek API key at https://platform.deepseek.com/api_keys
`;

export interface BotConfig {
    server: string;
    port: number;
    room: string;
    nickname: string;
    clientId: string;
    apiKey: string;
    model: string;
    /** Alternative API base URL; empty = DeepSeek's. */
    apiUrl: string;
    /** Answers per minute and per day, to protect the free quota. */
    maxPerMinute: number;
    maxPerDay: number;
    /** Earlier questions and answers sent along as context. */
    memory: number;
}

export interface Exchange {
    from: string;
    question: string;
    answer: string;
}

export function withDefaults(raw: any): BotConfig {
    const positive = (v: any, fallback: number) => (Number(v) > 0 ? Math.floor(Number(v)) : fallback);
    const room = String(raw?.room || LOBBY);
    const configuredModel = String(raw?.model || "");
    return {
        server: String(raw?.server || ""),
        port: positive(raw?.port, DEFAULT_PORT),
        room: room.startsWith("#") ? room : "#" + room,
        nickname: String(raw?.name || "deepseek"),
        clientId: String(raw?.client_id || ""),
        apiKey: String(raw?.api_key || ""),
        model: /^gemini(?:-|$)/i.test(configuredModel) ? "deepseek-chat" : configuredModel || "deepseek-chat",
        apiUrl: String(raw?.api_url || ""),
        maxPerMinute: positive(raw?.max_per_minute, 5),
        maxPerDay: positive(raw?.max_per_day, 200),
        memory: raw?.memory !== undefined && Number(raw.memory) >= 0 ? Math.floor(Number(raw.memory)) : 6,
    };
}

/** `key = value` lines; lines starting with # or ; are comments. */
export function parseConf(text: string): Record<string, string> {
    const values: Record<string, string> = {};
    for (const line of String(text || "").split(/\r?\n/)) {
        const match = /^\s*([a-z_]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
    }
    return values;
}

export function formatConf(cfg: BotConfig): string {
    return [
        "# NovaTalk bot settings. Holds the API key: keep it root only (0600).",
        `server = ${cfg.server}`,
        `port = ${cfg.port}`,
        `room = ${cfg.room}`,
        `name = ${cfg.nickname}`,
        `model = ${cfg.model}`,
        `api_key = ${cfg.apiKey}`,
        "# Limits that protect the free quota",
        `max_per_minute = ${cfg.maxPerMinute}`,
        `max_per_day = ${cfg.maxPerDay}`,
        "# Earlier questions and answers sent along as context",
        `memory = ${cfg.memory}`,
        `client_id = ${cfg.clientId}`,
        ...(cfg.apiUrl ? [`api_url = ${cfg.apiUrl}`] : []),
        "",
    ].join("\n");
}

/** The question in a message that mentions the bot, or null if it does not. */
export function mention(text: string, nickname: string): string | null {
    const escaped = nickname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(^|\\s)@${escaped}(?![\\w-])[:,]?`, "i");
    return pattern.test(text) ? text.replace(pattern, " ").trim() : null;
}

/** Sliding-window limiter over the last minute and the last 24 hours. */
export class RateLimit {
    private hits: number[] = [];
    constructor(
        private perMinute: number,
        private perDay: number,
    ) {}

    take(now: number = Date.now()): boolean {
        this.hits = this.hits.filter((t) => now - t < 86_400_000);
        if (this.hits.length >= this.perDay) return false;
        if (this.hits.filter((t) => now - t < 60_000).length >= this.perMinute) return false;
        this.hits.push(now);
        return true;
    }
}

export function buildInput(history: Exchange[], from: string, question: string): string {
    const past = history.map((h) => `${h.from}: ${h.question}\nyou: ${h.answer}`).join("\n");
    return (past ? `Earlier in this room:\n${past}\n\n` : "") + `${from} asks: ${question}`;
}

export interface ChatCompletionRequest {
    model: string;
    messages: Array<{ role: "system" | "user"; content: string }>;
    stream: false;
}

interface ChatCompletionResponse {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
}

export interface DeepSeekClient {
    create(params: ChatCompletionRequest, options?: { timeout_ms?: number }): Promise<ChatCompletionResponse>;
}

export function createClient(cfg: BotConfig, request: typeof fetch = fetch): DeepSeekClient {
    const baseUrl = (cfg.apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
    const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
    return {
        async create(params, options) {
            const response = await request(endpoint, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${cfg.apiKey}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(params),
                signal: AbortSignal.timeout(options?.timeout_ms ?? 30000),
            });
            if (!response.ok) {
                const body = await response.text();
                let message = "";
                try {
                    message = String((JSON.parse(body) as ChatCompletionResponse).error?.message || "");
                } catch (_) {
                    // The HTTP status remains useful when the provider sends a non-JSON error body.
                }
                throw Object.assign(
                    new Error(`DeepSeek API returned HTTP ${response.status}${message ? `: ${message}` : ""}`),
                    { status: response.status },
                );
            }
            return await response.json() as ChatCompletionResponse;
        },
    };
}

export async function askModel(cfg: BotConfig, input: string, client: DeepSeekClient): Promise<string> {
    const completion = await client.create(
        {
            model: cfg.model,
            messages: [
                {
                    role: "system",
                    content:
                        `You are "${cfg.nickname}", an AI member of a small terminal chat room. ` +
                        "Answer in the language of the question. Be brief: a few short sentences, plain text, no Markdown. " +
                        "Each request continues one ongoing conversation: answer directly, without greeting " +
                        "or addressing the person by name (the name is added for you). " +
                        "You have no internet access and no live data. For weather, news, prices, the time or anything " +
                        "else that changes, say you cannot check it. Never guess or invent it.",
                },
                { role: "user", content: input },
            ],
            stream: false,
        },
        { timeout_ms: 30000 },
    );
    const text = String(completion?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("the API returned no text");
    return text;
}

export class Bot {
    private history: Exchange[] = [];
    private queue: Array<{ from: string; question: string }> = [];
    private busy = false;
    private limit: RateLimit;
    private limitNoticeAt = -Infinity;

    constructor(
        private cfg: BotConfig,
        private io: {
            say(text: string): Promise<unknown>;
            ask(input: string): Promise<string>;
            log(text: string): Promise<unknown>;
        },
    ) {
        this.limit = new RateLimit(cfg.maxPerMinute, cfg.maxPerDay);
    }

    /** Handle one chat message from the room. Resolves when its answer is sent. */
    async onChat(from: string, text: string, now: number = Date.now()): Promise<void> {
        if (from === this.cfg.nickname) return;
        const question = mention(text, this.cfg.nickname);
        if (question === null) return;
        if (!question) return void (await this.io.say(`@${from} ask me something after @${this.cfg.nickname}.`));
        if (this.queue.length >= MAX_QUEUE) return;
        if (!this.limit.take(now)) {
            // One notice per minute, otherwise the notices flood the room too.
            if (now - this.limitNoticeAt < 60_000) return;
            this.limitNoticeAt = now;
            return void (await this.io.say(`@${from} I reached my question limit, try again later.`));
        }
        this.queue.push({ from, question: question.slice(0, MAX_QUESTION) });
        if (!this.busy) await this.drain();
    }

    private async drain(): Promise<void> {
        this.busy = true;
        try {
            let next: { from: string; question: string } | undefined;
            while ((next = this.queue.shift())) {
                const { from, question } = next;
                try {
                    const answer = sanitize(await this.io.ask(buildInput(this.history, from, question))).slice(0, MAX_ANSWER);
                    this.history.push({ from, question, answer });
                    this.history.splice(0, Math.max(0, this.history.length - this.cfg.memory));
                    await this.io.say(`@${from} ${answer}`);
                } catch (e: any) {
                    await this.io.log(`request failed: ${String(e?.message || e).slice(0, 300)}`);
                    const status = e?.status ?? e?.statusCode;
                    await this.io.say(`@${from} I could not get an answer${status ? ` (HTTP ${status})` : ""}.`);
                }
            }
        } finally {
            this.busy = false;
        }
    }
}

// ── Process control ──
async function readPid(): Promise<number | null> {
    try {
        const pid = parseInt(String(await fs.readFile(PID_FILE)).trim(), 10);
        if (isNaN(pid)) return null;
        const alive = ((await shell.ps()) || []).some(
            (p: any) => p.pid === pid && String(p.name || "").includes(NAME) && p.state !== "EXITED",
        );
        return alive ? pid : null;
    } catch (_) {
        return null;
    }
}

async function readConf(): Promise<string | null> {
    try {
        return (await fs.readFile(CONFIG_PATH)) || "";
    } catch (_) {
        return null;
    }
}

async function loadConfig(): Promise<BotConfig | null> {
    const text = await readConf();
    return text === null ? null : withDefaults(parseConf(text));
}

/** The file holds the API key: restrict it before writing the content. */
async function writeConf(content: string): Promise<void> {
    try {
        await fs.mkdir(CONFIG_DIR);
    } catch (_) {
        /* already there */
    }
    if ((await readConf()) === null) await fs.writeFile(CONFIG_PATH, "");
    await fs.chown(CONFIG_PATH, 0, 0);
    await fs.chmod(CONFIG_PATH, 0o600);
    await fs.writeFile(CONFIG_PATH, content);
}

/** Add a client_id to a hand-written file without touching its other lines. */
async function ensureClientId(cfg: BotConfig): Promise<void> {
    const text = (await readConf()) || "";
    if (cfg.clientId) return writeConf(text);
    cfg.clientId = `bot-${Math.random().toString(16).slice(2, 10)}-${Date.now().toString(16)}`;
    await writeConf(`${text.trimEnd()}\nclient_id = ${cfg.clientId}\n`);
}

async function setup(): Promise<void> {
    const cfg = (await loadConfig()) || withDefaults({});
    const ask = async (label: string, current: string) =>
        (await std.read(`${label}${current ? ` [${current}]` : ""}: `)).trim() || current;

    cfg.server = await ask("telechatd node (not an IP address)", cfg.server);
    cfg.port = parseInt(await ask("Port", String(cfg.port))) || DEFAULT_PORT;
    cfg.nickname = await ask("Bot name", cfg.nickname);
    cfg.model = await ask("Model", cfg.model);
    const key = (await std.readPassword(`DeepSeek API key${cfg.apiKey ? " [keep current]" : ""}: `)).trim();
    if (key) cfg.apiKey = key;
    await writeConf(formatConf(cfg));
    await std.print(`Saved to ${CONFIG_PATH} (root only). Start the bot with: sudo ${NAME} start\n`);
}

// ── The bot itself ──
async function serve(cfg: BotConfig, foreground: boolean): Promise<void> {
    const log = async (text: string) => {
        if (foreground) await std.print(text + "\n");
        await std.log(text, NAME);
    };
    let session: Session | null = null;
    let running = true;
    let announced = false;

    const send = async (message: Record<string, unknown>) => {
        if (session) {
            await net.sendto(session.fd, cfg.server, cfg.port, JSON.stringify(message), FLAG, session.localPort);
        }
    };
    const say = (text: string) => send({ t: "msg", room: cfg.room, text, ts: Date.now() });
    const client = createClient(cfg);
    const bot = new Bot(cfg, { say, log, ask: (input) => askModel(cfg, input, client) });

    const close = async () => {
        const old = session;
        if (!old) return;
        try {
            await send({ t: "leave", room: cfg.room, clientId: cfg.clientId });
            session = null;
            await net.close(old.fd);
        } catch (_) {
            session = null;
        }
    };
    const stop = async (code: number) => {
        running = false;
        await close();
        try {
            await fs.unlink(PID_FILE);
        } catch (_) {
            /* already gone */
        }
        await log("stopped");
        await shell.exit(code);
    };
    await shell.onSignal("SIGTERM", () => stop(143));
    await shell.onSignal("SIGINT", () => stop(130));

    while (running) {
        try {
            session = await openSession(net, fs, cfg.server, cfg.port);
            await send({ t: "join", clientId: cfg.clientId, nickname: cfg.nickname, active_status: 1 });
            let lastSeen = Date.now();
            let lastPing = Date.now();

            while (running && session) {
                const pkt = await net.recv(session.fd);
                const now = Date.now();
                if (now - lastPing > PING_MS) {
                    lastPing = now;
                    await send({ t: "ping", ts: now });
                }
                // telechatd broadcasts presence every 5 s: silence means it is gone.
                if (now - lastSeen > SILENCE_MS) throw new Error("the server stopped responding");
                if (!pkt || typeof pkt.data !== "string") continue;

                let msg: any;
                try {
                    msg = JSON.parse(pkt.data);
                } catch (_) {
                    continue;
                }
                lastSeen = now;

                if (msg.t === "self") {
                    await log(`joined ${cfg.server} as ${cfg.nickname} (${msg.role || "guest"})`);
                    if (cfg.room !== LOBBY) await send({ t: "switch", room: cfg.room, clientId: cfg.clientId });
                    if (!announced) {
                        announced = true;
                        await say(
                            `Hi, I am an AI bot. Mention @${cfg.nickname} to ask me. ` +
                                "Messages that mention me are sent to DeepSeek.",
                        );
                    }
                } else if (msg.t === "chat" && msg.room === cfg.room) {
                    // Not awaited: receiving and pinging continue while the model thinks.
                    void bot.onChat(String(msg.from), String(msg.text || "")).catch((e) => log(String(e)));
                } else if (msg.t === "banned" || msg.code === "BANNED" || msg.code === "NICK_TAKEN") {
                    await log(`the server refused the bot: ${msg.message || msg.code}`);
                    await stop(1);
                } else if (msg.t === "error" || msg.t === "kicked") {
                    await log(`server: ${msg.message || msg.code || msg.t}`);
                }
            }
        } catch (e: any) {
            if (!running) break;
            await log(`${e?.message || e}; retrying in ${RETRY_MS / 1000} s`);
            await close();
            await std.sleep(RETRY_MS);
        }
    }
}

export const main = Program(async (args: string[]) => {
    const command = args.find((a) => !a.startsWith("-")) || "";
    if (!["setup", "start", "stop", "status", "run"].includes(command)) {
        await std.print(USAGE);
        return;
    }
    if ((await shell.whoami()).uid !== 0) {
        await std.print(`${NAME}: must be run as root (sudo ${NAME} ${command}).\n`);
        await shell.exit(1);
        return;
    }

    if (command === "setup") return void (await setup());

    const running = await readPid();
    if (command === "status") {
        await std.print(running ? `${NAME} is running (PID ${running}).\n` : `${NAME} is not running.\n`);
        return;
    }
    if (command === "stop") {
        if (!running) return void (await std.print(`${NAME} is not running.\n`));
        await shell.kill(running, 15);
        await std.sleep(500);
        await std.print((await readPid()) ? `${NAME}: PID ${running} is still stopping.\n` : `${NAME} stopped.\n`);
        return;
    }

    if (running) return void (await std.print(`${NAME} is already running (PID ${running}).\n`));
    const cfg = await loadConfig();
    if (!cfg?.server || !cfg.apiKey) {
        await std.print(`${NAME}: not configured yet. Run: sudo ${NAME} setup\n`);
        await shell.exit(1);
        return;
    }
    await ensureClientId(cfg); // also tightens the mode of a hand-written file

    const foreground = command === "run";
    if (!foreground) {
        await std.print(`${NAME} starting: ${cfg.nickname}@${cfg.server}:${cfg.port}, model ${cfg.model}\n`);
        await shell.daemonize(NAME);
    }
    await fs.writeFile(PID_FILE, String(shell.getPid()));
    await serve(cfg, foreground);
});
