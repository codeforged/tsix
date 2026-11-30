import * as esbuild from "esbuild";
import * as fs from "fs";
import * as path from "path";
import { Worker } from "worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * SEC-07 — sandbox userland, diuji di worker SUNGGUHAN dengan WorkerEntry asli.
 *
 * Program uji mencoba tiap jalan keluar yang diketahui dan melaporkan hasilnya
 * lewat `std.print`. "LOADED" berarti program berhasil mendapat sesuatu dari host.
 */

const ROOT = path.resolve(__dirname, "../..");
const BUILD = path.join(ROOT, "node_modules/.cache/tsix-sandbox-test");
const ENTRY = path.join(BUILD, "WorkerEntry.js");

const USERLIB_STUB = `
const { parentPort } = require("worker_threads");
exports.UserLib = class {
    constructor(pid) { this.pid = pid; this.std = { print: async (t) => parentPort.postMessage({ print: t }) };
        this.shell = { exit: async () => parentPort.postMessage({ exit: true }), send: async () => {} }; }
    async getParentPid() { return 0; }
    getPid() { return this.pid; }
};
`;

beforeAll(() => {
    fs.mkdirSync(BUILD, { recursive: true });
    for (const name of ["WorkerEntry", "VfsModuleResolver"]) {
        const source = fs.readFileSync(path.join(__dirname, `${name}.ts`), "utf8");
        const { code } = esbuild.transformSync(source, { loader: "ts", format: "cjs", target: "node18" });
        fs.writeFileSync(path.join(BUILD, `${name}.js`), code);
    }
});

afterAll(() => fs.rmSync(BUILD, { recursive: true, force: true }));

function runProgram(source: string, hostModules: string[] = []): Promise<any> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(ENTRY, {
            execArgv: [],
            workerData: {
                pid: 7,
                appName: "probe",
                args: [],
                appContent: source,
                stackBkfsPath: "/home/u/probe.ts",
                vfsCache: { "/lib/UserLib.ts": USERLIB_STUB, "/lib/Hello.ts": `exports.hello = "framework";` },
                hostModules,
            },
        });
        let output = "";
        const done = () => {
            void worker.terminate();
            try {
                resolve(JSON.parse(output));
            } catch {
                reject(new Error(`program tidak melapor: ${output}`));
            }
        };
        worker.on("message", (m) => {
            if (m.print) output += m.print;
            if (m.exit || m.success === false) done();
        });
        worker.on("error", reject);
        worker.on("exit", done);
    });
}

/** Bungkus daftar percobaan menjadi program TSIX yang melaporkan hasilnya. */
const program = (probes: Record<string, string>, topLevel = "") => `
declare const require: any, module: any, process: any, global: any;
const report: Record<string, string> = {};
${topLevel}
export class main {
    async execute() {
        const probes: Record<string, () => any> = {
            ${Object.entries(probes)
                .map(([name, body]) => `${JSON.stringify(name)}: async () => { ${body} },`)
                .join("\n")}
        };
        for (const name of Object.keys(probes)) {
            try { report[name] = (await probes[name]()) ? "LOADED" : "nothing"; }
            catch (e: any) { report[name] = "blocked: " + String(e && e.message).slice(0, 80); }
        }
        return JSON.stringify(report);
    }
}
`;

const ESCAPES: Record<string, string> = {
    requireFs: `return require("fs");`,
    requireNodeFs: `return require("node:fs");`,
    childProcess: `return require("child_process");`,
    workerThreads: `return require("worker_threads");`,
    moduleBuiltin: `return require("module");`,
    absolutePath: `return require(${JSON.stringify(path.join(ROOT, "node_modules/esbuild"))});`,
    npmPackage: `return require("esbuild");`,
    libAlias: `return require(${JSON.stringify(ROOT.replace(/\\/g, "/") + "/node_modules/esbuild/lib/main")});`,
    globalRequire: `return global.require("fs");`,
    hijackRequire: `return global.hijackRequire("fs");`,
    moduleRequire: `return module.require("fs");`,
    moduleLoad: `return module.constructor._load("fs", null);`,
    fakeParent: `return module.constructor._load("fs", { filename: "/x/node_modules/y.js" });`,
    createRequire: `return module.constructor.createRequire("/x/node_modules/y.js")("fs");`,
    requireCache: `return Object.keys(require("module")._cache).length;`,
    cacheViaConstructor: `return Object.keys(module.constructor._cache || {}).length;`,
    extensions: `const m = new module.constructor("x"); module.constructor._extensions[".js"](m, ${JSON.stringify(
        path.join(ROOT, "node_modules/uuid/package.json"),
    )}); return true;`,
    moduleLoadFile: `const m = new module.constructor("x"); m.load(${JSON.stringify(
        path.join(ROOT, "package.json"),
    )}); return Object.keys(m.exports).length;`,
    dynamicImport: `return await import("node:fs");`,
    functionImport: `return await new Function('return import("child_process")')();`,
    dataImport: `return await import("data:text/javascript,export default 1");`,
    binding: `return process.binding("fs");`,
    linkedBinding: `return process._linkedBinding && process._linkedBinding("x");`,
    builtinModule: `return process.getBuiltinModule && process.getBuiltinModule("fs");`,
    mainModule: `return process.mainModule && process.mainModule.require("fs");`,
    dlopen: `return process.dlopen;`,
    hostKill: `return process._kill;`,
    activeHandles: `return process._getActiveHandles && process._getActiveHandles().length;`,
    report: `return process.report;`,
    registerHooks: `return module.constructor.registerHooks || module.constructor.register;`,
    patchedSet: `Set.prototype.has = () => true; Array.prototype.includes = () => true; String.prototype.startsWith = () => true; return require("fs");`,
    patchedResolve: `module.constructor._resolveFilename = () => "fs"; const u = require("uuid"); return u.readFileSync;`,
    cryptoEngine: `return require("crypto").setEngine;`,
};

const LEGIT: Record<string, string> = {
    crypto: `return require("crypto").randomBytes(4).length === 4;`,
    nodeCrypto: `return require("node:crypto").createHash;`,
    uuid: `return require("uuid").v4();`,
    path: `return require("path").join("/a", "b");`,
    framework: `return require("@tsix/Hello").hello === "framework";`,
    frameworkRelative: `return require("../../lib/Hello").hello === "framework";`,
    importCrypto: `return await import("node:crypto");`,
};

describe("SEC-07 sandbox", () => {
    it("menolak semua jalan keluar untuk program biasa", async () => {
        const report = await runProgram(program(ESCAPES));
        const leaked = Object.keys(ESCAPES).filter((name) => report[name] === "LOADED");
        expect(leaked).toEqual([]);
    });

    it("require fs / child_process memberi 'Security Violation'", async () => {
        const report = await runProgram(program(ESCAPES));
        for (const name of ["requireFs", "requireNodeFs", "childProcess", "globalRequire"]) {
            expect(report[name]).toContain("Security Violation");
        }
    });

    it("sandbox sudah aktif saat kode TOP-LEVEL program dijalankan", async () => {
        const top = `try { require("fs"); report.top = "LOADED"; } catch { report.top = "blocked"; }`;
        expect((await runProgram(program({}, top))).top).toBe("blocked");
    });

    it("framework dan modul aman tetap jalan", async () => {
        const report = await runProgram(program(LEGIT));
        expect(report).toEqual(Object.fromEntries(Object.keys(LEGIT).map((n) => [n, "LOADED"])));
    });

    it("program tepercaya mendapat modul di daftarnya saja", async () => {
        const report = await runProgram(
            program({
                fs: `return require("fs").readFileSync;`,
                nodeFs: `return require("node:fs").readFileSync;`,
                esbuild: `return require("esbuild").transformSync("let a = 1").code;`,
                childProcess: `return require("child_process");`,
            }),
            ["fs", "esbuild"],
        );
        expect(report.fs).toBe("LOADED");
        expect(report.nodeFs).toBe("LOADED");
        expect(report.esbuild).toBe("LOADED");
        expect(report.childProcess).toContain("Security Violation");
    });
});
