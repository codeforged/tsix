/**
 * NovaTalk: full-screen console chat client for telechatd.
 *
 *   novatalk <server> [port] [nick]
 *
 * Shares config, history and known_hosts (/etc/telechat) with the TeleChat GUI.
 * Both use the same clientId, so the server drops the older session when both
 * are open.
 */
import { Program, std, shell, net, fs, keyboard } from "@tsix/Application";
import {
    asciiJson,
    CONFIG_DIR,
    CONFIG_PATH,
    DEFAULT_PORT,
    FLAG,
    HISTORY_PATH,
    LOBBY,
    openSession,
    sanitize,
    Session,
} from "@tsix/telechat-client";

const HISTORY_LIMIT = 500;
/** telechatd broadcasts presence every 5 s, so this much silence means trouble. */
const SILENCE_MS = 20000;
const AST_IDENTITY = "3ec3ffe9-e0a6-411f-b7e3-c9ff0b00556c";

const HELP = `Usage: novatalk <server> [port] [nick]

<server> is the MQTNL node running telechatd (not an IP address).
It may be omitted once it is saved in ${CONFIG_PATH}.`;

const COMMANDS = [
    "Local:  /join <room>  /create <room>  /rooms  /clear  /reconnect  /quit",
    "Server: /who  /nickname <name>  /status <0|1|2>",
    "Admin:  /kick /unkick /ban /unban <name>  /role <name> <admin|guest>",
    "Keys:   Enter send, Ctrl+U clear line, PageUp/PageDown scroll, Ctrl+C quit",
];

export interface ChatMsg {
    from: string;
    text: string;
    ts: number;
    own?: boolean;
    sys?: boolean;
    err?: boolean;
}

/** One message as screen lines of at most `width` characters. */
export function formatMessage(msg: ChatMsg, width: number): string[] {
    const time = new Date(msg.ts).toTimeString().slice(0, 5);
    const who = sanitize(msg.from).replace(/\n/g, " ");
    const head = `[${time}] ${msg.sys || msg.err ? who : who + ":"} `;
    const lines: string[] = [];
    sanitize(msg.text)
        .split("\n")
        .forEach((part, index) => {
            const chars = Array.from((index === 0 ? head : "        ") + part);
            do {
                lines.push(chars.splice(0, width).join(""));
            } while (chars.length > 0);
        });
    return lines;
}

/** The tail of the input line that fits the screen. */
export function inputView(input: string, width: number): string {
    return Array.from(input).slice(-Math.max(1, width)).join("");
}

export function roomName(raw: string): string {
    const name = raw.trim().replace(/^#/, "").replace(/\s+/g, "-").toLowerCase();
    return name ? "#" + name : "";
}

export const main = Program(async (args: string[]) => {
    if (args.includes("--help") || args.includes("-h")) {
        await std.print(HELP + "\n\n" + COMMANDS.join("\n") + "\n");
        return;
    }

    let cfg: any = {};
    try {
        cfg = JSON.parse((await fs.readFile(CONFIG_PATH)) || "{}");
    } catch (_) {
        /* no config yet */
    }

    const positional = args.filter((a) => !a.startsWith("-"));
    const server = positional[0] || cfg.server || "";
    const port = parseInt(positional[1]) || cfg.port || DEFAULT_PORT;
    let nickname = positional[2] || cfg.nickname || (await shell.getenv("HOSTNAME")) || "user";
    const clientId: string = cfg.clientId || Math.random().toString(16).slice(2, 10) + "-" + Date.now().toString(16);
    if (!server) {
        await std.print(HELP + "\n");
        return;
    }

    const history: Record<string, ChatMsg[]> = {};
    try {
        const saved = JSON.parse((await fs.readFile(HISTORY_PATH)) || "{}");
        for (const key of Object.keys(saved)) if (Array.isArray(saved[key])) history[key] = saved[key];
    } catch (_) {
        /* no history yet */
    }

    const rooms: string[] = [LOBBY, ...Object.keys(history).filter((r) => r !== LOBBY)];
    const unread: Record<string, number> = {};
    let members: Record<string, unknown[]> = {};
    let room = LOBBY;
    let previousRoom = LOBBY;
    let pendingRoom = "";
    let input = "";
    let scroll = 0;
    let status = "connecting";
    let session: Session | null = null;
    let joined = false;
    let running = true;
    let lastSeen = 0;

    // ── Persistence ──
    const save = async (path: string, data: string) => {
        try {
            try {
                await fs.mkdir(CONFIG_DIR);
            } catch (_) {
                /* already there */
            }
            await fs.writeFile(path, data);
        } catch (_) {
            /* not fatal: the chat keeps working in memory */
        }
    };
    const saveConfig = () =>
        save(CONFIG_PATH, asciiJson({ ...cfg, server, port, nickname, clientId }, 2));
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    const saveHistory = () => save(HISTORY_PATH, asciiJson(history));

    // ── Screen ──
    let drawing: Promise<void> = Promise.resolve();
    const draw = () => {
        drawing = drawing
            .then(async () => {
                if (!running) return;
                const size = (await std.getScreenInfo()) || {};
                const height = Math.max(6, size.lines || 24);
                const width = Math.max(20, (size.columns || 80) - 1);

                const others = rooms.filter((r) => r !== room && unread[r]).map((r) => `${r}(${unread[r]})`);
                const header = [
                    "NovaTalk",
                    room,
                    `${nickname}@${server}`,
                    status,
                    members[room] ? `${members[room].length} online` : "",
                    others.length ? `new: ${others.join(" ")}` : "",
                ]
                    .filter(Boolean)
                    .join(" | ");

                const body = (history[room] || []).flatMap((m) => formatMessage(m, width));
                const rows = height - 3;
                scroll = Math.max(0, Math.min(scroll, body.length - rows));
                const visible = body.slice(Math.max(0, body.length - rows - scroll), body.length - scroll);

                let out = `\x1b[1;1H\x1b[7m${inputHead(sanitize(header), width)}\x1b[0m`;
                for (let i = 0; i < rows; i++) out += `\x1b[${i + 2};1H${visible[i] ?? ""}\x1b[K`;
                out += `\x1b[${height - 1};1H${"-".repeat(width)}\x1b[K`;
                out += `\x1b[${height};1H> ${inputView(input, width - 3)}\x1b[K`;
                await std.print(out);
            })
            .catch(() => {});
        return drawing;
    };
    const inputHead = (text: string, width: number) => Array.from(text).slice(0, width).join("").padEnd(width);

    const push = (target: string, msg: Omit<ChatMsg, "ts"> & { ts?: number }) => {
        if (!rooms.includes(target)) rooms.push(target);
        const list = (history[target] ||= []);
        list.push({ ...msg, ts: msg.ts || Date.now() });
        if (list.length > HISTORY_LIMIT) list.shift();
        if (target !== room) unread[target] = (unread[target] || 0) + 1;
        if (historyTimer) clearTimeout(historyTimer);
        historyTimer = setTimeout(() => void saveHistory(), 800);
        void draw();
    };
    const note = (text: string) => push(room, { from: "*", text, sys: true });
    const fail = (text: string) => push(room, { from: "!", text, err: true });
    const pushDesktopNotif = async (title: string, message: string) => {
        try {
            await shell.send(AST_IDENTITY, { type: "DESKTOP_NOTIF", title, message });
        } catch (e: any) {
            await std.log(`desktop notification failed: ${e?.message || e}`, "novatalk");
        }
    };

    // ── Network ──
    const send = async (message: Record<string, unknown>) => {
        if (!session) return fail("not connected (try /reconnect)");
        try {
            const sent = await net.sendto(session.fd, server, port, JSON.stringify(message), FLAG, session.localPort);
            if (sent === false) fail("send failed: network rejected the packet");
        } catch (e: any) {
            fail(`send failed: ${e?.message || e}`);
        }
    };

    const join = () =>
        send({
            t: "join",
            clientId,
            nickname,
            active_status: cfg.active_status ?? 1,
            phone: cfg.phone_number || "",
            email: cfg.email || "",
        });

    const enterRoom = (next: string) => {
        if (next === room) return;
        previousRoom = room;
        room = next;
        unread[room] = 0;
        scroll = 0;
        void draw();
    };

    const disconnect = async () => {
        const old = session;
        if (!old) return;
        if (joined) await send({ t: "leave", room, clientId });
        session = null;
        joined = false;
        try {
            await net.close(old.fd);
        } catch (_) {
            /* already closed */
        }
    };

    const handle = (msg: any) => {
        const target = sanitize(msg.room || room).replace(/\n/g, "");
        const text = String(msg.text || msg.message || "");
        if (msg.t === "self") {
            joined = true;
            if (msg.nickname) nickname = String(msg.nickname);
            void saveConfig();
            note(`you are ${nickname} (${msg.role || "guest"})`);
        } else if (msg.t === "chat") {
            const from = sanitize(msg.from);
            push(target, { from, text, ts: msg.ts });
            if (from && from !== nickname) {
                void pushDesktopNotif(`💬 ${from} · ${target}`, sanitize(text));
            }
        } else if (msg.t === "sys") {
            push(target, { from: "*", text, ts: msg.ts, sys: true });
        } else if (msg.t === "rooms" && Array.isArray(msg.list)) {
            for (const entry of msg.list) if (typeof entry === "string" && !rooms.includes(entry)) rooms.push(entry);
            // The server confirms a new room by listing it.
            if (pendingRoom && msg.list.includes(pendingRoom)) {
                enterRoom(pendingRoom);
                pendingRoom = "";
            }
            void draw();
        } else if (msg.t === "presence" && msg.rooms) {
            members = msg.rooms;
            void draw();
        } else if (msg.t === "error") {
            const code = String(msg.code || "");
            if (code === "ROOM_DENIED") enterRoom(previousRoom);
            if (code === "ADMIN_ONLY" || code === "ROOM_EXISTS") pendingRoom = "";
            fail(text || code);
            if (code === "NICK_TAKEN" && !joined) note("pick another name with /nickname <name>");
            if (code === "BANNED") {
                status = "banned";
                void disconnect();
            }
        } else if (msg.t === "kicked") {
            fail(text || "you were kicked");
            if (target === room) enterRoom(LOBBY);
        } else if (msg.t === "banned") {
            status = "banned";
            fail(text || "you were banned");
            void disconnect();
        }
    };

    const receive = async (current: Session) => {
        while (running && session === current) {
            try {
                const pkt = await net.recv(current.fd);
                if (!pkt || typeof pkt.data !== "string") continue;
                const msg = JSON.parse(pkt.data);
                lastSeen = Date.now();
                if (status !== "connected") status = "connected";
                handle(msg);
            } catch (e) {
                if (e instanceof SyntaxError) continue;
                if (session === current) {
                    status = "disconnected";
                    fail("connection lost (try /reconnect)");
                }
                return;
            }
        }
    };

    const connect = async () => {
        await disconnect();
        status = "connecting";
        note(`connecting to ${server}:${port}...`);
        try {
            session = await openSession(net, fs, server, port);
        } catch (e: any) {
            status = "disconnected";
            fail(`${e?.message || e} (try /reconnect)`);
            return;
        }
        status = "connected";
        lastSeen = Date.now();
        if (session.warning) fail(session.warning);
        note(`encrypted client-server link (server can read messages), fingerprint ${session.fingerprint}`);
        room = LOBBY;
        void receive(session);
        await join();
    };

    // ── Input ──
    const submit = async () => {
        const text = input.trim();
        input = "";
        scroll = 0;
        if (!text) return;

        const [command, ...rest] = text.split(/\s+/);
        const argument = rest.join(" ");
        if (!text.startsWith("/")) {
            if (!joined) return fail("not joined yet");
            push(room, { from: nickname, text, own: true });
            await send({ t: "msg", room, text, ts: Date.now() });
        } else if (command === "/quit" || command === "/exit") {
            running = false;
        } else if (command === "/help") {
            note(COMMANDS.join("\n"));
        } else if (command === "/clear") {
            history[room] = [];
            void saveHistory();
        } else if (command === "/rooms") {
            note(`rooms: ${rooms.join(" ")}`);
        } else if (command === "/reconnect") {
            await connect();
        } else if (command === "/join") {
            const next = roomName(argument);
            if (!rooms.includes(next)) return fail("unknown room (see /rooms, or /create <room>)");
            enterRoom(next);
            await send({ t: "switch", room: next, clientId });
        } else if (command === "/create") {
            const next = roomName(argument);
            if (!next) return fail("usage: /create <room>");
            pendingRoom = next;
            await send({ t: "create", room: next, clientId });
        } else if (command === "/nickname" && !joined) {
            // The server only takes commands from joined sessions.
            if (!argument) return fail("usage: /nickname <name>");
            nickname = argument;
            await join();
        } else {
            await send({ t: "cmd", room, text, clientId });
        }
    };

    const ping = setInterval(
        () => {
            if (session) void send({ t: "ping", ts: Date.now() });
        },
        Math.max(3, parseInt(cfg.heartbeatInterval) || 15) * 1000,
    );
    const watch = setInterval(() => {
        if (session && status === "connected" && Date.now() - lastSeen > SILENCE_MS) {
            status = "no response (/reconnect)";
        }
        void draw(); // also follows terminal resizes
    }, 3000);

    const cleanup = async () => {
        running = false;
        clearInterval(ping);
        clearInterval(watch);
        if (historyTimer) clearTimeout(historyTimer);
        await drawing;
        await disconnect();
        await saveHistory();
        await keyboard.disable();
        await std.print("\x1b[0m\x1b[2J\x1b[1;1H");
    };

    // Ctrl+C raises SIGINT even in raw mode: leave the terminal usable.
    await shell.onSignal("SIGINT", async () => {
        await cleanup();
        await shell.exit(130);
    });

    await keyboard.enable();
    try {
        await std.print("\x1b[2J");
        await saveConfig();
        void draw();
        void connect();

        while (running) {
            const key = await keyboard.readKey();
            if (!key || key.key === "Ctrl+C" || key.key === "Ctrl+D") break;
            if (key.key === "Enter") await submit();
            else if (key.key === "Backspace" || key.key === "Ctrl+H") input = Array.from(input).slice(0, -1).join("");
            else if (key.key === "Ctrl+U") input = "";
            else if (key.key === "PageUp") scroll += 5;
            else if (key.key === "PageDown") scroll -= 5;
            else if (!key.ctrl && !key.alt && Array.from(key.key).length === 1) input += key.key;
            if (running) void draw();
        }
    } finally {
        await cleanup();
    }
    await shell.exit(0);
});
