var import_worker_threads = require("worker_threads");
var import_VfsModuleResolver = require("./VfsModuleResolver");
const vfsBytesToUtf8 = (raw) => raw === null || raw === void 0 ? "" : Buffer.from(raw, "latin1").toString("utf8");
const WM_PID_FILE = "/var/run/asteracea/wm-pid";
const realExit = process.exit.bind(process);
const hostRequire = typeof require !== "undefined" ? require : null;
const path = hostRequire ? hostRequire("path") : null;
const Module = hostRequire ? hostRequire("module") : null;
function resolveRelativeModuleId(parentId, request) {
  const parts = parentId.split("/");
  parts.pop();
  for (const seg of request.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 1) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}
let programModules = {};
let sandboxGate = null;
if (Module && path) {
  const originalLoad = Module._load;
  const vfsCache = import_worker_threads.workerData.vfsCache || {};
  const moduleCache = /* @__PURE__ */ Object.create(null);
  const moduleIdByFile = {};
  Module._load = function(request, parent, isMain) {
    let normalizedRequest = request;
    if (request.startsWith(".")) {
      if (request.includes("/common/")) {
        normalizedRequest = "@common/" + request.split("/common/")[1];
      } else if (request.includes("/lib/")) {
        normalizedRequest = "@tsix/" + request.split("/lib/")[1];
      } else if (parent && parent.filename) {
        const parentId = moduleIdByFile[parent.filename];
        if (parentId) {
          normalizedRequest = resolveRelativeModuleId(parentId, request);
        } else {
          const vfsTarget = parent.filename.startsWith("/") ? (0, import_VfsModuleResolver.resolveVfsRelative)(parent.filename, request) : null;
          if (vfsTarget && programModules[vfsTarget]) {
            normalizedRequest = vfsTarget;
          } else {
            const basename = path.basename(parent.filename);
            if (basename.startsWith("@tsix_") && request.startsWith("./")) {
              normalizedRequest = "@tsix/" + request.substring(2);
            } else if (basename.startsWith("@common_") && request.startsWith("./")) {
              normalizedRequest = "@common/" + request.substring(2);
            }
          }
        }
      }
    }
    if (moduleCache[normalizedRequest]) return moduleCache[normalizedRequest];
    let vfsPath = null;
    if (normalizedRequest.startsWith("@tsix/")) {
      vfsPath = "/lib/" + normalizedRequest.substring(6) + ".ts";
    } else if (normalizedRequest.startsWith("@common/")) {
      vfsPath = "/lib/common/" + normalizedRequest.substring(8) + ".ts";
    }
    if (!vfsPath && programModules[normalizedRequest]) {
      const content = programModules[normalizedRequest];
      const dummyFilename = path.join(process.cwd(), normalizedRequest.replace(/\//g, "_") + ".js");
      const newMod = new Module(dummyFilename, parent);
      newMod.filename = dummyFilename;
      newMod.paths = Module._nodeModulePaths(process.cwd());
      moduleIdByFile[dummyFilename] = normalizedRequest;
      newMod._compile(content, dummyFilename);
      moduleCache[normalizedRequest] = newMod.exports;
      return newMod.exports;
    }
    if (vfsPath && vfsCache[vfsPath]) {
      const content = vfsCache[vfsPath];
      const dummyFilename = path.join(process.cwd(), normalizedRequest.replace("/", "_") + ".js");
      const newMod = new Module(dummyFilename, parent);
      newMod.filename = dummyFilename;
      newMod.paths = Module._nodeModulePaths(process.cwd());
      moduleIdByFile[dummyFilename] = normalizedRequest;
      newMod._compile(content, dummyFilename);
      moduleCache[normalizedRequest] = newMod.exports;
      return newMod.exports;
    }
    if (sandboxGate) {
      const gated = sandboxGate(request, parent);
      if (gated) return gated.exports;
    }
    return originalLoad.apply(this, arguments);
  };
  global.hijackRequire = (id) => {
    if (hostRequire) return hostRequire(id);
    throw new Error(`Require failed for ${id} (No host require)`);
  };
}
const hijackRequire = (id) => global.hijackRequire ? global.hijackRequire(id) : hostRequire ? hostRequire(id) : null;
if (typeof require !== "undefined") {
  global.require = hijackRequire;
}
const v8Stats = typeof require !== "undefined" ? require("v8") : null;
if (import_worker_threads.parentPort) {
  import_worker_threads.parentPort.on("message", (msg) => {
    const requestId = msg && msg.__tsixMemStatRequest;
    if (typeof requestId !== "string") return;
    try {
      const m = process.memoryUsage();
      let heapLimit = 0;
      try {
        heapLimit = v8Stats ? v8Stats.getHeapStatistics().heap_size_limit : 0;
      } catch (_) {
      }
      import_worker_threads.parentPort.postMessage({
        __tsixMemStat: requestId,
        stats: {
          heapUsed: m.heapUsed,
          heapTotal: m.heapTotal,
          external: m.external,
          arrayBuffers: m.arrayBuffers,
          heapLimit
        }
      });
    } catch (_) {
      import_worker_threads.parentPort.postMessage({ __tsixMemStat: requestId, stats: null });
    }
  });
}
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error("[Worker Fatal] Unhandled Rejection:", msg);
  trySendErrorToParent(msg);
  realExit(1);
});
process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[Worker Fatal] Uncaught Exception:", msg);
  trySendErrorToParent(msg);
  realExit(1);
});
function trySendErrorToParent(message) {
  try {
    const lib = global._tsixLib;
    if (lib && typeof lib.getParentPid === "function" && typeof lib.shell?.send === "function") {
      lib.getParentPid().then((parentPid) => {
        if (parentPid) {
          lib.shell.send(parentPid, {
            type: "GUI_WINDOW_ERROR",
            wid: "",
            pid: lib.getPid(),
            file: "",
            error: `Runtime Error: ${message}`,
            context: "runtime",
            timestamp: (/* @__PURE__ */ new Date()).toISOString().replace("T", " ").substring(0, 19)
          });
        }
      }).catch(() => {
      });
    }
  } catch (_) {
  }
}
const SAFE_MODULES = [
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "path",
  "path/posix",
  "path/win32",
  "punycode",
  "querystring",
  "stream",
  "stream/consumers",
  "stream/promises",
  "string_decoder",
  "timers",
  "timers/promises",
  "url",
  "util",
  "util/types",
  "zlib"
];
const SAFE_PACKAGES = ["bcryptjs", "uuid"];
const PROCESS_ESCAPES = [
  "_debugEnd",
  "_debugProcess",
  "_getActiveHandles",
  "_getActiveRequests",
  "_kill",
  "_linkedBinding",
  "abort",
  "binding",
  "chdir",
  "dlopen",
  "execve",
  "getBuiltinModule",
  "loadEnvFile",
  "mainModule",
  "report"
];
const MODULE_ESCAPES = ["enableCompileCache", "findPackageJSON", "register", "registerHooks", "runMain"];
const violation = (mod) => new Error(`Security Violation: Module '${String(mod)}' is not allowed in the TSIX sandbox.`);
const sealAway = (target, name) => {
  try {
    Object.defineProperty(target, name, { value: void 0, writable: false, configurable: false });
  } catch (_) {
  }
};
const restrictHostAPI = (hostModules = []) => {
  if (!Module) return;
  const allowed = Array.isArray(hostModules) ? hostModules.filter((m) => typeof m === "string") : [];
  const isPrivileged = allowed.length > 0;
  const table = /* @__PURE__ */ Object.create(null);
  const preload = (name, isBuiltin) => {
    try {
      table[name] = hostRequire(name);
      if (isBuiltin) table["node:" + name] = table[name];
    } catch (_) {
    }
  };
  const safeCrypto = hostRequire("crypto");
  sealAway(safeCrypto, "setEngine");
  for (const name of SAFE_MODULES) preload(name, true);
  for (const name of SAFE_PACKAGES) preload(name, false);
  for (const name of allowed) preload(name.replace(/^node:/, ""), Module.isBuiltin?.(name) === true);
  if (!isPrivileged) {
    if (typeof Module.registerHooks === "function") {
      Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          const conditions = context.conditions;
          for (let i = 0; i < conditions.length; i++) {
            if (conditions[i] === "import" && table[specifier] === void 0) throw violation(specifier);
          }
          return nextResolve(specifier, context);
        }
      });
    } else {
      throw new Error(
        "Security Violation: sandbox needs Node.js >= 22.15 (Module.registerHooks) to block import() of host modules."
      );
    }
  }
  sandboxGate = (request, parent) => {
    const found = table[request];
    if (found !== void 0) return { exports: found };
    const fromDependency = isPrivileged && /[\\/]node_modules[\\/]/.test(String(parent?.filename ?? ""));
    if (fromDependency) return null;
    throw violation(request);
  };
  const guardedLoad = Module._load;
  global.require = (id) => guardedLoad(id, null, false);
  global.hijackRequire = global.require;
  const p = global.process;
  p.exit = forbidden;
  p.kill = forbidden;
  if (!isPrivileged) {
    for (const name of PROCESS_ESCAPES) sealAway(p, name);
    for (const name of MODULE_ESCAPES) sealAway(Module, name);
    for (const key of Object.keys(Module._cache)) delete Module._cache[key];
    for (const key of Object.keys(Module._extensions)) delete Module._extensions[key];
  }
};
const forbidden = () => {
  throw new Error("Security Violation: Direct Host API access is forbidden in TSIX Sandbox.");
};
function emitWorkerError(lib, pid, message) {
  try {
    if (lib && lib.std && typeof lib.std.print === "function") {
      void lib.std.print(`\x1B[31m[Worker ${pid}]\x1B[0m ${message}
`).catch(() => {
        console.error(`[Worker ${pid}] ${message}`);
      });
      return;
    }
  } catch (_) {
  }
  console.error(`[Worker ${pid}] ${message}`);
}
async function notifyLoadError(lib, pid, appName, message) {
  try {
    const timestamp = (/* @__PURE__ */ new Date()).toISOString().replace("T", " ").substring(0, 19);
    const payload = {
      type: "GUI_WINDOW_ERROR",
      wid: "",
      pid,
      file: appName,
      error: message,
      context: "load",
      timestamp
    };
    const parentPid = await lib.getParentPid();
    if (parentPid) {
      await lib.shell.send(parentPid, payload);
    }
    try {
      const wmPidRaw = await lib.fs.readFile(WM_PID_FILE);
      if (wmPidRaw) {
        const wmPid = parseInt(String(wmPidRaw).trim());
        const myPid = lib.getPid();
        if (wmPid && wmPid !== myPid && wmPid !== parentPid) {
          await lib.shell.send(wmPid, payload);
        }
      }
    } catch (_) {
    }
  } catch (_) {
  }
}
async function main() {
  const data = import_worker_threads.workerData;
  const { pid, appName, args, appPath } = data;
  const UserLibMod = hijackRequire("@tsix/UserLib");
  const UserLibClass = UserLibMod.UserLib;
  if (!UserLibClass) {
    console.error(`[Worker ${pid}] CRITICAL ERROR: Failed to load UserLib from VFS Memory Cache!`);
    realExit(1);
  }
  const lib = new UserLibClass(pid);
  global._tsixLib = lib;
  const isJsDirect = !process.execArgv.some((arg) => arg.includes("-r"));
  const targetKey = appName.trim();
  let AppClass = null;
  let finalAppPath = appPath;
  let loadFailure = null;
  let loadErrorDetail = null;
  if (!finalAppPath && data.appContent && Module) {
    try {
      let content = data.appContent;
      const isTypeScript = !(appPath || appName || "").toLowerCase().endsWith(".js");
      const moduleFilename = path.join(process.cwd(), appName + ".js");
      const stackBkfsPath = data.stackBkfsPath;
      const stackFilename = stackBkfsPath ? stackBkfsPath.replace(/\.ts$/, ".js") : moduleFilename;
      const sourceFileName = (stackBkfsPath || moduleFilename).split(/[\\/]/).pop().replace(/\.js$/, ".ts");
      if (stackBkfsPath) {
        try {
          const esbuildMod = hostRequire("esbuild");
          programModules = await (0, import_VfsModuleResolver.collectRelativeModules)({
            entryId: stackBkfsPath.replace(/\.(ts|js)$/i, ""),
            source: content,
            // Isi VFS = BYTE; modul relatif dikompilasi sebagai TEKS.
            readFile: async (vfsPath) => vfsBytesToUtf8(await lib.fs.readFile(vfsPath)),
            transpile: (src, moduleId) => esbuildMod.transformSync(src, {
              loader: "ts",
              format: "cjs",
              target: "node18",
              sourcemap: "inline",
              sourcefile: moduleId.split("/").pop() + ".ts"
            }).code
          });
        } catch (e) {
          console.error(`[Worker ${pid}] Local module scan failed: ${e.message}`);
        }
      }
      if (isTypeScript) {
        try {
          const esbuild = hostRequire("esbuild");
          const result = esbuild.transformSync(content, {
            loader: "ts",
            format: "cjs",
            target: "node18",
            sourcemap: "inline",
            sourcefile: sourceFileName
          });
          content = result.code;
        } catch (transpileErr) {
          loadFailure = "transpile failed";
          loadErrorDetail = `TS Transpile Error: ${transpileErr.message}`;
          emitWorkerError(lib, pid, `TS Transpile Error: ${transpileErr.message}`);
          throw transpileErr;
        }
      }
      restrictHostAPI(data.hostModules);
      const appModule = new Module(moduleFilename, module.parent);
      appModule.filename = stackFilename;
      appModule.paths = Module._nodeModulePaths(path.dirname(moduleFilename));
      appModule._compile(content, stackFilename);
      AppClass = appModule.exports.main || appModule.exports.Main || appModule.exports.default || appModule.exports;
      if (typeof AppClass !== "function") {
        const entries = Object.entries(appModule.exports);
        const found = entries.find(([_, val]) => typeof val === "function");
        if (found) AppClass = found[1];
      }
      if (AppClass) {
      }
    } catch (err) {
      if (!loadFailure) loadFailure = "direct execution failed";
      if (!loadErrorDetail) loadErrorDetail = `Direct Execution Error: ${err.message}`;
      emitWorkerError(lib, pid, `Direct Execution Error: ${err.message}`);
    }
  }
  if (finalAppPath && hostRequire) {
    try {
      const module2 = hostRequire(finalAppPath);
      const entries = Object.entries(module2);
      if (module2.main) {
        AppClass = module2.main;
      } else if (module2.Main) {
        AppClass = module2.Main;
      } else if (module2.default) {
        AppClass = module2.default;
      } else {
        const found = entries.find(([_, val]) => typeof val === "function");
        if (found) AppClass = found[1];
      }
      if (AppClass) {
      } else {
        loadFailure = "no valid 'main' export found";
        loadErrorDetail = `Failed to identify AppClass for ${appName}. Module exports: ${Object.keys(module2).join(", ")}`;
        emitWorkerError(
          lib,
          pid,
          `Failed to identify AppClass for ${appName}. Module exports: ${Object.keys(module2).join(", ")}`
        );
      }
    } catch (err) {
      loadFailure = "failed to load module";
      loadErrorDetail = `Runtime Error: Failed to require ${finalAppPath || appName}: ${err.message}`;
      emitWorkerError(lib, pid, `Runtime Error: Failed to require ${finalAppPath || appName}: ${err.message}`);
    }
  }
  if (!AppClass) {
    if (import_worker_threads.parentPort) {
      const errorMsg = loadFailure ? `-bash: ${appName}: Failed to load \u2014 ${loadFailure}
` : `-bash: ${appName}: Application not found (Path: ${appPath || "VFS-Only"})
`;
      await lib.std.print(errorMsg);
      import_worker_threads.parentPort.postMessage({
        success: false,
        error: errorMsg.trim()
      });
      await notifyLoadError(lib, pid, appName, loadErrorDetail || errorMsg.trim());
    }
    realExit(1);
  }
  if (!sandboxGate) restrictHostAPI(data.hostModules);
  try {
    const app = new AppClass();
    const result = await app.execute(lib, args);
    if (result && typeof result === "string" && result.trim() !== "") {
      await lib.std.print(result + "\n");
    }
    await lib.shell.exit(0);
  } catch (error) {
    try {
      const parentPid = await lib.getParentPid();
      if (parentPid) {
        await lib.shell.send(parentPid, {
          type: "GUI_WINDOW_ERROR",
          wid: "",
          pid: lib.getPid(),
          file: appName || "",
          error: `Runtime Error: ${error.message}`,
          context: "runtime",
          timestamp: (/* @__PURE__ */ new Date()).toISOString().replace("T", " ").substring(0, 19)
        });
      }
    } catch (_) {
    }
    try {
      await lib.std.error(error.message || String(error), appName || "app");
    } catch (_) {
    }
    try {
      await lib.std.print(`
[Worker ${pid}] Runtime Error: ${error.message}
`);
    } catch (e) {
    }
    realExit(1);
  }
}
main();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiV29ya2VyRW50cnkudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImltcG9ydCB7IHdvcmtlckRhdGEsIHBhcmVudFBvcnQgfSBmcm9tIFwid29ya2VyX3RocmVhZHNcIjtcclxuaW1wb3J0IHsgV29ya2VySW5pdERhdGEsIFN5c2NhbGxSZXNwb25zZSB9IGZyb20gXCIuLi9jb21tb24vSVBDVHlwZXNcIjtcclxuaW1wb3J0IHsgY29sbGVjdFJlbGF0aXZlTW9kdWxlcywgcmVzb2x2ZVZmc1JlbGF0aXZlIH0gZnJvbSBcIi4vVmZzTW9kdWxlUmVzb2x2ZXJcIjtcclxuXHJcbi8qKlxyXG4gKiBCeXRlIFZGUyAobGF0aW4xKSBcdTIxOTIgdGVrcyB1bnR1ayBkaWtvbXBpbGFzaS5cclxuICpcclxuICogRElTQUxJTiBMT0tBTCwgc2VuZ2FqYSBUSURBSyBkaS1gaW1wb3J0YCBkYXJpIGBAY29tbW9uL1Zmc1RleHRgOiBiZXJrYXMgaW5pIGFkYWxhaFxyXG4gKiAqd29ya2VyIGVudHJ5KiB5YW5nIGRpamFsYW5rYW4gZGkgSE9TVCwgZGFuIHdvcmtlciBqYWx1ciAqKkpTLURpcmVjdCoqIChtaXMuXHJcbiAqIGAvYmluL3RzaC5qc2ApIHNlbmdhamEgZGlqYWxhbmthbiBUQU5QQSBwcmVsb2FkIHRyYW5zcGlsZXIgXHUyMDE0IGphZGkgYHJlcXVpcmUoKWAga2VcclxuICogYmVya2FzIGAudHNgIEdBR0FMOlxyXG4gKlxyXG4gKiAgICAgV29ya2VyIFsyXSBDcmFzaCBFcnJvcjogQ2Fubm90IGZpbmQgbW9kdWxlICcuLi9jb21tb24vVmZzVGV4dCdcclxuICogICAgIFx1MjE5MiB3b3JrZXIgbWF0aSBzZWJlbHVtIG1lbmdpcmltICdyZWFkeScgXHUyMTkyIGJvb3QgZGlhbSBkaSAvZXRjL3JjLmxvY2FsXHJcbiAqXHJcbiAqIChgLi4vY29tbW9uL0lQQ1R5cGVzYCBhbWFuIGthcmVuYSBzaWRlY2FyIGAuanNgLW55YSBhZGEgZGkgcmVwbzsgYFZmc1RleHQudHNgIGJhcnVcclxuICogdGlkYWsgcHVueWEuKSBJbXBsZW1lbnRhc2lueWEgc2F0dSBiYXJpcywgamFkaSBkdXBsaWthc2kgaW5pIGxlYmloIG11cmFoIGRhcmlwYWRhXHJcbiAqIG1lbWFrc2EgSlMtRGlyZWN0IG1lbXVhdCB0cmFuc3BpbGVyIGAudHNgICgrfjE1IE1CIFJTUyBwZXIgd29ya2VyKS5cclxuICovXHJcbmNvbnN0IHZmc0J5dGVzVG9VdGY4ID0gKHJhdzogc3RyaW5nIHwgbnVsbCB8IHVuZGVmaW5lZCk6IHN0cmluZyA9PlxyXG4gICAgcmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkID8gXCJcIiA6IEJ1ZmZlci5mcm9tKHJhdywgXCJsYXRpbjFcIikudG9TdHJpbmcoXCJ1dGY4XCIpO1xyXG5cclxuLyoqXHJcbiAqIFBhdGggUElEIGZpbGUgQXN0ZXJhY2VhIFdNLlxyXG4gKlxyXG4gKiBESVNBTElOIGRhcmkgYHNyYy9jb21tb24vQXN0ZXJhY2VhUGF0aHMudHNgIChgQVNURVJBQ0VBX1dNX1BJRF9GSUxFYCkga2FyZW5hXHJcbiAqIGFsYXNhbiB5YW5nIHNhbWEgZGVuZ2FuIGB2ZnNCeXRlc1RvVXRmOGAgZGkgYXRhczogYmVya2FzIGluaSBkaS1yZXF1aXJlKCkgZGlcclxuICogSE9TVCBvbGVoIHdvcmtlciBqYWx1ciBKUy1EaXJlY3QsIGphZGkgaGFueWEgYm9sZWggYmVyZ2FudHVuZyBwYWRhIGJlcmthcyB5YW5nXHJcbiAqIHB1bnlhIHNpZGVjYXIgYC5qc2AgZGkgcmVwby5cclxuICovXHJcbmNvbnN0IFdNX1BJRF9GSUxFID0gXCIvdmFyL3J1bi9hc3RlcmFjZWEvd20tcGlkXCI7XHJcblxyXG4vKipcclxuICogV09SS0VSIEVOVFJZIFBPSU5UXHJcblxyXG4gKiBcclxuICogSW5pIGFkYWxhaCBzY3JpcHQgXCJCb290bG9hZGVyXCIgeWFuZyBqYWxhbiBkaSBkYWxhbSBXb3JrZXIgVGhyZWFkLlxyXG4gKiBUdWdhc255YTogSW5pc2lhbGlzYXNpIFVzZXJMaWIgZGFuIGphbGFua2FuIGFwbGlrYXNpLlxyXG4gKi9cclxuXHJcbi8vIHRzY29uZmlnLXBhdGhzIGRhbiBlc2J1aWxkLXJlZ2lzdGVyIHN1ZGFoIGRpLWxvYWQgdmlhIGV4ZWNBcmd2IGRpIFNjaGVkdWxlci50c1xyXG5cclxuY29uc3QgcmVhbEV4aXQgPSBwcm9jZXNzLmV4aXQuYmluZChwcm9jZXNzKTtcclxuXHJcbi8vIC0tLSBQRVJGT1JNQU5DRSBISUpBQ0sgLS0tXHJcbi8vIFByZS1sb2FkIGNvcmUgbGlicmFyaWVzIGFuZCBoaWphY2sgcmVxdWlyZSB0byBhdm9pZCBtdWx0aXBsZSBGUyBoaXRzXHJcbi8vIGluIHRoZSBoaWdoLXBlcmZvcm1hbmNlIHBhdGguXHJcbmNvbnN0IGhvc3RSZXF1aXJlID0gdHlwZW9mIHJlcXVpcmUgIT09IFwidW5kZWZpbmVkXCIgPyByZXF1aXJlIDogbnVsbDtcclxuY29uc3QgcGF0aCA9IGhvc3RSZXF1aXJlID8gaG9zdFJlcXVpcmUoXCJwYXRoXCIpIDogbnVsbDtcclxuY29uc3QgTW9kdWxlID0gaG9zdFJlcXVpcmUgPyBob3N0UmVxdWlyZShcIm1vZHVsZVwiKSA6IG51bGw7XHJcblxyXG4vKipcclxuICogcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQoKTogTWVuZXJqZW1haGthbiBpbXBvcnQgcmVsYXRpZiBNSUxJSyBNT0RVTFxyXG4gKiBGUkFNRVdPUksga2UgbW9kdWxlLWlkIChgQHRzaXgveGAsIGBAY29tbW9uL2EvYmApLlxyXG4gKlxyXG4gKiBLZW5hcGEgcGVybHU6IFdvcmtlckVudHJ5IG1lLV9jb21waWxlKCkgbW9kdWwgZnJhbWV3b3JrIGRhcmkgbWVtb3J5IGRlbmdhblxyXG4gKiBuYW1hIGZpbGUgYnVhdGFuIChgQGNvbW1vbl9uZXRmcy9OZXRGU1NlcnZlci5qc2ApLCBqYWRpIGAuL05ldEZTUHJvdG9jb2xgXHJcbiAqIGhhbnlhIGJpc2EgZGktcmVzb2x2ZSBrYWxhdSBraXRhIHRhaHUgaWQgbW9kdWwgaW5kdWtueWEuIENhcmEgbGFtYSBtZW1ha2FpXHJcbiAqIGBwYXRoLmJhc2VuYW1lKHBhcmVudC5maWxlbmFtZSlgOlxyXG4gKlxyXG4gKiAgIC0gYEB0c2l4X0FwcGxpY2F0aW9uLmpzYCAgICAgIFx1MjE5MiBiYXNlbmFtZSBjb2NvaywgYC4veGAgXHUyMTkyIGBAdHNpeC94YCAgIFx1MjcwNVxyXG4gKiAgIC0gYE5ldEZTU2VydmVyLmpzYCAoYmVyc2FyYW5nKSBcdTIxOTIgYmFzZW5hbWUgVElEQUsgY29jb2ssIGAuL05ldEZTUHJvdG9jb2xgXHJcbiAqICAgICBkaWJpYXJrYW4gYXBhIGFkYW55YSBcdTIxOTIgYENhbm5vdCBmaW5kIG1vZHVsZSAnLi9OZXRGU1Byb3RvY29sJ2AgIFx1Mjc0Q1xyXG4gKlxyXG4gKiBEZW5nYW4gcmVzb2x1c2kgZGkgcnVhbmcgbW9kdWxlLWlkLCBrZWRhbGFtYW4gYmVyYXBhIHB1biB0ZXRhcCBiZW5hcjpcclxuICogICBgQGNvbW1vbi9uZXRmcy9OZXRGU1NlcnZlcmAgKyBgLi9OZXRGU1Byb3RvY29sYCBcdTIxOTIgYEBjb21tb24vbmV0ZnMvTmV0RlNQcm90b2NvbGBcclxuICogICBgQGNvbW1vbi9uZXRmcy9OZXRGU1NlcnZlcmAgKyBgLi4vTG9nZ2VyYCAgICAgICBcdTIxOTIgYEBjb21tb24vTG9nZ2VyYFxyXG4gKi9cclxuZnVuY3Rpb24gcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQocGFyZW50SWQ6IHN0cmluZywgcmVxdWVzdDogc3RyaW5nKTogc3RyaW5nIHtcclxuICAgIGNvbnN0IHBhcnRzID0gcGFyZW50SWQuc3BsaXQoXCIvXCIpO1xyXG4gICAgcGFydHMucG9wKCk7IC8vIGJ1YW5nIG5hbWEgbW9kdWwgaW5kdWtcclxuICAgIGZvciAoY29uc3Qgc2VnIG9mIHJlcXVlc3Quc3BsaXQoXCIvXCIpKSB7XHJcbiAgICAgICAgaWYgKHNlZyA9PT0gXCJcIiB8fCBzZWcgPT09IFwiLlwiKSBjb250aW51ZTtcclxuICAgICAgICBpZiAoc2VnID09PSBcIi4uXCIpIHtcclxuICAgICAgICAgICAgLy8gU2lzYWthbiBzZWdtZW4gc2NvcGUgKGBAdHNpeGAgLyBgQGNvbW1vbmApIFx1MjAxNCBqYW5nYW4gcGVybmFoIGhhYmlzLlxyXG4gICAgICAgICAgICBpZiAocGFydHMubGVuZ3RoID4gMSkgcGFydHMucG9wKCk7XHJcbiAgICAgICAgICAgIGNvbnRpbnVlO1xyXG4gICAgICAgIH1cclxuICAgICAgICBwYXJ0cy5wdXNoKHNlZyk7XHJcbiAgICB9XHJcbiAgICByZXR1cm4gcGFydHMuam9pbihcIi9cIik7XHJcbn1cclxuXHJcbi8qKlxyXG4gKiBNT0RVTCBSRUxBVElGIE1JTElLIFBST0dSQU0gVkZTIChtaXMuIGAvc2Jpbi90cGtnZGAgKyBgLi9UcGtnUHJvdG9jb2xgKS5cclxuICpcclxuICogYE1vZHVsZS5fbG9hZGAgc2lua3Jvbiwgc2VkYW5na2FuIGJhY2EgVkZTIGFzaW5rcm9uIFx1MjAxNCBqYWRpIGlzaW55YSBkaWt1bXB1bGthblxyXG4gKiBsZWJpaCBkdWx1IGRpIGBtYWluKClgIChsaWhhdCBgY29sbGVjdFJlbGF0aXZlTW9kdWxlc2ApLCBsYWx1IGhvb2sgZGkgYmF3YWhcclxuICogaGFueWEgTUVMSUhBVCBwZXRhIGluaTogaWQgbW9kdWxlIChgL3NiaW4vVHBrZ1Byb3RvY29sYCkgXHUyMTkyIGtvZGUgSlMuXHJcbiAqXHJcbiAqIER1bHUgaW1wb3J0IHNlc2FtYSBkaXJla3RvcmkgdGlkYWsgZGlkdWt1bmcgc2FtYSBzZWthbGkgKHNlbGFsdSBqYXR1aCBrZSBob3N0XHJcbiAqIGZpbGVzeXN0ZW0gXHUyMTkyIFwiQ2Fubm90IGZpbmQgbW9kdWxlICcuL1Rwa2dQcm90b2NvbCdcIikuXHJcbiAqL1xyXG5sZXQgcHJvZ3JhbU1vZHVsZXM6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7fTtcclxuXHJcbi8qKlxyXG4gKiBEaXBhc2FuZyBgcmVzdHJpY3RIb3N0QVBJKClgLiBgbnVsbGAgPSBiZWx1bSBkaWt1bmNpIChib290bG9hZGVyIG1lbXVhdFxyXG4gKiBwdXN0YWthbnlhIHNlbmRpcmkpLiBIYXNpbCBgbnVsbGAgPSB0ZXJ1c2thbiBrZSBsb2FkZXIgTm9kZS5cclxuICovXHJcbmxldCBzYW5kYm94R2F0ZTogKChyZXF1ZXN0OiBzdHJpbmcsIHBhcmVudDogYW55KSA9PiB7IGV4cG9ydHM6IGFueSB9IHwgbnVsbCkgfCBudWxsID0gbnVsbDtcclxuXHJcbmlmIChNb2R1bGUgJiYgcGF0aCkge1xyXG4gICAgY29uc3Qgb3JpZ2luYWxMb2FkID0gTW9kdWxlLl9sb2FkO1xyXG4gICAgY29uc3QgdmZzQ2FjaGUgPSAod29ya2VyRGF0YSBhcyBhbnkpLnZmc0NhY2hlIHx8IHt9O1xyXG4gICAgY29uc3QgbW9kdWxlQ2FjaGU6IFJlY29yZDxzdHJpbmcsIGFueT4gPSBPYmplY3QuY3JlYXRlKG51bGwpO1xyXG4gICAgLy8gUGV0YSBkdW1teUZpbGVuYW1lIFx1MjE5MiBtb2R1bGUtaWQgKGBAdHNpeC94YCwgYEBjb21tb24vYS9iYCkuIERpcGFrYWkgdW50dWtcclxuICAgIC8vIG1lbmVyamVtYWhrYW4gaW1wb3J0IFJFTEFUSUYgbWlsaWsgbW9kdWwgZnJhbWV3b3JrIChsaWhhdFxyXG4gICAgLy8gcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQpLlxyXG4gICAgY29uc3QgbW9kdWxlSWRCeUZpbGU6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7fTtcclxuXHJcbiAgICBNb2R1bGUuX2xvYWQgPSBmdW5jdGlvbiAocmVxdWVzdDogc3RyaW5nLCBwYXJlbnQ6IGFueSwgaXNNYWluOiBib29sZWFuKSB7XHJcbiAgICAgICAgbGV0IG5vcm1hbGl6ZWRSZXF1ZXN0ID0gcmVxdWVzdDtcclxuXHJcbiAgICAgICAgLy8gUmVzb2x2ZSByZWxhdGl2ZSBwYXRoc1xyXG4gICAgICAgIGlmIChyZXF1ZXN0LnN0YXJ0c1dpdGgoXCIuXCIpKSB7XHJcbiAgICAgICAgICAgIGlmIChyZXF1ZXN0LmluY2x1ZGVzKFwiL2NvbW1vbi9cIikpIHtcclxuICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gXCJAY29tbW9uL1wiICsgcmVxdWVzdC5zcGxpdChcIi9jb21tb24vXCIpWzFdO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKHJlcXVlc3QuaW5jbHVkZXMoXCIvbGliL1wiKSkge1xyXG4gICAgICAgICAgICAgICAgbm9ybWFsaXplZFJlcXVlc3QgPSBcIkB0c2l4L1wiICsgcmVxdWVzdC5zcGxpdChcIi9saWIvXCIpWzFdO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKHBhcmVudCAmJiBwYXJlbnQuZmlsZW5hbWUpIHtcclxuICAgICAgICAgICAgICAgIGNvbnN0IHBhcmVudElkID0gbW9kdWxlSWRCeUZpbGVbcGFyZW50LmZpbGVuYW1lXTtcclxuICAgICAgICAgICAgICAgIGlmIChwYXJlbnRJZCkge1xyXG4gICAgICAgICAgICAgICAgICAgIC8vIE1vZHVsIGZyYW1ld29yayB5YW5nIGtpdGEgbXVhdCBzZW5kaXJpOiByZXNvbHVzaSByZWxhdGlmXHJcbiAgICAgICAgICAgICAgICAgICAgLy8gZGlsYWt1a2FuIGRpIHJ1YW5nIG1vZHVsZS1pZCAoYmVuYXIgdW50dWsgc2VtdWEga2VkYWxhbWFuKS5cclxuICAgICAgICAgICAgICAgICAgICBub3JtYWxpemVkUmVxdWVzdCA9IHJlc29sdmVSZWxhdGl2ZU1vZHVsZUlkKHBhcmVudElkLCByZXF1ZXN0KTtcclxuICAgICAgICAgICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgICAgICAgICAgLy8gUHJvZ3JhbSBWRlMgKGJ1a2FuIG1vZHVsIGZyYW1ld29yayk6IGZpbGVueWEgYmVydXBhIHBhdGggVkZTXHJcbiAgICAgICAgICAgICAgICAgICAgLy8gKGAvc2Jpbi90cGtnZC5qc2ApLiBSZXNvbHVzaWthbiByZWxhdGlmIHRlcmhhZGFwIGRpcmVrdG9yaW55YSxcclxuICAgICAgICAgICAgICAgICAgICAvLyBsYWx1IGNhcmkgZGkgcGV0YSBtb2R1bCB5YW5nIHN1ZGFoIGRpYmFjYSBkYXJpIFZGUy5cclxuICAgICAgICAgICAgICAgICAgICAvL1xyXG4gICAgICAgICAgICAgICAgICAgIC8vIFVydXRhbiBwZW50aW5nOiBjYWJhbmcgYC9saWIvYCAmIGAvY29tbW9uL2AgZGkgYXRhcyBkaWRhaHVsdWthblxyXG4gICAgICAgICAgICAgICAgICAgIC8vIHN1cGF5YSBgLi4vbGliL3hgIHRldGFwIGRpbGF5YW5pIGNhY2hlIGZyYW1ld29yay5cclxuICAgICAgICAgICAgICAgICAgICBjb25zdCB2ZnNUYXJnZXQgPSBwYXJlbnQuZmlsZW5hbWUuc3RhcnRzV2l0aChcIi9cIilcclxuICAgICAgICAgICAgICAgICAgICAgICAgPyByZXNvbHZlVmZzUmVsYXRpdmUocGFyZW50LmZpbGVuYW1lLCByZXF1ZXN0KVxyXG4gICAgICAgICAgICAgICAgICAgICAgICA6IG51bGw7XHJcbiAgICAgICAgICAgICAgICAgICAgaWYgKHZmc1RhcmdldCAmJiBwcm9ncmFtTW9kdWxlc1t2ZnNUYXJnZXRdKSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gdmZzVGFyZ2V0O1xyXG4gICAgICAgICAgICAgICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGNvbnN0IGJhc2VuYW1lID0gcGF0aCEuYmFzZW5hbWUocGFyZW50LmZpbGVuYW1lKTtcclxuICAgICAgICAgICAgICAgICAgICAgICAgaWYgKGJhc2VuYW1lLnN0YXJ0c1dpdGgoXCJAdHNpeF9cIikgJiYgcmVxdWVzdC5zdGFydHNXaXRoKFwiLi9cIikpIHtcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gXCJAdHNpeC9cIiArIHJlcXVlc3Quc3Vic3RyaW5nKDIpO1xyXG4gICAgICAgICAgICAgICAgICAgICAgICB9IGVsc2UgaWYgKGJhc2VuYW1lLnN0YXJ0c1dpdGgoXCJAY29tbW9uX1wiKSAmJiByZXF1ZXN0LnN0YXJ0c1dpdGgoXCIuL1wiKSkge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgbm9ybWFsaXplZFJlcXVlc3QgPSBcIkBjb21tb24vXCIgKyByZXF1ZXN0LnN1YnN0cmluZygyKTtcclxuICAgICAgICAgICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gQ2FjaGVkIE1vZHVsZVxyXG4gICAgICAgIGlmIChtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF0pIHJldHVybiBtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF07XHJcblxyXG4gICAgICAgIC8vIFJlc29sdXNpIE1lbW9yeSBGcmFtZXdvcmsgKFZGUylcclxuICAgICAgICBsZXQgdmZzUGF0aCA9IG51bGw7XHJcbiAgICAgICAgaWYgKG5vcm1hbGl6ZWRSZXF1ZXN0LnN0YXJ0c1dpdGgoXCJAdHNpeC9cIikpIHtcclxuICAgICAgICAgICAgdmZzUGF0aCA9IFwiL2xpYi9cIiArIG5vcm1hbGl6ZWRSZXF1ZXN0LnN1YnN0cmluZyg2KSArIFwiLnRzXCI7XHJcbiAgICAgICAgfSBlbHNlIGlmIChub3JtYWxpemVkUmVxdWVzdC5zdGFydHNXaXRoKFwiQGNvbW1vbi9cIikpIHtcclxuICAgICAgICAgICAgdmZzUGF0aCA9IFwiL2xpYi9jb21tb24vXCIgKyBub3JtYWxpemVkUmVxdWVzdC5zdWJzdHJpbmcoOCkgKyBcIi50c1wiO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gTW9kdWwgcmVsYXRpZiBtaWxpayBwcm9ncmFtIChwZXRhIGRhcmkgYGNvbGxlY3RSZWxhdGl2ZU1vZHVsZXNgKS5cclxuICAgICAgICAvLyBJZC1ueWEgc3VkYWggdGFucGEgZWtzdGVuc2ksIGphZGkgZGljYXJpIGxhbmdzdW5nLlxyXG4gICAgICAgIGlmICghdmZzUGF0aCAmJiBwcm9ncmFtTW9kdWxlc1tub3JtYWxpemVkUmVxdWVzdF0pIHtcclxuICAgICAgICAgICAgY29uc3QgY29udGVudCA9IHByb2dyYW1Nb2R1bGVzW25vcm1hbGl6ZWRSZXF1ZXN0XTtcclxuICAgICAgICAgICAgY29uc3QgZHVtbXlGaWxlbmFtZSA9IHBhdGghLmpvaW4ocHJvY2Vzcy5jd2QoKSwgbm9ybWFsaXplZFJlcXVlc3QucmVwbGFjZSgvXFwvL2csIFwiX1wiKSArIFwiLmpzXCIpO1xyXG5cclxuICAgICAgICAgICAgY29uc3QgbmV3TW9kID0gbmV3IE1vZHVsZShkdW1teUZpbGVuYW1lLCBwYXJlbnQpO1xyXG4gICAgICAgICAgICBuZXdNb2QuZmlsZW5hbWUgPSBkdW1teUZpbGVuYW1lO1xyXG4gICAgICAgICAgICBuZXdNb2QucGF0aHMgPSBNb2R1bGUuX25vZGVNb2R1bGVQYXRocyhwcm9jZXNzLmN3ZCgpKTtcclxuXHJcbiAgICAgICAgICAgIC8vIERhZnRhcmthbiBTRUJFTFVNIF9jb21waWxlOiBtb2R1bCBpbmkgYmlzYSBtZS1yZXF1aXJlIGFuYWtueWEgc2FhdFxyXG4gICAgICAgICAgICAvLyBfY29tcGlsZSBiZXJqYWxhbi4gSWQtbnlhIHBhdGggVkZTIHN1cGF5YSBpbXBvcnQgcmVsYXRpZiBiZXJzYXJhbmdcclxuICAgICAgICAgICAgLy8gaWt1dCBiZW5hciAocmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQgbWVuYW5nYW5pIGJlbnR1ayBcIi9hL2JcIikuXHJcbiAgICAgICAgICAgIG1vZHVsZUlkQnlGaWxlW2R1bW15RmlsZW5hbWVdID0gbm9ybWFsaXplZFJlcXVlc3Q7XHJcbiAgICAgICAgICAgIChuZXdNb2QgYXMgYW55KS5fY29tcGlsZShjb250ZW50LCBkdW1teUZpbGVuYW1lKTtcclxuXHJcbiAgICAgICAgICAgIG1vZHVsZUNhY2hlW25vcm1hbGl6ZWRSZXF1ZXN0XSA9IG5ld01vZC5leHBvcnRzO1xyXG4gICAgICAgICAgICByZXR1cm4gbmV3TW9kLmV4cG9ydHM7XHJcbiAgICAgICAgfVxyXG5cclxuICAgICAgICBpZiAodmZzUGF0aCAmJiB2ZnNDYWNoZVt2ZnNQYXRoXSkge1xyXG4gICAgICAgICAgICBjb25zdCBjb250ZW50ID0gdmZzQ2FjaGVbdmZzUGF0aF07XHJcbiAgICAgICAgICAgIGNvbnN0IGR1bW15RmlsZW5hbWUgPSBwYXRoIS5qb2luKHByb2Nlc3MuY3dkKCksIG5vcm1hbGl6ZWRSZXF1ZXN0LnJlcGxhY2UoXCIvXCIsIFwiX1wiKSArIFwiLmpzXCIpO1xyXG5cclxuICAgICAgICAgICAgY29uc3QgbmV3TW9kID0gbmV3IE1vZHVsZShkdW1teUZpbGVuYW1lLCBwYXJlbnQpO1xyXG4gICAgICAgICAgICBuZXdNb2QuZmlsZW5hbWUgPSBkdW1teUZpbGVuYW1lO1xyXG4gICAgICAgICAgICBuZXdNb2QucGF0aHMgPSBNb2R1bGUuX25vZGVNb2R1bGVQYXRocyhwcm9jZXNzLmN3ZCgpKTtcclxuXHJcbiAgICAgICAgICAgIC8vIFBFTlRJTkc6IGRhZnRhcmthbiBTRUJFTFVNIF9jb21waWxlIFx1MjAxNCBpc2kgbW9kdWwgbWUtcmVxdWlyZSBhbmFrbnlhXHJcbiAgICAgICAgICAgIC8vIHNhYXQgX2NvbXBpbGUgYmVyamFsYW4sIGphZGkgcGV0YSBpbmkgaGFydXMgc3VkYWggdGVyaXNpLlxyXG4gICAgICAgICAgICBtb2R1bGVJZEJ5RmlsZVtkdW1teUZpbGVuYW1lXSA9IG5vcm1hbGl6ZWRSZXF1ZXN0O1xyXG5cclxuICAgICAgICAgICAgLy8gRnJhbWV3b3JrIG1vZHVsZXMgYXJlIG5vdyBwcmUtY29tcGlsZWQgaW4gS2VybmVsLlxyXG4gICAgICAgICAgICAvLyBEaXJlY3QgZXhlY3V0aW9uIGZvciBtYXhpbXVtIHBlcmZvcm1hbmNlLlxyXG4gICAgICAgICAgICAobmV3TW9kIGFzIGFueSkuX2NvbXBpbGUoY29udGVudCwgZHVtbXlGaWxlbmFtZSk7XHJcblxyXG4gICAgICAgICAgICBtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF0gPSBuZXdNb2QuZXhwb3J0cztcclxuICAgICAgICAgICAgcmV0dXJuIG5ld01vZC5leHBvcnRzO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgaWYgKHNhbmRib3hHYXRlKSB7XHJcbiAgICAgICAgICAgIGNvbnN0IGdhdGVkID0gc2FuZGJveEdhdGUocmVxdWVzdCwgcGFyZW50KTtcclxuICAgICAgICAgICAgaWYgKGdhdGVkKSByZXR1cm4gZ2F0ZWQuZXhwb3J0cztcclxuICAgICAgICB9XHJcbiAgICAgICAgcmV0dXJuIG9yaWdpbmFsTG9hZC5hcHBseSh0aGlzLCBhcmd1bWVudHMpO1xyXG4gICAgfTtcclxuXHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuaGlqYWNrUmVxdWlyZSA9IChpZDogc3RyaW5nKSA9PiB7XHJcbiAgICAgICAgaWYgKGhvc3RSZXF1aXJlKSByZXR1cm4gaG9zdFJlcXVpcmUoaWQpO1xyXG4gICAgICAgIHRocm93IG5ldyBFcnJvcihgUmVxdWlyZSBmYWlsZWQgZm9yICR7aWR9IChObyBob3N0IHJlcXVpcmUpYCk7XHJcbiAgICB9O1xyXG59XHJcblxyXG5jb25zdCBoaWphY2tSZXF1aXJlID0gKGlkOiBzdHJpbmcpID0+XHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuaGlqYWNrUmVxdWlyZSA/IChnbG9iYWwgYXMgYW55KS5oaWphY2tSZXF1aXJlKGlkKSA6IGhvc3RSZXF1aXJlID8gaG9zdFJlcXVpcmUoaWQpIDogbnVsbDtcclxuXHJcbmlmICh0eXBlb2YgcmVxdWlyZSAhPT0gXCJ1bmRlZmluZWRcIikge1xyXG4gICAgKGdsb2JhbCBhcyBhbnkpLnJlcXVpcmUgPSBoaWphY2tSZXF1aXJlO1xyXG59XHJcblxyXG4vKipcclxuICogTUVNT1JZIFNUQVQgUkVTUE9OREVSIFx1MjAxNCBqYWx1ciBmYWxsYmFjayBgcHMgLS1tZW1gIC8gYG1lbSAtLXBlci1wcm9jYFxyXG4gKlxyXG4gKiBLZXJuZWwgbGViaWggc3VrYSBtZW1iYWNhIGlzb2xhdGUgd29ya2VyIHNlbmRpcmkgbGV3YXRcclxuICogYHdvcmtlci5nZXRIZWFwU3RhdGlzdGljcygpYCwgVEFQSSBtZXRob2QgaXR1IGJhcnUgYWRhIGRpIE5vZGUgPj0gMjIuMTYuXHJcbiAqIERpIE5vZGUgbGFtYSBrZXJuZWwgbWVuZ2lyaW0gcGVzYW4gYHsgX190c2l4TWVtU3RhdFJlcXVlc3QgfWAgZGFuIG1lbnVuZ2d1XHJcbiAqIGJhbGFzYW47IHJlc3BvbmRlciBpbmkgeWFuZyBtZW5qYXdhYm55YS5cclxuICpcclxuICogS2VuYXBhIGRpIHNpbmkgKFdvcmtlckVudHJ5KSBkYW4gYnVrYW4gZGkgVXNlckxpYjogYm9vdGxvYWRlciBpbmkgU0VMQUxVXHJcbiAqIGphbGFuLCBiYWhrYW4gdW50dWsgYXBwIHlhbmcgZ2FnYWwgZGltdWF0IFx1MjAxNCBzZWRhbmdrYW4gVXNlckxpYiBiYXJ1IGhpZHVwXHJcbiAqIHNldGVsYWggYXBwIG1lbmctaW1wb3J0IGZyYW1ld29yay4gVGFucGEgaXR1LCBwcm9zZXMgYmVybWFzYWxhaCBqdXN0cnVcclxuICoga2VoaWxhbmdhbiBhbmdrYSBtZW1vcmlueWEuXHJcbiAqXHJcbiAqIGByc3NgIHNlbmdhamEgVElEQUsgZGlsYXBvcmthbjogZGkgZGFsYW0gd29ya2VyIG5pbGFpbnlhIHByb2Nlc3Mtd2lkZVxyXG4gKiAobWFpbiB0aHJlYWQgKyBzZW11YSB3b3JrZXIpLCBtZW55ZXNhdGthbiB1bnR1ayBhdHJpYnVzaSBwZXItcHJvc2VzLlxyXG4gKi9cclxuY29uc3QgdjhTdGF0cyA9IHR5cGVvZiByZXF1aXJlICE9PSBcInVuZGVmaW5lZFwiID8gcmVxdWlyZShcInY4XCIpIDogbnVsbDtcclxuXHJcbmlmIChwYXJlbnRQb3J0KSB7XHJcbiAgICBwYXJlbnRQb3J0Lm9uKFwibWVzc2FnZVwiLCAobXNnOiBhbnkpID0+IHtcclxuICAgICAgICBjb25zdCByZXF1ZXN0SWQgPSBtc2cgJiYgbXNnLl9fdHNpeE1lbVN0YXRSZXF1ZXN0O1xyXG4gICAgICAgIGlmICh0eXBlb2YgcmVxdWVzdElkICE9PSBcInN0cmluZ1wiKSByZXR1cm47XHJcblxyXG4gICAgICAgIC8vIEphbmdhbiBiaWFya2FuIGtlZ2FnYWxhbiBwZW1iYWNhYW4gbWVtYXRpa2FuIHByb3NlcyBcdTIwMTQgYmFsYXMgYXBhIGFkYW55YS5cclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICBjb25zdCBtID0gcHJvY2Vzcy5tZW1vcnlVc2FnZSgpO1xyXG4gICAgICAgICAgICBsZXQgaGVhcExpbWl0ID0gMDtcclxuICAgICAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgICAgIGhlYXBMaW1pdCA9IHY4U3RhdHMgPyB2OFN0YXRzLmdldEhlYXBTdGF0aXN0aWNzKCkuaGVhcF9zaXplX2xpbWl0IDogMDtcclxuICAgICAgICAgICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgICAgICAgICAgLyogdjggb3BzaW9uYWwgXHUyMDE0IDAgYmVyYXJ0aSB0aWRhayBkaWtldGFodWkgKi9cclxuICAgICAgICAgICAgfVxyXG5cclxuICAgICAgICAgICAgcGFyZW50UG9ydCEucG9zdE1lc3NhZ2Uoe1xyXG4gICAgICAgICAgICAgICAgX190c2l4TWVtU3RhdDogcmVxdWVzdElkLFxyXG4gICAgICAgICAgICAgICAgc3RhdHM6IHtcclxuICAgICAgICAgICAgICAgICAgICBoZWFwVXNlZDogbS5oZWFwVXNlZCxcclxuICAgICAgICAgICAgICAgICAgICBoZWFwVG90YWw6IG0uaGVhcFRvdGFsLFxyXG4gICAgICAgICAgICAgICAgICAgIGV4dGVybmFsOiBtLmV4dGVybmFsLFxyXG4gICAgICAgICAgICAgICAgICAgIGFycmF5QnVmZmVyczogbS5hcnJheUJ1ZmZlcnMsXHJcbiAgICAgICAgICAgICAgICAgICAgaGVhcExpbWl0LFxyXG4gICAgICAgICAgICAgICAgfSxcclxuICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgICAgICAvLyBCYWxhcyBudWxsIHN1cGF5YSBrZXJuZWwgdGlkYWsgbWVudW5nZ3Ugc2FtcGFpIHRpbWVvdXQuXHJcbiAgICAgICAgICAgIHBhcmVudFBvcnQhLnBvc3RNZXNzYWdlKHsgX190c2l4TWVtU3RhdDogcmVxdWVzdElkLCBzdGF0czogbnVsbCB9KTtcclxuICAgICAgICB9XHJcbiAgICB9KTtcclxufVxyXG5cclxucHJvY2Vzcy5vbihcInVuaGFuZGxlZFJlamVjdGlvblwiLCAocmVhc29uKSA9PiB7XHJcbiAgICBjb25zdCBtc2cgPSByZWFzb24gaW5zdGFuY2VvZiBFcnJvciA/IHJlYXNvbi5tZXNzYWdlIDogU3RyaW5nKHJlYXNvbik7XHJcbiAgICBjb25zb2xlLmVycm9yKFwiW1dvcmtlciBGYXRhbF0gVW5oYW5kbGVkIFJlamVjdGlvbjpcIiwgbXNnKTtcclxuICAgIHRyeVNlbmRFcnJvclRvUGFyZW50KG1zZyk7XHJcbiAgICByZWFsRXhpdCgxKTtcclxufSk7XHJcblxyXG5wcm9jZXNzLm9uKFwidW5jYXVnaHRFeGNlcHRpb25cIiwgKGVycikgPT4ge1xyXG4gICAgY29uc3QgbXNnID0gZXJyIGluc3RhbmNlb2YgRXJyb3IgPyBlcnIubWVzc2FnZSA6IFN0cmluZyhlcnIpO1xyXG4gICAgY29uc29sZS5lcnJvcihcIltXb3JrZXIgRmF0YWxdIFVuY2F1Z2h0IEV4Y2VwdGlvbjpcIiwgbXNnKTtcclxuICAgIHRyeVNlbmRFcnJvclRvUGFyZW50KG1zZyk7XHJcbiAgICByZWFsRXhpdCgxKTtcclxufSk7XHJcblxyXG4vLyBIZWxwZXI6IGNvYmEga2lyaW0gR1VJX1dJTkRPV19FUlJPUiBrZSBwYXJlbnQgKEFzdGVyYWNlYSkgc2ViZWx1bSBleGl0XHJcbmZ1bmN0aW9uIHRyeVNlbmRFcnJvclRvUGFyZW50KG1lc3NhZ2U6IHN0cmluZykge1xyXG4gICAgdHJ5IHtcclxuICAgICAgICBjb25zdCBsaWIgPSAoZ2xvYmFsIGFzIGFueSkuX3RzaXhMaWIgYXMgYW55O1xyXG4gICAgICAgIGlmIChsaWIgJiYgdHlwZW9mIGxpYi5nZXRQYXJlbnRQaWQgPT09IFwiZnVuY3Rpb25cIiAmJiB0eXBlb2YgbGliLnNoZWxsPy5zZW5kID09PSBcImZ1bmN0aW9uXCIpIHtcclxuICAgICAgICAgICAgbGliLmdldFBhcmVudFBpZCgpXHJcbiAgICAgICAgICAgICAgICAudGhlbigocGFyZW50UGlkOiBudW1iZXIpID0+IHtcclxuICAgICAgICAgICAgICAgICAgICBpZiAocGFyZW50UGlkKSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGxpYi5zaGVsbC5zZW5kKHBhcmVudFBpZCwge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgdHlwZTogXCJHVUlfV0lORE9XX0VSUk9SXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB3aWQ6IFwiXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBwaWQ6IGxpYi5nZXRQaWQoKSxcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGZpbGU6IFwiXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBlcnJvcjogYFJ1bnRpbWUgRXJyb3I6ICR7bWVzc2FnZX1gLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgY29udGV4dDogXCJydW50aW1lXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB0aW1lc3RhbXA6IG5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5yZXBsYWNlKFwiVFwiLCBcIiBcIikuc3Vic3RyaW5nKDAsIDE5KSxcclxuICAgICAgICAgICAgICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICAgICAgfSlcclxuICAgICAgICAgICAgICAgIC5jYXRjaCgoKSA9PiB7fSk7XHJcbiAgICAgICAgfVxyXG4gICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgIC8qIGlnbm9yZSAqL1xyXG4gICAgfVxyXG59XHJcblxyXG4vLyAtLS0gU0FOREJPWCAoU0VDLTA3LCBTRUMtMTIpIC0tLVxyXG4vL1xyXG4vLyBTZW11YSBrb2RlIGRpIGJlcmthcyBpbmkgU0VOR0FKQSB0aWRhayBkaXBpbmRhaCBrZSBtb2R1bCB0ZXJwaXNhaDogYmVya2FzXHJcbi8vIGJvb3Rsb2FkZXIgYmFydSB0aWRhayBha2FuIGRpc2FsaW4gb2xlaCBgYXBwbHktdXBkYXRlYCB2ZXJzaSBsYW1hIGRpIG5vZGVcclxuLy8geWFuZyBkaXBlcmJhcnVpIGxld2F0IFRQS0csIGRhbiBub2RlIGl0dSBnYWdhbCBib290LlxyXG5cclxuLyoqIE1vZHVsIHlhbmcgYm9sZWggZGlwYWthaSBzZW11YSBwcm9ncmFtOiB0YW5wYSBha3NlcyBrZSBob3N0LiAqL1xyXG5jb25zdCBTQUZFX01PRFVMRVMgPSBbXHJcbiAgICBcImFzc2VydFwiLFxyXG4gICAgXCJhc3NlcnQvc3RyaWN0XCIsXHJcbiAgICBcImJ1ZmZlclwiLFxyXG4gICAgXCJjcnlwdG9cIixcclxuICAgIFwiZXZlbnRzXCIsXHJcbiAgICBcInBhdGhcIixcclxuICAgIFwicGF0aC9wb3NpeFwiLFxyXG4gICAgXCJwYXRoL3dpbjMyXCIsXHJcbiAgICBcInB1bnljb2RlXCIsXHJcbiAgICBcInF1ZXJ5c3RyaW5nXCIsXHJcbiAgICBcInN0cmVhbVwiLFxyXG4gICAgXCJzdHJlYW0vY29uc3VtZXJzXCIsXHJcbiAgICBcInN0cmVhbS9wcm9taXNlc1wiLFxyXG4gICAgXCJzdHJpbmdfZGVjb2RlclwiLFxyXG4gICAgXCJ0aW1lcnNcIixcclxuICAgIFwidGltZXJzL3Byb21pc2VzXCIsXHJcbiAgICBcInVybFwiLFxyXG4gICAgXCJ1dGlsXCIsXHJcbiAgICBcInV0aWwvdHlwZXNcIixcclxuICAgIFwiemxpYlwiLFxyXG5dO1xyXG5cclxuLyoqIFBha2V0IG5wbSBtdXJuaSB5YW5nIGRpcGFrYWkgcHJvZ3JhbSBiaWFzYSAoYmNyeXB0anM6IGxvZ2luL3Bhc3N3ZC9zdWRvKS4gKi9cclxuY29uc3QgU0FGRV9QQUNLQUdFUyA9IFtcImJjcnlwdGpzXCIsIFwidXVpZFwiXTtcclxuXHJcbi8qKiBBbmdnb3RhIGBwcm9jZXNzYCB5YW5nIG1lbWJlcmkgamFsYW4ga2UgaG9zdDsgZGloYXB1cyB1bnR1ayBwcm9ncmFtIGJpYXNhLiAqL1xyXG5jb25zdCBQUk9DRVNTX0VTQ0FQRVMgPSBbXHJcbiAgICBcIl9kZWJ1Z0VuZFwiLFxyXG4gICAgXCJfZGVidWdQcm9jZXNzXCIsXHJcbiAgICBcIl9nZXRBY3RpdmVIYW5kbGVzXCIsXHJcbiAgICBcIl9nZXRBY3RpdmVSZXF1ZXN0c1wiLFxyXG4gICAgXCJfa2lsbFwiLFxyXG4gICAgXCJfbGlua2VkQmluZGluZ1wiLFxyXG4gICAgXCJhYm9ydFwiLFxyXG4gICAgXCJiaW5kaW5nXCIsXHJcbiAgICBcImNoZGlyXCIsXHJcbiAgICBcImRsb3BlblwiLFxyXG4gICAgXCJleGVjdmVcIixcclxuICAgIFwiZ2V0QnVpbHRpbk1vZHVsZVwiLFxyXG4gICAgXCJsb2FkRW52RmlsZVwiLFxyXG4gICAgXCJtYWluTW9kdWxlXCIsXHJcbiAgICBcInJlcG9ydFwiLFxyXG5dO1xyXG5cclxuLyoqIEFuZ2dvdGEgc3RhdGlzIGBNb2R1bGVgIHlhbmcgbWVtdWF0IGZpbGUgaG9zdCBhdGF1IG1lbWFzYW5nIGxvYWRlci4gKi9cclxuY29uc3QgTU9EVUxFX0VTQ0FQRVMgPSBbXCJlbmFibGVDb21waWxlQ2FjaGVcIiwgXCJmaW5kUGFja2FnZUpTT05cIiwgXCJyZWdpc3RlclwiLCBcInJlZ2lzdGVySG9va3NcIiwgXCJydW5NYWluXCJdO1xyXG5cclxuY29uc3QgdmlvbGF0aW9uID0gKG1vZDogdW5rbm93bikgPT5cclxuICAgIG5ldyBFcnJvcihgU2VjdXJpdHkgVmlvbGF0aW9uOiBNb2R1bGUgJyR7U3RyaW5nKG1vZCl9JyBpcyBub3QgYWxsb3dlZCBpbiB0aGUgVFNJWCBzYW5kYm94LmApO1xyXG5cclxuLyoqIEhhcHVzIHByb3BlcnRpIGRhbiBrdW5jaSBzdXBheWEgcHJvZ3JhbSB0aWRhayBiaXNhIG1lbWFzYW5nbnlhIGxhZ2kuICovXHJcbmNvbnN0IHNlYWxBd2F5ID0gKHRhcmdldDogYW55LCBuYW1lOiBzdHJpbmcpID0+IHtcclxuICAgIHRyeSB7XHJcbiAgICAgICAgT2JqZWN0LmRlZmluZVByb3BlcnR5KHRhcmdldCwgbmFtZSwgeyB2YWx1ZTogdW5kZWZpbmVkLCB3cml0YWJsZTogZmFsc2UsIGNvbmZpZ3VyYWJsZTogZmFsc2UgfSk7XHJcbiAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgLyogdGlkYWsgYWRhIC8gdGlkYWsgYmlzYSBkaXViYWggZGkgdmVyc2kgTm9kZSBpbmkgKi9cclxuICAgIH1cclxufTtcclxuXHJcbi8qKlxyXG4gKiByZXN0cmljdEhvc3RBUEkoKTogS3VuY2kgcGludHUga2UgaG9zdCBTRUJFTFVNIGJhcmlzIHBlcnRhbWEgcHJvZ3JhbSBqYWxhbi5cclxuICpcclxuICogUHJvZ3JhbSBiaWFzYSBoYW55YSBtZW5kYXBhdCBmcmFtZXdvcmssIG1vZHVsIHJlbGF0aWZueWEgc2VuZGlyaSwgZGFuIG1vZHVsIGRpXHJcbiAqIHRhYmVsIHlhbmcgZGltdWF0IGRpIHNpbmkuIFNldGVsYWggZGlrdW5jaSwgbG9hZGVyIGFzbGkgTm9kZSB0aWRhayBwZXJuYWhcclxuICogZGlwYW5nZ2lsIGxhZ2kgdW50dWsgcHJvZ3JhbSBpdHUsIGphZGkgbWVuZ3ViYWggYE1vZHVsZS5fcmVzb2x2ZUZpbGVuYW1lYCxcclxuICogcGFyZW50IHBhbHN1LCBhdGF1IHByb3RvdHlwZSBiYXdhYW4gdGlkYWsgbWVtYnVrYSBhcGEgcHVuLlxyXG4gKlxyXG4gKiBQcm9ncmFtIHRlcGVyY2F5YSAoa2VybmVsIHlhbmcgbWVtdXR1c2thbiwgYHNyYy9jb21tb24vVHJ1c3RlZFByb2dyYW1zLnRzYClcclxuICogbWVuZGFwYXQgdGFtYmFoYW4gbW9kdWwgZGkgZGFmdGFybnlhLlxyXG4gKlxyXG4gKiBJbmkgdGV0YXAgcGFnYXIgZGkgZGFsYW0gc2F0dSBpc29sYXRlIFY4LCBidWthbiBiYXRhcyBwcm9zZXMuXHJcbiAqL1xyXG5jb25zdCByZXN0cmljdEhvc3RBUEkgPSAoaG9zdE1vZHVsZXM6IHN0cmluZ1tdID0gW10pID0+IHtcclxuICAgIGlmICghTW9kdWxlKSByZXR1cm47XHJcbiAgICBjb25zdCBhbGxvd2VkID0gQXJyYXkuaXNBcnJheShob3N0TW9kdWxlcykgPyBob3N0TW9kdWxlcy5maWx0ZXIoKG0pID0+IHR5cGVvZiBtID09PSBcInN0cmluZ1wiKSA6IFtdO1xyXG4gICAgY29uc3QgaXNQcml2aWxlZ2VkID0gYWxsb3dlZC5sZW5ndGggPiAwO1xyXG5cclxuICAgIC8vIFRhYmVsIHRhbnBhIHByb3RvdHlwZTogaGFueWEgeWFuZyBkaW1hc3Vra2FuIGRpIHNpbmkgeWFuZyBiaXNhIGtlbHVhci5cclxuICAgIGNvbnN0IHRhYmxlOiBSZWNvcmQ8c3RyaW5nLCBhbnk+ID0gT2JqZWN0LmNyZWF0ZShudWxsKTtcclxuICAgIGNvbnN0IHByZWxvYWQgPSAobmFtZTogc3RyaW5nLCBpc0J1aWx0aW46IGJvb2xlYW4pID0+IHtcclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICB0YWJsZVtuYW1lXSA9IGhvc3RSZXF1aXJlIShuYW1lKTtcclxuICAgICAgICAgICAgaWYgKGlzQnVpbHRpbikgdGFibGVbXCJub2RlOlwiICsgbmFtZV0gPSB0YWJsZVtuYW1lXTtcclxuICAgICAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgICAgIC8qIG1vZHVsIHRpZGFrIHRlcnBhc2FuZyBkaSBob3N0ICovXHJcbiAgICAgICAgfVxyXG4gICAgfTtcclxuXHJcbiAgICBjb25zdCBzYWZlQ3J5cHRvID0gaG9zdFJlcXVpcmUhKFwiY3J5cHRvXCIpO1xyXG4gICAgc2VhbEF3YXkoc2FmZUNyeXB0bywgXCJzZXRFbmdpbmVcIik7IC8vIG1lbXVhdCBwdXN0YWthIG5hdGl2ZVxyXG4gICAgZm9yIChjb25zdCBuYW1lIG9mIFNBRkVfTU9EVUxFUykgcHJlbG9hZChuYW1lLCB0cnVlKTtcclxuICAgIGZvciAoY29uc3QgbmFtZSBvZiBTQUZFX1BBQ0tBR0VTKSBwcmVsb2FkKG5hbWUsIGZhbHNlKTtcclxuICAgIGZvciAoY29uc3QgbmFtZSBvZiBhbGxvd2VkKSBwcmVsb2FkKG5hbWUucmVwbGFjZSgvXm5vZGU6LywgXCJcIiksIE1vZHVsZS5pc0J1aWx0aW4/LihuYW1lKSA9PT0gdHJ1ZSk7XHJcblxyXG4gICAgLy8gaW1wb3J0KCkgdGlkYWsgbGV3YXQgTW9kdWxlLl9sb2FkLCBqYWRpIGRpamFnYSBsZXdhdCBob29rIHJlc29sdmUuXHJcbiAgICBpZiAoIWlzUHJpdmlsZWdlZCkge1xyXG4gICAgICAgIGlmICh0eXBlb2YgTW9kdWxlLnJlZ2lzdGVySG9va3MgPT09IFwiZnVuY3Rpb25cIikge1xyXG4gICAgICAgICAgICBNb2R1bGUucmVnaXN0ZXJIb29rcyh7XHJcbiAgICAgICAgICAgICAgICByZXNvbHZlKHNwZWNpZmllcjogc3RyaW5nLCBjb250ZXh0OiBhbnksIG5leHRSZXNvbHZlOiBhbnkpIHtcclxuICAgICAgICAgICAgICAgICAgICBjb25zdCBjb25kaXRpb25zID0gY29udGV4dC5jb25kaXRpb25zO1xyXG4gICAgICAgICAgICAgICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY29uZGl0aW9ucy5sZW5ndGg7IGkrKykge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICBpZiAoY29uZGl0aW9uc1tpXSA9PT0gXCJpbXBvcnRcIiAmJiB0YWJsZVtzcGVjaWZpZXJdID09PSB1bmRlZmluZWQpIHRocm93IHZpb2xhdGlvbihzcGVjaWZpZXIpO1xyXG4gICAgICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgICAgICAgICByZXR1cm4gbmV4dFJlc29sdmUoc3BlY2lmaWVyLCBjb250ZXh0KTtcclxuICAgICAgICAgICAgICAgIH0sXHJcbiAgICAgICAgICAgIH0pO1xyXG4gICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgIC8vIEZhaWwgY2xvc2VkOiB0YW5wYSBob29rIGluaSBpbXBvcnQoKSBiaXNhIG1lbXVhdCBtb2R1bCBob3N0LlxyXG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXHJcbiAgICAgICAgICAgICAgICBcIlNlY3VyaXR5IFZpb2xhdGlvbjogc2FuZGJveCBuZWVkcyBOb2RlLmpzID49IDIyLjE1IChNb2R1bGUucmVnaXN0ZXJIb29rcykgdG8gYmxvY2sgaW1wb3J0KCkgb2YgaG9zdCBtb2R1bGVzLlwiLFxyXG4gICAgICAgICAgICApO1xyXG4gICAgICAgIH1cclxuICAgIH1cclxuXHJcbiAgICBzYW5kYm94R2F0ZSA9IChyZXF1ZXN0OiBzdHJpbmcsIHBhcmVudDogYW55KSA9PiB7XHJcbiAgICAgICAgY29uc3QgZm91bmQgPSB0YWJsZVtyZXF1ZXN0XTtcclxuICAgICAgICBpZiAoZm91bmQgIT09IHVuZGVmaW5lZCkgcmV0dXJuIHsgZXhwb3J0czogZm91bmQgfTtcclxuICAgICAgICAvLyBQcm9ncmFtIHRlcGVyY2F5YTogZGVwZW5kZW5zaSBpbnRlcm5hbCBtb2R1bCB5YW5nIGRpaXppbmthbi5cclxuICAgICAgICBjb25zdCBmcm9tRGVwZW5kZW5jeSA9XHJcbiAgICAgICAgICAgIGlzUHJpdmlsZWdlZCAmJiAvW1xcXFwvXW5vZGVfbW9kdWxlc1tcXFxcL10vLnRlc3QoU3RyaW5nKHBhcmVudD8uZmlsZW5hbWUgPz8gXCJcIikpO1xyXG4gICAgICAgIGlmIChmcm9tRGVwZW5kZW5jeSkgcmV0dXJuIG51bGw7XHJcbiAgICAgICAgdGhyb3cgdmlvbGF0aW9uKHJlcXVlc3QpO1xyXG4gICAgfTtcclxuXHJcbiAgICAvLyBSZWZlcmVuc2kgaG9vayBkaXNpbXBhbiBzZWthcmFuZzogcHJvZ3JhbSBiaXNhIG1lbmltcGEgTW9kdWxlLl9sb2FkLlxyXG4gICAgY29uc3QgZ3VhcmRlZExvYWQgPSAoTW9kdWxlIGFzIGFueSkuX2xvYWQ7XHJcbiAgICAoZ2xvYmFsIGFzIGFueSkucmVxdWlyZSA9IChpZDogc3RyaW5nKSA9PiBndWFyZGVkTG9hZChpZCwgbnVsbCwgZmFsc2UpO1xyXG4gICAgKGdsb2JhbCBhcyBhbnkpLmhpamFja1JlcXVpcmUgPSAoZ2xvYmFsIGFzIGFueSkucmVxdWlyZTtcclxuXHJcbiAgICBjb25zdCBwID0gKGdsb2JhbCBhcyBhbnkpLnByb2Nlc3M7XHJcbiAgICBwLmV4aXQgPSBmb3JiaWRkZW47XHJcbiAgICBwLmtpbGwgPSBmb3JiaWRkZW47XHJcblxyXG4gICAgaWYgKCFpc1ByaXZpbGVnZWQpIHtcclxuICAgICAgICBmb3IgKGNvbnN0IG5hbWUgb2YgUFJPQ0VTU19FU0NBUEVTKSBzZWFsQXdheShwLCBuYW1lKTtcclxuICAgICAgICBmb3IgKGNvbnN0IG5hbWUgb2YgTU9EVUxFX0VTQ0FQRVMpIHNlYWxBd2F5KE1vZHVsZSwgbmFtZSk7XHJcbiAgICAgICAgLy8gQ2FjaGUgbWVtdWF0IGV4cG9ydHMgbW9kdWwgaG9zdDsgX2V4dGVuc2lvbnMgbWVtYmFjYSBmaWxlIGhvc3QuXHJcbiAgICAgICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXMoTW9kdWxlLl9jYWNoZSkpIGRlbGV0ZSBNb2R1bGUuX2NhY2hlW2tleV07XHJcbiAgICAgICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXMoTW9kdWxlLl9leHRlbnNpb25zKSkgZGVsZXRlIE1vZHVsZS5fZXh0ZW5zaW9uc1trZXldO1xyXG4gICAgfVxyXG59O1xyXG5cclxuY29uc3QgZm9yYmlkZGVuID0gKCk6IG5ldmVyID0+IHtcclxuICAgIHRocm93IG5ldyBFcnJvcihcIlNlY3VyaXR5IFZpb2xhdGlvbjogRGlyZWN0IEhvc3QgQVBJIGFjY2VzcyBpcyBmb3JiaWRkZW4gaW4gVFNJWCBTYW5kYm94LlwiKTtcclxufTtcclxuXHJcbi8qKlxyXG4gKiBlbWl0V29ya2VyRXJyb3IoKTogQ2V0YWsgcGVzYW4gZXJyb3IgbG9hZC1wYXRoIGFwbGlrYXNpIGtlIFRUWSAoU1RET1VUKSxcclxuICogc2VoaW5nZ2EgdGVybGloYXQganVnYSBkaSBwaXhlbHRlcm0gLyBrb25zb2wgVFRZIChidWthbiBjdW1hIGhvc3Qgc3RkZXJyKS5cclxuICogRmlyZS1hbmQtZm9yZ2V0ICh0aWRhayBkaS1hd2FpdCkgc3VwYXlhIHRpZGFrIG1lbmd1YmFoIGFsdXIgbWFpbigpOyBmYWxsYmFja1xyXG4gKiBrZSBjb25zb2xlLmVycm9yIChob3N0IHN0ZGVycikgYmlsYSBwcmludCBrZSBUVFkgZ2FnYWwuXHJcbiAqL1xyXG5mdW5jdGlvbiBlbWl0V29ya2VyRXJyb3IobGliOiBhbnksIHBpZDogbnVtYmVyLCBtZXNzYWdlOiBzdHJpbmcpIHtcclxuICAgIHRyeSB7XHJcbiAgICAgICAgaWYgKGxpYiAmJiBsaWIuc3RkICYmIHR5cGVvZiBsaWIuc3RkLnByaW50ID09PSBcImZ1bmN0aW9uXCIpIHtcclxuICAgICAgICAgICAgdm9pZCBsaWIuc3RkLnByaW50KGBcXHgxYlszMW1bV29ya2VyICR7cGlkfV1cXHgxYlswbSAke21lc3NhZ2V9XFxuYCkuY2F0Y2goKCkgPT4ge1xyXG4gICAgICAgICAgICAgICAgY29uc29sZS5lcnJvcihgW1dvcmtlciAke3BpZH1dICR7bWVzc2FnZX1gKTtcclxuICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgIHJldHVybjtcclxuICAgICAgICB9XHJcbiAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgLy8gZmFsbGJhY2sga2UgY29uc29sZS5lcnJvciBkaSBiYXdhaFxyXG4gICAgfVxyXG4gICAgY29uc29sZS5lcnJvcihgW1dvcmtlciAke3BpZH1dICR7bWVzc2FnZX1gKTtcclxufVxyXG5cclxuLyoqXHJcbiAqIG5vdGlmeUxvYWRFcnJvcigpOiBLaXJpbSBHVUlfV0lORE9XX0VSUk9SIGtlIHBhcmVudCAmIFdpbmRvdyBNYW5hZ2VyIChBc3RlcmFjZWEpXHJcbiAqIHN1cGF5YSBlcnJvciBnYWdhbC1sb2FkIGFwbGlrYXNpIGp1Z2EgdGFtcGlsIHNlYmFnYWkgcG9wdXAgZGkgZGVza3RvcCBcdTIwMTQgdGVybWFzdWtcclxuICogc2FhdCBhcHAgZGlqYWxhbmthbiBkYXJpIGZpbGUtY3J1aXNlci90ZXJtaW5hbCAoZm9yZWlnbiBhcHApLiBQb2xhbnlhIHNhbWEgZGVuZ2FuXHJcbiAqIG5vdGlmeVBhcmVudFdpbmRvd0V2ZW50KCkgZGkgRW1lcmFsZDoga2lyaW0ga2UgcGFyZW50IGR1bHUsIGxhbHUga2UgV00gdmlhXHJcbiAqIFBJRCBmaWxlIChgL3Zhci9ydW4vYXN0ZXJhY2VhL3dtLXBpZGApLiBGaXJlLWFuZC1mb3JnZXQ7IGtlZ2FnYWxhbiBwZW5naXJpbWFuXHJcbiAqIHRpZGFrIGZhdGFsLlxyXG4gKi9cclxuYXN5bmMgZnVuY3Rpb24gbm90aWZ5TG9hZEVycm9yKGxpYjogYW55LCBwaWQ6IG51bWJlciwgYXBwTmFtZTogc3RyaW5nLCBtZXNzYWdlOiBzdHJpbmcpIHtcclxuICAgIHRyeSB7XHJcbiAgICAgICAgY29uc3QgdGltZXN0YW1wID0gbmV3IERhdGUoKS50b0lTT1N0cmluZygpLnJlcGxhY2UoXCJUXCIsIFwiIFwiKS5zdWJzdHJpbmcoMCwgMTkpO1xyXG4gICAgICAgIGNvbnN0IHBheWxvYWQgPSB7XHJcbiAgICAgICAgICAgIHR5cGU6IFwiR1VJX1dJTkRPV19FUlJPUlwiLFxyXG4gICAgICAgICAgICB3aWQ6IFwiXCIsXHJcbiAgICAgICAgICAgIHBpZCxcclxuICAgICAgICAgICAgZmlsZTogYXBwTmFtZSxcclxuICAgICAgICAgICAgZXJyb3I6IG1lc3NhZ2UsXHJcbiAgICAgICAgICAgIGNvbnRleHQ6IFwibG9hZFwiLFxyXG4gICAgICAgICAgICB0aW1lc3RhbXAsXHJcbiAgICAgICAgfTtcclxuXHJcbiAgICAgICAgLy8gMS4gS2lyaW0ga2UgcGFyZW50IHByb2Nlc3MgKGJpc2EgV00gYmlsYSBhcHAgZGktbGF1bmNoIGRhcmkgbGF1bmNoZXIpXHJcbiAgICAgICAgY29uc3QgcGFyZW50UGlkID0gYXdhaXQgbGliLmdldFBhcmVudFBpZCgpO1xyXG4gICAgICAgIGlmIChwYXJlbnRQaWQpIHtcclxuICAgICAgICAgICAgYXdhaXQgbGliLnNoZWxsLnNlbmQocGFyZW50UGlkLCBwYXlsb2FkKTtcclxuICAgICAgICB9XHJcblxyXG4gICAgICAgIC8vIDIuIEtpcmltIGp1Z2Ega2UgQXN0ZXJhY2VhIFdNIFx1MjAxNCB1bnR1ayBhcHAgeWFuZyBkaS1ydW4gdmlhXHJcbiAgICAgICAgLy8gICAgZmlsZS1jcnVpc2VyL3Rlcm1pbmFsIChmb3JlaWduIGFwcCkuIEJhY2EgUElEIFdNIGRhcmkgd20tcGlkIGZpbGUuXHJcbiAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgY29uc3Qgd21QaWRSYXcgPSBhd2FpdCBsaWIuZnMucmVhZEZpbGUoV01fUElEX0ZJTEUpO1xyXG4gICAgICAgICAgICBpZiAod21QaWRSYXcpIHtcclxuICAgICAgICAgICAgICAgIGNvbnN0IHdtUGlkID0gcGFyc2VJbnQoU3RyaW5nKHdtUGlkUmF3KS50cmltKCkpO1xyXG4gICAgICAgICAgICAgICAgY29uc3QgbXlQaWQgPSBsaWIuZ2V0UGlkKCk7XHJcbiAgICAgICAgICAgICAgICBpZiAod21QaWQgJiYgd21QaWQgIT09IG15UGlkICYmIHdtUGlkICE9PSBwYXJlbnRQaWQpIHtcclxuICAgICAgICAgICAgICAgICAgICBhd2FpdCBsaWIuc2hlbGwuc2VuZCh3bVBpZCwgcGF5bG9hZCk7XHJcbiAgICAgICAgICAgICAgICB9XHJcbiAgICAgICAgICAgIH1cclxuICAgICAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgICAgIC8vIEFzdGVyYWNlYSB0aWRhayBiZXJqYWxhbiBcdTIwMTQgbm8tb3BcclxuICAgICAgICB9XHJcbiAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgLy8gTm90aWZpa2FzaSBnYWdhbCBcdTIwMTQgbm9uLWZhdGFsXHJcbiAgICB9XHJcbn1cclxuXHJcbmFzeW5jIGZ1bmN0aW9uIG1haW4oKSB7XHJcbiAgICBjb25zdCBkYXRhID0gd29ya2VyRGF0YSBhcyBXb3JrZXJJbml0RGF0YTtcclxuICAgIGNvbnN0IHsgcGlkLCBhcHBOYW1lLCBhcmdzLCBhcHBQYXRoIH0gPSBkYXRhO1xyXG5cclxuICAgIC8vIExvYWQgVXNlckxpYiBkaW5hbWlzIGRhcmkgVkZTIENhY2hlIChNZW1vcnkgRXhlY3V0aW9uKVxyXG4gICAgY29uc3QgVXNlckxpYk1vZCA9IGhpamFja1JlcXVpcmUoXCJAdHNpeC9Vc2VyTGliXCIpO1xyXG4gICAgY29uc3QgVXNlckxpYkNsYXNzID0gVXNlckxpYk1vZC5Vc2VyTGliO1xyXG5cclxuICAgIGlmICghVXNlckxpYkNsYXNzKSB7XHJcbiAgICAgICAgY29uc29sZS5lcnJvcihgW1dvcmtlciAke3BpZH1dIENSSVRJQ0FMIEVSUk9SOiBGYWlsZWQgdG8gbG9hZCBVc2VyTGliIGZyb20gVkZTIE1lbW9yeSBDYWNoZSFgKTtcclxuICAgICAgICByZWFsRXhpdCgxKTtcclxuICAgIH1cclxuXHJcbiAgICBjb25zdCBsaWIgPSBuZXcgVXNlckxpYkNsYXNzKHBpZCk7XHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuX3RzaXhMaWIgPSBsaWI7IC8vIFJlZ2lzdGVyIGZvciBleHBsaWNpdCBpbXBvcnRzICh2Mi4xKVxyXG5cclxuICAgIC8vIEpTLURpcmVjdCBwYXRoIHNob3VsZCBOT1QgaGF2ZSAtciBpbiBleGVjQXJndlxyXG4gICAgY29uc3QgaXNKc0RpcmVjdCA9ICFwcm9jZXNzLmV4ZWNBcmd2LnNvbWUoKGFyZykgPT4gYXJnLmluY2x1ZGVzKFwiLXJcIikpO1xyXG5cclxuICAgIC8vIDIuIENhcmkgYXBsaWthc2lueWFcclxuICAgIGNvbnN0IHRhcmdldEtleSA9IGFwcE5hbWUudHJpbSgpO1xyXG4gICAgbGV0IEFwcENsYXNzOiBhbnkgPSBudWxsO1xyXG4gICAgbGV0IGZpbmFsQXBwUGF0aCA9IGFwcFBhdGg7XHJcbiAgICAvLyBSZWFzb24gdGhlIGxvYWQgZmFpbGVkICh0cmFuc3BpbGUvZXhlY3V0aW9uKSBcdTIwMTQgdXNlZCBmb3IgYSBtb3JlIGhvbmVzdFxyXG4gICAgLy8gZmluYWwgbWVzc2FnZSBpbnN0ZWFkIG9mIHRoZSBtaXNsZWFkaW5nIFwiQXBwbGljYXRpb24gbm90IGZvdW5kXCIuXHJcbiAgICBsZXQgbG9hZEZhaWx1cmU6IHN0cmluZyB8IG51bGwgPSBudWxsO1xyXG4gICAgLy8gRGV0YWlsIGVycm9yIGFzbGlueWEgKHBlc2FuIGVzYnVpbGQvcnVudGltZSkgXHUyMDE0IGRpcGFrYWkgdW50dWsgcG9wdXAgZGVza3RvcFxyXG4gICAgLy8gYmlhciBzcGVzaWZpaywgYnVrYW4gc2VrYWRhciBrYXRlZ29yaSBcInRyYW5zcGlsZSBmYWlsZWRcIi5cclxuICAgIGxldCBsb2FkRXJyb3JEZXRhaWw6IHN0cmluZyB8IG51bGwgPSBudWxsO1xyXG5cclxuICAgIC8vIC0tLSBTVFJBVEVHSSBCQVJVOiBEaXJlY3QgTWVtb3J5IEV4ZWN1dGlvbiAoVGFucGEgLnZmc19jYWNoZSkgLS0tXHJcbiAgICBpZiAoIWZpbmFsQXBwUGF0aCAmJiAoZGF0YSBhcyBhbnkpLmFwcENvbnRlbnQgJiYgTW9kdWxlKSB7XHJcbiAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgbGV0IGNvbnRlbnQgPSAoZGF0YSBhcyBhbnkpLmFwcENvbnRlbnQ7XHJcbiAgICAgICAgICAgIGNvbnN0IGlzVHlwZVNjcmlwdCA9ICEoYXBwUGF0aCB8fCBhcHBOYW1lIHx8IFwiXCIpLnRvTG93ZXJDYXNlKCkuZW5kc1dpdGgoXCIuanNcIik7XHJcbiAgICAgICAgICAgIC8vIE1vZHVsZSBmaWxlbmFtZSBIQVJVUyBwaHlzaWNhbCBwYXRoIHVudHVrIHJlcXVpcmUoKSBuZW11IG5vZGVfbW9kdWxlc1xyXG4gICAgICAgICAgICBjb25zdCBtb2R1bGVGaWxlbmFtZSA9IHBhdGghLmpvaW4ocHJvY2Vzcy5jd2QoKSwgYXBwTmFtZSArIFwiLmpzXCIpO1xyXG4gICAgICAgICAgICAvLyBTdGFjayBmaWxlbmFtZSA9IEJLRlMgcGF0aCBiaWFyIHN0YWNrIHRyYWNlIGJlbmVyICgvb3B0L3Rlc3QvZ3VpLXRlc3QuanMpXHJcbiAgICAgICAgICAgIC8vIHN0YWNrQmtmc1BhdGggPSBCS0ZTIHBhdGggdW50dWsgc3RhY2sgdHJhY2UgKC9vcHQvdGVzdC9ndWktdGVzdC5qcylcclxuICAgICAgICAgICAgY29uc3Qgc3RhY2tCa2ZzUGF0aCA9IChkYXRhIGFzIGFueSkuc3RhY2tCa2ZzUGF0aDtcclxuICAgICAgICAgICAgY29uc3Qgc3RhY2tGaWxlbmFtZSA9IHN0YWNrQmtmc1BhdGggPyBzdGFja0JrZnNQYXRoLnJlcGxhY2UoL1xcLnRzJC8sIFwiLmpzXCIpIDogbW9kdWxlRmlsZW5hbWU7XHJcbiAgICAgICAgICAgIC8vIHNvdXJjZWZpbGUgdW50dWsgZXNidWlsZCBzb3VyY2VtYXAgXHUyMDE0IGN1a3VwIG5hbWEgZmlsZSBhamEgKHRhbnBhIHBhdGgpXHJcbiAgICAgICAgICAgIGNvbnN0IHNvdXJjZUZpbGVOYW1lID0gKHN0YWNrQmtmc1BhdGggfHwgbW9kdWxlRmlsZW5hbWUpLnNwbGl0KC9bXFxcXC9dLykucG9wKCkhLnJlcGxhY2UoL1xcLmpzJC8sIFwiLnRzXCIpO1xyXG5cclxuICAgICAgICAgICAgLy8gLS0tIE1PRFVMIFJFTEFUSUYgUFJPR1JBTSAoLi94LCAuLi95KSAtLS1cclxuICAgICAgICAgICAgLy9cclxuICAgICAgICAgICAgLy8gRGlrdW1wdWxrYW4gU0VLQVJBTkcgKG1haW4oKSBhc3luYykga2FyZW5hIGBNb2R1bGUuX2xvYWRgIHNpbmtyb25cclxuICAgICAgICAgICAgLy8gc2VkYW5na2FuIGJhY2EgVkZTIGxld2F0IHN5c2NhbGwgYXNpbmtyb246IGhvb2sgcmVxdWlyZSB0aWRhayBtdW5na2luXHJcbiAgICAgICAgICAgIC8vIG1lbWJhY2EgZmlsZSBzZW5kaXJpLiBUYW5wYSBsYW5na2FoIGluaSwgYHJlcXVpcmUoXCIuL1Rwa2dQcm90b2NvbFwiKWBcclxuICAgICAgICAgICAgLy8gbWVuY2FyaSBmaWxlIGl0dSBkaSBIT1NUIGZpbGVzeXN0ZW0gZGFuIGdhZ2FsLlxyXG4gICAgICAgICAgICBpZiAoc3RhY2tCa2ZzUGF0aCkge1xyXG4gICAgICAgICAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgICAgICAgICBjb25zdCBlc2J1aWxkTW9kID0gaG9zdFJlcXVpcmUhKFwiZXNidWlsZFwiKTtcclxuICAgICAgICAgICAgICAgICAgICBwcm9ncmFtTW9kdWxlcyA9IGF3YWl0IGNvbGxlY3RSZWxhdGl2ZU1vZHVsZXMoe1xyXG4gICAgICAgICAgICAgICAgICAgICAgICBlbnRyeUlkOiBzdGFja0JrZnNQYXRoLnJlcGxhY2UoL1xcLih0c3xqcykkL2ksIFwiXCIpLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICBzb3VyY2U6IGNvbnRlbnQsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgIC8vIElzaSBWRlMgPSBCWVRFOyBtb2R1bCByZWxhdGlmIGRpa29tcGlsYXNpIHNlYmFnYWkgVEVLUy5cclxuICAgICAgICAgICAgICAgICAgICAgICAgcmVhZEZpbGU6IGFzeW5jICh2ZnNQYXRoOiBzdHJpbmcpID0+IHZmc0J5dGVzVG9VdGY4KGF3YWl0IGxpYi5mcy5yZWFkRmlsZSh2ZnNQYXRoKSksXHJcbiAgICAgICAgICAgICAgICAgICAgICAgIHRyYW5zcGlsZTogKHNyYzogc3RyaW5nLCBtb2R1bGVJZDogc3RyaW5nKSA9PlxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgZXNidWlsZE1vZC50cmFuc2Zvcm1TeW5jKHNyYywge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIGxvYWRlcjogXCJ0c1wiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIGZvcm1hdDogXCJjanNcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICB0YXJnZXQ6IFwibm9kZTE4XCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgc291cmNlbWFwOiBcImlubGluZVwiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIHNvdXJjZWZpbGU6IG1vZHVsZUlkLnNwbGl0KFwiL1wiKS5wb3AoKSArIFwiLnRzXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB9KS5jb2RlLFxyXG4gICAgICAgICAgICAgICAgICAgIH0pO1xyXG4gICAgICAgICAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XHJcbiAgICAgICAgICAgICAgICAgICAgLy8gTm9uLWZhdGFsOiBpbXBvcnQgcmVsYXRpZiBha2FuIGdhZ2FsIGRlbmdhbiBwZXNhbiBOb2RlIGJpYXNhLlxyXG4gICAgICAgICAgICAgICAgICAgIGNvbnNvbGUuZXJyb3IoYFtXb3JrZXIgJHtwaWR9XSBMb2NhbCBtb2R1bGUgc2NhbiBmYWlsZWQ6ICR7ZS5tZXNzYWdlfWApO1xyXG4gICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICB9XHJcblxyXG4gICAgICAgICAgICAvLyBKaWthIGNvbnRlbnQgYWRhbGFoIFR5cGVTY3JpcHQsIHRyYW5zcGlsZSBkdWx1IGtlIEphdmFTY3JpcHRcclxuICAgICAgICAgICAgaWYgKGlzVHlwZVNjcmlwdCkge1xyXG4gICAgICAgICAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgICAgICAgICBjb25zdCBlc2J1aWxkID0gaG9zdFJlcXVpcmUhKFwiZXNidWlsZFwiKTtcclxuICAgICAgICAgICAgICAgICAgICBjb25zdCByZXN1bHQgPSBlc2J1aWxkLnRyYW5zZm9ybVN5bmMoY29udGVudCwge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICBsb2FkZXI6IFwidHNcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgZm9ybWF0OiBcImNqc1wiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICB0YXJnZXQ6IFwibm9kZTE4XCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgIHNvdXJjZW1hcDogXCJpbmxpbmVcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgc291cmNlZmlsZTogc291cmNlRmlsZU5hbWUsXHJcbiAgICAgICAgICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgICAgICAgICAgY29udGVudCA9IHJlc3VsdC5jb2RlO1xyXG4gICAgICAgICAgICAgICAgfSBjYXRjaCAodHJhbnNwaWxlRXJyOiBhbnkpIHtcclxuICAgICAgICAgICAgICAgICAgICBsb2FkRmFpbHVyZSA9IFwidHJhbnNwaWxlIGZhaWxlZFwiO1xyXG4gICAgICAgICAgICAgICAgICAgIGxvYWRFcnJvckRldGFpbCA9IGBUUyBUcmFuc3BpbGUgRXJyb3I6ICR7dHJhbnNwaWxlRXJyLm1lc3NhZ2V9YDtcclxuICAgICAgICAgICAgICAgICAgICBlbWl0V29ya2VyRXJyb3IobGliLCBwaWQsIGBUUyBUcmFuc3BpbGUgRXJyb3I6ICR7dHJhbnNwaWxlRXJyLm1lc3NhZ2V9YCk7XHJcbiAgICAgICAgICAgICAgICAgICAgdGhyb3cgdHJhbnNwaWxlRXJyO1xyXG4gICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICB9XHJcblxyXG4gICAgICAgICAgICAvLyBLdW5jaSBTRUJFTFVNIF9jb21waWxlOiBrb2RlIHRvcC1sZXZlbCBwcm9ncmFtIGlrdXQgamFsYW4gZGkgc2FuYS5cclxuICAgICAgICAgICAgcmVzdHJpY3RIb3N0QVBJKGRhdGEuaG9zdE1vZHVsZXMpO1xyXG5cclxuICAgICAgICAgICAgLy8gQ3JlYXRlIGEgbmV3IG1vZHVsZSBpbnN0YW5jZSB3aXRoIHBoeXNpY2FsIHBhdGggKGZvciBub2RlX21vZHVsZXMgcmVzb2x1dGlvbilcclxuICAgICAgICAgICAgY29uc3QgYXBwTW9kdWxlID0gbmV3IE1vZHVsZShtb2R1bGVGaWxlbmFtZSwgbW9kdWxlLnBhcmVudCk7XHJcbiAgICAgICAgICAgIGFwcE1vZHVsZS5maWxlbmFtZSA9IHN0YWNrRmlsZW5hbWU7IC8vIF9fZmlsZW5hbWUgc2hvd3MgQktGUyBwYXRoXHJcbiAgICAgICAgICAgIGFwcE1vZHVsZS5wYXRocyA9IE1vZHVsZS5fbm9kZU1vZHVsZVBhdGhzKHBhdGghLmRpcm5hbWUobW9kdWxlRmlsZW5hbWUpKTtcclxuXHJcbiAgICAgICAgICAgIC8vIF9jb21waWxlIGRlbmdhbiBzdGFja0ZpbGVuYW1lIGFnYXIgc3RhY2sgdHJhY2UgbnVuanVrIEJLRlMgcGF0aFxyXG4gICAgICAgICAgICAoYXBwTW9kdWxlIGFzIGFueSkuX2NvbXBpbGUoY29udGVudCwgc3RhY2tGaWxlbmFtZSk7XHJcblxyXG4gICAgICAgICAgICBBcHBDbGFzcyA9XHJcbiAgICAgICAgICAgICAgICBhcHBNb2R1bGUuZXhwb3J0cy5tYWluIHx8IGFwcE1vZHVsZS5leHBvcnRzLk1haW4gfHwgYXBwTW9kdWxlLmV4cG9ydHMuZGVmYXVsdCB8fCBhcHBNb2R1bGUuZXhwb3J0cztcclxuXHJcbiAgICAgICAgICAgIC8vIEppa2EgbWFzaWggYmVsdW0ga2V0ZW11IChlLmcuIGV4cG9ydCBjbGFzcyBidWthbiBkZWZhdWx0L21haW4pXHJcbiAgICAgICAgICAgIGlmICh0eXBlb2YgQXBwQ2xhc3MgIT09IFwiZnVuY3Rpb25cIikge1xyXG4gICAgICAgICAgICAgICAgY29uc3QgZW50cmllcyA9IE9iamVjdC5lbnRyaWVzKGFwcE1vZHVsZS5leHBvcnRzKTtcclxuICAgICAgICAgICAgICAgIGNvbnN0IGZvdW5kID0gZW50cmllcy5maW5kKChbXywgdmFsXTogW3N0cmluZywgYW55XSkgPT4gdHlwZW9mIHZhbCA9PT0gXCJmdW5jdGlvblwiKTtcclxuICAgICAgICAgICAgICAgIGlmIChmb3VuZCkgQXBwQ2xhc3MgPSBmb3VuZFsxXTtcclxuICAgICAgICAgICAgfVxyXG5cclxuICAgICAgICAgICAgaWYgKEFwcENsYXNzKSB7XHJcbiAgICAgICAgICAgICAgICAvLyBjb25zb2xlLmxvZyhgW1dvcmtlciAke3BpZH1dIERpcmVjdCBNZW1vcnkgRXhlY3V0aW9uIHN1Y2Nlc3MgZm9yICR7YXBwTmFtZX1gKTtcclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH0gY2F0Y2ggKGVycjogYW55KSB7XHJcbiAgICAgICAgICAgIGlmICghbG9hZEZhaWx1cmUpIGxvYWRGYWlsdXJlID0gXCJkaXJlY3QgZXhlY3V0aW9uIGZhaWxlZFwiO1xyXG4gICAgICAgICAgICBpZiAoIWxvYWRFcnJvckRldGFpbCkgbG9hZEVycm9yRGV0YWlsID0gYERpcmVjdCBFeGVjdXRpb24gRXJyb3I6ICR7ZXJyLm1lc3NhZ2V9YDtcclxuICAgICAgICAgICAgZW1pdFdvcmtlckVycm9yKGxpYiwgcGlkLCBgRGlyZWN0IEV4ZWN1dGlvbiBFcnJvcjogJHtlcnIubWVzc2FnZX1gKTtcclxuICAgICAgICB9XHJcbiAgICB9XHJcblxyXG4gICAgaWYgKGZpbmFsQXBwUGF0aCAmJiBob3N0UmVxdWlyZSkge1xyXG4gICAgICAgIC8vIFNUUkFURUdJIEJBUlU6IER5bmFtaWMgTG9hZGluZyBkYXJpIEZpbGUgRmlzaWsgKExpbnV4LWxpa2UpXHJcbiAgICAgICAgLy8gU1RSQVRFR0k6IER5bmFtaWMgTG9hZGluZyBkYXJpIEZpbGUgRmlzaWsgKEp1anVyIFBha2UgLnRzKVxyXG4gICAgICAgIHRyeSB7XHJcbiAgICAgICAgICAgIGNvbnN0IG1vZHVsZSA9IGhvc3RSZXF1aXJlKGZpbmFsQXBwUGF0aCk7XHJcbiAgICAgICAgICAgIGNvbnN0IGVudHJpZXMgPSBPYmplY3QuZW50cmllcyhtb2R1bGUpO1xyXG5cclxuICAgICAgICAgICAgLy8gW0RFQlVHXSBDaGVjayB3aGF0IHdlIGZvdW5kXHJcbiAgICAgICAgICAgIC8vIGNvbnNvbGUubG9nKGBbV29ya2VyICR7cGlkfV0gTG9hZGVkIG1vZHVsZSBmb3IgJHthcHBOYW1lfS4gS2V5czogJHtPYmplY3Qua2V5cyhtb2R1bGUpLmpvaW4oXCIsIFwiKX1gKTtcclxuXHJcbiAgICAgICAgICAgIC8vIFNUUkFURUdJIFNUQU5EQVI6IENhcmkgZXhwb3J0IGJlcm5hbWEgJ21haW4nXHJcbiAgICAgICAgICAgIGlmIChtb2R1bGUubWFpbikge1xyXG4gICAgICAgICAgICAgICAgQXBwQ2xhc3MgPSBtb2R1bGUubWFpbjtcclxuICAgICAgICAgICAgfSBlbHNlIGlmIChtb2R1bGUuTWFpbikge1xyXG4gICAgICAgICAgICAgICAgQXBwQ2xhc3MgPSBtb2R1bGUuTWFpbjtcclxuICAgICAgICAgICAgfSBlbHNlIGlmIChtb2R1bGUuZGVmYXVsdCkge1xyXG4gICAgICAgICAgICAgICAgQXBwQ2xhc3MgPSBtb2R1bGUuZGVmYXVsdDtcclxuICAgICAgICAgICAgfSBlbHNlIHtcclxuICAgICAgICAgICAgICAgIC8vIEZhbGxiYWNrOiBBbWJpbCBleHBvcnQgcGVydGFtYSB5YW5nIGJlcnVwYSBjbGFzcy9mdW5jdGlvblxyXG4gICAgICAgICAgICAgICAgY29uc3QgZm91bmQgPSBlbnRyaWVzLmZpbmQoKFtfLCB2YWxdOiBbc3RyaW5nLCBhbnldKSA9PiB0eXBlb2YgdmFsID09PSBcImZ1bmN0aW9uXCIpO1xyXG4gICAgICAgICAgICAgICAgaWYgKGZvdW5kKSBBcHBDbGFzcyA9IGZvdW5kWzFdO1xyXG4gICAgICAgICAgICB9XHJcblxyXG4gICAgICAgICAgICBpZiAoQXBwQ2xhc3MpIHtcclxuICAgICAgICAgICAgICAgIC8vIGNvbnNvbGUubG9nKGBbV29ya2VyICR7cGlkfV0gSWRlbnRpZmllZCBBcHBDbGFzcyBmb3IgJHthcHBOYW1lfWApO1xyXG4gICAgICAgICAgICB9IGVsc2Uge1xyXG4gICAgICAgICAgICAgICAgbG9hZEZhaWx1cmUgPSBcIm5vIHZhbGlkICdtYWluJyBleHBvcnQgZm91bmRcIjtcclxuICAgICAgICAgICAgICAgIGxvYWRFcnJvckRldGFpbCA9IGBGYWlsZWQgdG8gaWRlbnRpZnkgQXBwQ2xhc3MgZm9yICR7YXBwTmFtZX0uIE1vZHVsZSBleHBvcnRzOiAke09iamVjdC5rZXlzKG1vZHVsZSkuam9pbihcIiwgXCIpfWA7XHJcbiAgICAgICAgICAgICAgICBlbWl0V29ya2VyRXJyb3IoXHJcbiAgICAgICAgICAgICAgICAgICAgbGliLFxyXG4gICAgICAgICAgICAgICAgICAgIHBpZCxcclxuICAgICAgICAgICAgICAgICAgICBgRmFpbGVkIHRvIGlkZW50aWZ5IEFwcENsYXNzIGZvciAke2FwcE5hbWV9LiBNb2R1bGUgZXhwb3J0czogJHtPYmplY3Qua2V5cyhtb2R1bGUpLmpvaW4oXCIsIFwiKX1gLFxyXG4gICAgICAgICAgICAgICAgKTtcclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH0gY2F0Y2ggKGVycjogYW55KSB7XHJcbiAgICAgICAgICAgIGxvYWRGYWlsdXJlID0gXCJmYWlsZWQgdG8gbG9hZCBtb2R1bGVcIjtcclxuICAgICAgICAgICAgbG9hZEVycm9yRGV0YWlsID0gYFJ1bnRpbWUgRXJyb3I6IEZhaWxlZCB0byByZXF1aXJlICR7ZmluYWxBcHBQYXRoIHx8IGFwcE5hbWV9OiAke2Vyci5tZXNzYWdlfWA7XHJcbiAgICAgICAgICAgIGVtaXRXb3JrZXJFcnJvcihsaWIsIHBpZCwgYFJ1bnRpbWUgRXJyb3I6IEZhaWxlZCB0byByZXF1aXJlICR7ZmluYWxBcHBQYXRoIHx8IGFwcE5hbWV9OiAke2Vyci5tZXNzYWdlfWApO1xyXG4gICAgICAgIH1cclxuICAgIH1cclxuXHJcbiAgICBpZiAoIUFwcENsYXNzKSB7XHJcbiAgICAgICAgaWYgKHBhcmVudFBvcnQpIHtcclxuICAgICAgICAgICAgY29uc3QgZXJyb3JNc2cgPSBsb2FkRmFpbHVyZVxyXG4gICAgICAgICAgICAgICAgPyBgLWJhc2g6ICR7YXBwTmFtZX06IEZhaWxlZCB0byBsb2FkIFx1MjAxNCAke2xvYWRGYWlsdXJlfVxcbmBcclxuICAgICAgICAgICAgICAgIDogYC1iYXNoOiAke2FwcE5hbWV9OiBBcHBsaWNhdGlvbiBub3QgZm91bmQgKFBhdGg6ICR7YXBwUGF0aCB8fCBcIlZGUy1Pbmx5XCJ9KVxcbmA7XHJcbiAgICAgICAgICAgIGF3YWl0IGxpYi5zdGQucHJpbnQoZXJyb3JNc2cpO1xyXG4gICAgICAgICAgICBwYXJlbnRQb3J0LnBvc3RNZXNzYWdlKHtcclxuICAgICAgICAgICAgICAgIHN1Y2Nlc3M6IGZhbHNlLFxyXG4gICAgICAgICAgICAgICAgZXJyb3I6IGVycm9yTXNnLnRyaW0oKSxcclxuICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgIC8vIFRhbXBpbGthbiBqdWdhIGRpIGRlc2t0b3AgKFdNL0FzdGVyYWNlYSkgdmlhIEdVSV9XSU5ET1dfRVJST1IuXHJcbiAgICAgICAgICAgIC8vIFdBSklCIGRpLWF3YWl0OiByZWFsRXhpdCgxKSBkaSBiYXdhaCBsYW5nc3VuZyBtZW1hdGlrYW4gd29ya2VyLCBkYW5cclxuICAgICAgICAgICAgLy8ga2FsYXUgZmlyZS1hbmQtZm9yZ2V0LCBraXJpbWFuIGFzeW5jLW55YSB0YWsgc2VtcGF0IHNlbGVzYWkuXHJcbiAgICAgICAgICAgIC8vIFBvcHVwIHBha2FpIGRldGFpbCBlcnJvciBhc2xpIChsb2FkRXJyb3JEZXRhaWwpIGJpYXIgc3Blc2lmaWsuXHJcbiAgICAgICAgICAgIGF3YWl0IG5vdGlmeUxvYWRFcnJvcihsaWIsIHBpZCwgYXBwTmFtZSwgbG9hZEVycm9yRGV0YWlsIHx8IGVycm9yTXNnLnRyaW0oKSk7XHJcbiAgICAgICAgfVxyXG4gICAgICAgIHJlYWxFeGl0KDEpO1xyXG4gICAgfVxyXG5cclxuICAgIC8vIDMuIEphbHVyIGZpbGUgaG9zdCAoZmluYWxBcHBQYXRoKSBkaWt1bmNpIGRpIHNpbmk7IGphbHVyIFZGUyBzdWRhaCBkaSBhdGFzLlxyXG4gICAgaWYgKCFzYW5kYm94R2F0ZSkgcmVzdHJpY3RIb3N0QVBJKGRhdGEuaG9zdE1vZHVsZXMpO1xyXG5cclxuICAgIHRyeSB7XHJcbiAgICAgICAgY29uc3QgYXBwID0gbmV3IEFwcENsYXNzKCk7XHJcbiAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgYXBwLmV4ZWN1dGUobGliIGFzIGFueSwgYXJncyk7XHJcblxyXG4gICAgICAgIC8vIDMuIEppa2EgYXBsaWthc2kgbWUtcmV0dXJuIHN0cmluZywgY2V0YWsga2UgbGF5YXIgdmlhIFBSSU5UIHN5c2NhbGxcclxuICAgICAgICBpZiAocmVzdWx0ICYmIHR5cGVvZiByZXN1bHQgPT09IFwic3RyaW5nXCIgJiYgcmVzdWx0LnRyaW0oKSAhPT0gXCJcIikge1xyXG4gICAgICAgICAgICBhd2FpdCBsaWIuc3RkLnByaW50KHJlc3VsdCArIFwiXFxuXCIpO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gNC4gQmVyaXRhaHUgS2VybmVsIGJhaHdhIHByb3NlcyBzZWxlc2FpXHJcbiAgICAgICAgYXdhaXQgbGliLnNoZWxsLmV4aXQoMCk7XHJcbiAgICB9IGNhdGNoIChlcnJvcjogYW55KSB7XHJcbiAgICAgICAgLy8gTGFwb3JrYW4gZXJyb3Iga2UgcGFyZW50IChXTSkgdmlhIElQQ1xyXG4gICAgICAgIHRyeSB7XHJcbiAgICAgICAgICAgIGNvbnN0IHBhcmVudFBpZCA9IGF3YWl0IGxpYi5nZXRQYXJlbnRQaWQoKTtcclxuICAgICAgICAgICAgaWYgKHBhcmVudFBpZCkge1xyXG4gICAgICAgICAgICAgICAgYXdhaXQgbGliLnNoZWxsLnNlbmQocGFyZW50UGlkLCB7XHJcbiAgICAgICAgICAgICAgICAgICAgdHlwZTogXCJHVUlfV0lORE9XX0VSUk9SXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgd2lkOiBcIlwiLFxyXG4gICAgICAgICAgICAgICAgICAgIHBpZDogbGliLmdldFBpZCgpLFxyXG4gICAgICAgICAgICAgICAgICAgIGZpbGU6IGFwcE5hbWUgfHwgXCJcIixcclxuICAgICAgICAgICAgICAgICAgICBlcnJvcjogYFJ1bnRpbWUgRXJyb3I6ICR7ZXJyb3IubWVzc2FnZX1gLFxyXG4gICAgICAgICAgICAgICAgICAgIGNvbnRleHQ6IFwicnVudGltZVwiLFxyXG4gICAgICAgICAgICAgICAgICAgIHRpbWVzdGFtcDogbmV3IERhdGUoKS50b0lTT1N0cmluZygpLnJlcGxhY2UoXCJUXCIsIFwiIFwiKS5zdWJzdHJpbmcoMCwgMTkpLFxyXG4gICAgICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgIH1cclxuICAgICAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgICAgIC8qIElQQyBzZW5kIGZhaWx1cmUgaXMgbm9uLWZhdGFsICovXHJcbiAgICAgICAgfVxyXG5cclxuICAgICAgICAvLyBKdWdhIGNvYmEgbGV3YXQgc3RkLmVycm9yIHlhbmcgcHVueWEgbWVrYW5pc21lIGxlYmloIGxlbmdrYXBcclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICBhd2FpdCBsaWIuc3RkLmVycm9yKGVycm9yLm1lc3NhZ2UgfHwgU3RyaW5nKGVycm9yKSwgYXBwTmFtZSB8fCBcImFwcFwiKTtcclxuICAgICAgICB9IGNhdGNoIChfKSB7fVxyXG5cclxuICAgICAgICAvLyBMYXBvcmthbiBlcnJvciBrZSBUVFkgY29uc29sZVxyXG4gICAgICAgIHRyeSB7XHJcbiAgICAgICAgICAgIGF3YWl0IGxpYi5zdGQucHJpbnQoYFxcbltXb3JrZXIgJHtwaWR9XSBSdW50aW1lIEVycm9yOiAke2Vycm9yLm1lc3NhZ2V9XFxuYCk7XHJcbiAgICAgICAgfSBjYXRjaCAoZSkge31cclxuICAgICAgICByZWFsRXhpdCgxKTtcclxuICAgIH1cclxufVxyXG5cclxubWFpbigpO1xyXG4iXSwKICAibWFwcGluZ3MiOiAiQUFBQSw0QkFBdUM7QUFFdkMsK0JBQTJEO0FBaUIzRCxNQUFNLGlCQUFpQixDQUFDLFFBQ3BCLFFBQVEsUUFBUSxRQUFRLFNBQVksS0FBSyxPQUFPLEtBQUssS0FBSyxRQUFRLEVBQUUsU0FBUyxNQUFNO0FBVXZGLE1BQU0sY0FBYztBQVlwQixNQUFNLFdBQVcsUUFBUSxLQUFLLEtBQUssT0FBTztBQUsxQyxNQUFNLGNBQWMsT0FBTyxZQUFZLGNBQWMsVUFBVTtBQUMvRCxNQUFNLE9BQU8sY0FBYyxZQUFZLE1BQU0sSUFBSTtBQUNqRCxNQUFNLFNBQVMsY0FBYyxZQUFZLFFBQVEsSUFBSTtBQW1CckQsU0FBUyx3QkFBd0IsVUFBa0IsU0FBeUI7QUFDeEUsUUFBTSxRQUFRLFNBQVMsTUFBTSxHQUFHO0FBQ2hDLFFBQU0sSUFBSTtBQUNWLGFBQVcsT0FBTyxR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TSxJQUFJLElBQUksTUFBTSxRQUFRO0FBQzVCLHVDQUFXLFlBQVk7QUFBQSxRQUNuQixTQUFTO0FBQUEsUUFDVCxPQUFPLFNBQVMsS0FBSztBQUFBLE1BQ3pCLENBQUM7QUFLRCxZQUFNLGdCQUFnQixLQUFLLEtBQUssU0FBUyxtQkFBbUIsU0FBUyxLQUFLLENBQUM7QUFBQSxJQUMvRTtBQUNBLGFBQVMsQ0FBQztBQUFBLEVBQ2Q7QUFHQSxNQUFJLENBQUMsWUFBYSxpQkFBZ0IsS0FBSyxXQUFXO0FBRWxELE1BQUk7QUFDQSxVQUFNLE1BQU0sSUFBSSxTQUFTO0FBQ3pCLFVBQU0sU0FBUyxNQUFNLElBQUksUUFBUSxLQUFZLElBQUk7QUFHakQsUUFBSSxVQUFVLE9BQU8sV0FBVyxZQUFZLE9BQU8sS0FBSyxNQUFNLElBQUk7QUFDOUQsWUFBTSxJQUFJLElBQUksTUFBTSxTQUFTLElBQUk7QUFBQSxJQUNyQztBQUdBLFVBQU0sSUFBSSxNQUFNLEtBQUssQ0FBQztBQUFBLEVBQzFCLFNBQVMsT0FBWTtBQUVqQixRQUFJO0FBQ0EsWUFBTSxZQUFZLE1BQU0sSUFBSSxhQUFhO0FBQ3pDLFVBQUksV0FBVztBQUNYLGNBQU0sSUFBSSxNQUFNLEtBQUssV0FBVztBQUFBLFVBQzVCLE1BQU07QUFBQSxVQUNOLEtBQUs7QUFBQSxVQUNMLEtBQUssSUFBSSxPQUFPO0FBQUEsVUFDaEIsTUFBTSxXQUFXO0FBQUEsVUFDakIsT0FBTyxrQkFBa0IsTUFBTSxPQUFPO0FBQUEsVUFDdEMsU0FBUztBQUFBLFVBQ1QsWUFBVyxvQkFBSSxLQUFLLEdBQUUsWUFBWSxFQUFFLFFBQVEsS0FBSyxHQUFHLEVBQUUsVUFBVSxHQUFHLEVBQUU7QUFBQSxRQUN6RSxDQUFDO0FBQUEsTUFDTDtBQUFBLElBQ0osU0FBUyxHQUFHO0FBQUEsSUFFWjtBQUdBLFFBQUk7QUFDQSxZQUFNLElBQUksSUFBSSxNQUFNLE1BQU0sV0FBVyxPQUFPLEtBQUssR0FBRyxXQUFXLEtBQUs7QUFBQSxJQUN4RSxTQUFTLEdBQUc7QUFBQSxJQUFDO0FBR2IsUUFBSTtBQUNBLFlBQU0sSUFBSSxJQUFJLE1BQU07QUFBQSxVQUFhLEdBQUcsb0JBQW9CLE1BQU0sT0FBTztBQUFBLENBQUk7QUFBQSxJQUM3RSxTQUFTLEdBQUc7QUFBQSxJQUFDO0FBQ2IsYUFBUyxDQUFDO0FBQUEsRUFDZDtBQUNKO0FBRUEsS0FBSzsiLAogICJuYW1lcyI6IFsibW9kdWxlIl0KfQo=
