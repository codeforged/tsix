import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
const { createGateway, configFromEnv, runArgs } = require("./gateway.js");

// `docker` tiruan: `exec … socat - TCP:…` disambungkan ke server DOME tiruan.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-"));
const fake = path.join(dir, "docker");
const seen: string[] = [];
let backend: http.Server;
let gw: any;
let base = "";

beforeAll(async () => {
    backend = http.createServer((req, res) => {
        seen.push(JSON.stringify(req.headers));
        res.end(`dome ${req.url}`);
    });
    backend.on("upgrade", (_req, socket) => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        socket.pipe(socket);
    });
    await new Promise<void>((r) => backend.listen(0, "127.0.0.1", r));
    const port = (backend.address() as net.AddressInfo).port;
    fs.writeFileSync(
        fake,
        `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === "exec" && a[1] === "-i") {
  const s = require("net").connect(${port}, "127.0.0.1");
  process.stdin.pipe(s).pipe(process.stdout);
  s.on("close", () => process.exit(0));
}
`,
        { mode: 0o755 },
    );
    gw = createGateway({ ...configFromEnv({}), docker: fake, maxSessions: 2 });
    await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
    base = `127.0.0.1:${gw.server.address().port}`;
});

afterAll(async () => {
    await gw.close();
    gw.server.closeAllConnections();
    backend.close();
});

const call = (method: string, url: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
        const req = http.request(`http://${base}${url}`, { method, headers, agent: false }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () =>
                resolve({ status: res.statusCode!, body, cookie: (res.headers["set-cookie"]?.[0] || "").split(";")[0] }),
            );
        });
        req.on("error", reject);
        req.end();
    });

const start = (ip: string) => call("POST", "/start", { origin: `http://${base}`, "x-real-ip": ip });

describe("playground gateway", () => {
    it("container tanpa jaringan, tanpa privilege, tanpa mount host", () => {
        const args: string[] = runArgs(configFromEnv({}), "x");
        const line = args.join(" ");
        expect(line).toContain("--network none");
        expect(line).toContain("--read-only");
        expect(line).toContain("--cap-drop ALL");
        expect(line).toContain("no-new-privileges");
        expect(line).toContain("--user 10001:10001");
        for (const bad of ["-v", "--volume", "--mount", "--privileged", "-p", "--publish"]) expect(args).not.toContain(bad);
    });

    it("tanpa sesi hanya halaman awal; DOME tidak tersentuh", async () => {
        const r = await call("GET", "/dome-client-core.js", { cookie: "tsixplay=" + "0".repeat(48) });
        expect(r.body).toContain("TSIX Playground");
        expect(seen).toHaveLength(0);
    });

    it("start butuh origin sendiri; setelah itu diteruskan tanpa cookie", async () => {
        expect((await call("POST", "/start", { origin: "https://jahat.example" })).status).toBe(403);
        const s = await start("1.1.1.1");
        expect(s.status).toBe(303);
        const r = await call("GET", "/dome-client-core.js", { cookie: s.cookie });
        expect(r.body).toContain("dome /dome-client-core.js");
        expect(seen.at(-1)).not.toContain("tsixplay");
    });

    it("WebSocket: hanya dengan origin sendiri", async () => {
        const s = await start("2.2.2.2");
        const upgrade = (origin: string) =>
            new Promise<string>((resolve) => {
                const sock = net.connect(gw.server.address().port, "127.0.0.1");
                let out = "";
                sock.on("data", (d) => {
                    out += d;
                    if (out.includes("\r\n\r\n") && !out.includes("ping")) sock.write("ping");
                    if (out.includes("ping")) sock.destroy();
                });
                sock.on("close", () => resolve(out));
                sock.write(
                    `GET / HTTP/1.1\r\nHost: ${base}\r\nOrigin: ${origin}\r\nCookie: ${s.cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
                );
            });
        expect(await upgrade("https://jahat.example")).toBe("");
        expect(await upgrade(`http://${base}`)).toContain("ping");
    });

    it("jumlah sesi dibatasi, satu per IP", async () => {
        expect(gw.sessions.size).toBe(2);
        expect((await start("3.3.3.3")).status).toBe(503);
        expect((await start("1.1.1.1")).status).toBe(303);
        expect(gw.sessions.size).toBe(2);
    });
});
