#!/usr/bin/env node
/**
 * Gateway playground: satu container sekali pakai per pengunjung.
 *
 * Dijalankan di host VPS, hanya di 127.0.0.1, di belakang nginx (HTTPS).
 * Container tidak punya jaringan; satu-satunya jalan masuk adalah
 * `docker exec -i <container> socat - TCP:127.0.0.1:8080`.
 *
 * Akses ke Docker setara root, jadi kode ini sengaja kecil: tidak ada satu pun
 * masukan pengunjung yang menjadi argumen docker.
 */
"use strict";
const http = require("http");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const LABEL = "tsix-playground";
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);

function configFromEnv(env = process.env) {
    return {
        docker: env.PLAY_DOCKER || "docker",
        image: env.PLAY_IMAGE || "tsix-playground",
        runtime: env.PLAY_RUNTIME || "", // mis. "runsc" (gVisor)
        port: num(env.PLAY_PORT, 7000),
        origin: env.PLAY_ORIGIN || "", // mis. https://play.iot-hub.site
        maxSessions: num(env.PLAY_MAX_SESSIONS, 3),
        ttlMs: num(env.PLAY_TTL_MINUTES, 15) * 60000,
        idleMs: num(env.PLAY_IDLE_MINUTES, 3) * 60000,
        memory: env.PLAY_MEMORY || "512m",
        cpus: env.PLAY_CPUS || "0.5",
        maxConnections: 24,
    };
}

/** Semua batas isolasi container ada di sini. */
function runArgs(cfg, name) {
    const tmpfs = "rw,nosuid,nodev,noexec,uid=10001,gid=10001,mode=0700";
    return [
        "run", "-d", "--rm", "--init",
        "--name", name,
        "--label", LABEL,
        "--network", "none",
        "--read-only",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--user", "10001:10001",
        "--pids-limit", "256",
        "--memory", cfg.memory,
        "--memory-swap", cfg.memory,
        "--cpus", cfg.cpus,
        "--ulimit", "nofile=1024:1024",
        "--ipc", "private",
        "--log-driver", "none",
        "--tmpfs", `/run/tsix:${tmpfs},size=64m`,
        "--tmpfs", `/app/.mqtnl2-state:${tmpfs},size=1m`,
        "--tmpfs", `/tmp:${tmpfs},size=32m`,
        "--env", `PLAY_MAX_SECONDS=${Math.ceil(cfg.ttlMs / 1000) + 60}`,
        ...(cfg.runtime ? ["--runtime", cfg.runtime] : []),
        cfg.image,
    ];
}

const execArgs = (name) => ["exec", "-i", name, "socat", "-", "TCP:127.0.0.1:8080"];

const PAGE = (body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>TSIX Playground</title>
<style>body{font:16px system-ui;background:#1a1a2e;color:#e0e0e0;display:grid;place-items:center;min-height:90vh;text-align:center}
button{font:inherit;padding:.7em 2em;border:0;border-radius:6px;background:#4caf50;color:#fff;cursor:pointer}code{color:#8fd694}</style>
<main>${body}</main>`;

function createGateway(cfg) {
    /** token → { name, ip, born, lastUsed, ready, sockets } */
    const sessions = new Map();

    const docker = (args) =>
        new Promise((resolve, reject) =>
            execFile(cfg.docker, args, { timeout: 30000 }, (err, out) => (err ? reject(err) : resolve(out))),
        );

    function destroy(token) {
        const s = sessions.get(token);
        if (!s) return Promise.resolve();
        sessions.delete(token);
        for (const socket of s.sockets) socket.destroy();
        return docker(["rm", "-f", s.name]).catch(() => undefined);
    }

    function sessionOf(req) {
        const m = /(?:^|;\s*)tsixplay=([0-9a-f]{48})(?:;|$)/.exec(req.headers.cookie || "");
        const s = m && sessions.get(m[1]);
        return s && s.ready ? { token: m[1], ...{ s } } : null;
    }

    const clientIp = (req) => String(req.headers["x-real-ip"] || req.socket.remoteAddress);

    /** Cegah halaman lain memakai cookie pengunjung (CSRF / WebSocket hijack). */
    const sameOrigin = (req) => {
        const origin = req.headers.origin;
        if (!origin) return false;
        if (cfg.origin) return origin === cfg.origin;
        return origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
    };

    function reply(res, status, body, headers = {}) {
        res.writeHead(status, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            ...headers,
        });
        res.end(PAGE(body));
    }

    async function start(req, res) {
        const ip = clientIp(req);
        for (const [token, s] of sessions) if (s.ip === ip) await destroy(token);
        if (sessions.size >= cfg.maxSessions) {
            return reply(res, 503, "<h2>The playground is full</h2><p>Please try again in a few minutes.</p>");
        }
        const token = crypto.randomBytes(24).toString("hex");
        const s = { name: `${LABEL}-${crypto.randomBytes(6).toString("hex")}`, ip, born: Date.now(), lastUsed: Date.now(), ready: false, sockets: new Set() };
        sessions.set(token, s); // slot dipesan sebelum await pertama
        try {
            await docker(runArgs(cfg, s.name));
            const deadline = Date.now() + 45000;
            for (;;) {
                try {
                    await docker(["exec", s.name, "socat", "-u", "OPEN:/dev/null", "TCP:127.0.0.1:8080"]);
                    break;
                } catch (e) {
                    if (Date.now() > deadline) throw e;
                    await new Promise((r) => setTimeout(r, 500));
                }
            }
        } catch (e) {
            console.error(`[gateway] start failed: ${e.message}`);
            await destroy(token);
            return reply(res, 500, "<h2>Could not start a session</h2><p>Please try again later.</p>");
        }
        s.ready = true;
        s.born = s.lastUsed = Date.now();
        const secure = cfg.origin.startsWith("https://") ? "; Secure" : "";
        res.writeHead(303, { Location: "/", "Set-Cookie": `tsixplay=${token}; Path=/; HttpOnly; SameSite=Lax${secure}` });
        res.end();
    }

    /** Teruskan satu koneksi ke DOME di dalam container. Cookie tidak ikut. */
    function forward(req, socket, head, s) {
        if (s.sockets.size >= cfg.maxConnections) return socket.destroy();
        const upgrade = !!req.headers.upgrade;
        const lines = [`${req.method} ${req.url} HTTP/1.1`, "Host: playground"];
        for (const h of ["upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"]) {
            if (req.headers[h]) lines.push(`${h}: ${req.headers[h]}`);
        }
        lines.push(`Connection: ${upgrade ? "Upgrade" : "close"}`);
        const child = spawn(cfg.docker, execArgs(s.name), { stdio: ["pipe", "pipe", "ignore"] });
        s.sockets.add(socket);
        const done = () => {
            s.sockets.delete(socket);
            s.lastUsed = Date.now();
            socket.destroy();
            child.kill();
        };
        socket.on("close", done);
        socket.on("error", done);
        child.on("error", done);
        child.stdin.on("error", () => undefined);
        child.stdout.pipe(socket);
        child.stdin.write(lines.join("\r\n") + "\r\n\r\n");
        if (head && head.length) child.stdin.write(head);
        if (upgrade) socket.pipe(child.stdin);
    }

    const server = http.createServer((req, res) => {
        const path = (req.url || "/").split("?")[0];
        const found = sessionOf(req);
        if (req.method === "POST") {
            if (!sameOrigin(req)) return reply(res, 403, "<p>Origin not allowed.</p>");
            if (path === "/start") return void start(req, res);
            if (path === "/end" && found) return void destroy(found.token).then(() => reply(res, 200, '<p>Session ended.</p><p><a href="/">Start again</a></p>'));
            return reply(res, 404, "<p>Not found.</p>");
        }
        if (req.method !== "GET") return reply(res, 405, "<p>Not supported.</p>");
        if (!found) {
            return reply(res, 200, `<h1>TSIX Playground</h1>
<p>Your own disposable TSIX desktop, available for ${cfg.ttlMs / 60000} minutes.</p>
<p>Login: <code>guest</code> / <code>guest</code></p>
<form method="post" action="/start"><button>Start</button></form>`);
        }
        found.s.lastUsed = Date.now();
        forward(req, req.socket, null, found.s);
    });

    server.on("upgrade", (req, socket, head) => {
        const found = sessionOf(req);
        if (!found || !sameOrigin(req)) return socket.destroy();
        forward(req, socket, head, found.s);
    });
    server.headersTimeout = 10000;
    server.maxConnections = 200;

    const reaper = setInterval(() => {
        const now = Date.now();
        for (const [token, s] of sessions) {
            if (s.ready && (now - s.born > cfg.ttlMs || (s.sockets.size === 0 && now - s.lastUsed > cfg.idleMs))) void destroy(token);
        }
    }, 5000);
    reaper.unref();

    return {
        server,
        sessions,
        destroy,
        async removeLeftovers() {
            const ids = (await docker(["ps", "-aq", "--filter", `label=${LABEL}`])).split(/\s+/).filter(Boolean);
            if (ids.length) await docker(["rm", "-f", ...ids]);
        },
        async close() {
            clearInterval(reaper);
            await Promise.all([...sessions.keys()].map(destroy));
            server.close();
        },
    };
}

module.exports = { createGateway, configFromEnv, runArgs };

if (require.main === module) {
    const cfg = configFromEnv();
    if (process.argv.includes("--print-run-args")) {
        console.log(runArgs(cfg, "tsix-playground-check").join("\n"));
        process.exit(0);
    }
    const gw = createGateway(cfg);
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => gw.close().then(() => process.exit(0)));
    gw.removeLeftovers()
        .then(() => gw.server.listen(cfg.port, "127.0.0.1", () => console.log(`[gateway] http://127.0.0.1:${cfg.port}`)))
        .catch((e) => {
            console.error(`[gateway] ${e.message}`);
            process.exit(1);
        });
}
