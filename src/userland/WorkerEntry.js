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
      console.warn("[Sandbox] Node.js < 22.15: import() of host modules is NOT blocked. Please upgrade Node.js.");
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
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiV29ya2VyRW50cnkudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImltcG9ydCB7IHdvcmtlckRhdGEsIHBhcmVudFBvcnQgfSBmcm9tIFwid29ya2VyX3RocmVhZHNcIjtcclxuaW1wb3J0IHsgV29ya2VySW5pdERhdGEsIFN5c2NhbGxSZXNwb25zZSB9IGZyb20gXCIuLi9jb21tb24vSVBDVHlwZXNcIjtcclxuaW1wb3J0IHsgY29sbGVjdFJlbGF0aXZlTW9kdWxlcywgcmVzb2x2ZVZmc1JlbGF0aXZlIH0gZnJvbSBcIi4vVmZzTW9kdWxlUmVzb2x2ZXJcIjtcclxuXHJcbi8qKlxyXG4gKiBCeXRlIFZGUyAobGF0aW4xKSBcdTIxOTIgdGVrcyB1bnR1ayBkaWtvbXBpbGFzaS5cclxuICpcclxuICogRElTQUxJTiBMT0tBTCwgc2VuZ2FqYSBUSURBSyBkaS1gaW1wb3J0YCBkYXJpIGBAY29tbW9uL1Zmc1RleHRgOiBiZXJrYXMgaW5pIGFkYWxhaFxyXG4gKiAqd29ya2VyIGVudHJ5KiB5YW5nIGRpamFsYW5rYW4gZGkgSE9TVCwgZGFuIHdvcmtlciBqYWx1ciAqKkpTLURpcmVjdCoqIChtaXMuXHJcbiAqIGAvYmluL3RzaC5qc2ApIHNlbmdhamEgZGlqYWxhbmthbiBUQU5QQSBwcmVsb2FkIHRyYW5zcGlsZXIgXHUyMDE0IGphZGkgYHJlcXVpcmUoKWAga2VcclxuICogYmVya2FzIGAudHNgIEdBR0FMOlxyXG4gKlxyXG4gKiAgICAgV29ya2VyIFsyXSBDcmFzaCBFcnJvcjogQ2Fubm90IGZpbmQgbW9kdWxlICcuLi9jb21tb24vVmZzVGV4dCdcclxuICogICAgIFx1MjE5MiB3b3JrZXIgbWF0aSBzZWJlbHVtIG1lbmdpcmltICdyZWFkeScgXHUyMTkyIGJvb3QgZGlhbSBkaSAvZXRjL3JjLmxvY2FsXHJcbiAqXHJcbiAqIChgLi4vY29tbW9uL0lQQ1R5cGVzYCBhbWFuIGthcmVuYSBzaWRlY2FyIGAuanNgLW55YSBhZGEgZGkgcmVwbzsgYFZmc1RleHQudHNgIGJhcnVcclxuICogdGlkYWsgcHVueWEuKSBJbXBsZW1lbnRhc2lueWEgc2F0dSBiYXJpcywgamFkaSBkdXBsaWthc2kgaW5pIGxlYmloIG11cmFoIGRhcmlwYWRhXHJcbiAqIG1lbWFrc2EgSlMtRGlyZWN0IG1lbXVhdCB0cmFuc3BpbGVyIGAudHNgICgrfjE1IE1CIFJTUyBwZXIgd29ya2VyKS5cclxuICovXHJcbmNvbnN0IHZmc0J5dGVzVG9VdGY4ID0gKHJhdzogc3RyaW5nIHwgbnVsbCB8IHVuZGVmaW5lZCk6IHN0cmluZyA9PlxyXG4gICAgcmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkID8gXCJcIiA6IEJ1ZmZlci5mcm9tKHJhdywgXCJsYXRpbjFcIikudG9TdHJpbmcoXCJ1dGY4XCIpO1xyXG5cclxuLyoqXHJcbiAqIFBhdGggUElEIGZpbGUgQXN0ZXJhY2VhIFdNLlxyXG4gKlxyXG4gKiBESVNBTElOIGRhcmkgYHNyYy9jb21tb24vQXN0ZXJhY2VhUGF0aHMudHNgIChgQVNURVJBQ0VBX1dNX1BJRF9GSUxFYCkga2FyZW5hXHJcbiAqIGFsYXNhbiB5YW5nIHNhbWEgZGVuZ2FuIGB2ZnNCeXRlc1RvVXRmOGAgZGkgYXRhczogYmVya2FzIGluaSBkaS1yZXF1aXJlKCkgZGlcclxuICogSE9TVCBvbGVoIHdvcmtlciBqYWx1ciBKUy1EaXJlY3QsIGphZGkgaGFueWEgYm9sZWggYmVyZ2FudHVuZyBwYWRhIGJlcmthcyB5YW5nXHJcbiAqIHB1bnlhIHNpZGVjYXIgYC5qc2AgZGkgcmVwby5cclxuICovXHJcbmNvbnN0IFdNX1BJRF9GSUxFID0gXCIvdmFyL3J1bi9hc3RlcmFjZWEvd20tcGlkXCI7XHJcblxyXG4vKipcclxuICogV09SS0VSIEVOVFJZIFBPSU5UXHJcblxyXG4gKiBcclxuICogSW5pIGFkYWxhaCBzY3JpcHQgXCJCb290bG9hZGVyXCIgeWFuZyBqYWxhbiBkaSBkYWxhbSBXb3JrZXIgVGhyZWFkLlxyXG4gKiBUdWdhc255YTogSW5pc2lhbGlzYXNpIFVzZXJMaWIgZGFuIGphbGFua2FuIGFwbGlrYXNpLlxyXG4gKi9cclxuXHJcbi8vIHRzY29uZmlnLXBhdGhzIGRhbiBlc2J1aWxkLXJlZ2lzdGVyIHN1ZGFoIGRpLWxvYWQgdmlhIGV4ZWNBcmd2IGRpIFNjaGVkdWxlci50c1xyXG5cclxuY29uc3QgcmVhbEV4aXQgPSBwcm9jZXNzLmV4aXQuYmluZChwcm9jZXNzKTtcclxuXHJcbi8vIC0tLSBQRVJGT1JNQU5DRSBISUpBQ0sgLS0tXHJcbi8vIFByZS1sb2FkIGNvcmUgbGlicmFyaWVzIGFuZCBoaWphY2sgcmVxdWlyZSB0byBhdm9pZCBtdWx0aXBsZSBGUyBoaXRzXHJcbi8vIGluIHRoZSBoaWdoLXBlcmZvcm1hbmNlIHBhdGguXHJcbmNvbnN0IGhvc3RSZXF1aXJlID0gdHlwZW9mIHJlcXVpcmUgIT09IFwidW5kZWZpbmVkXCIgPyByZXF1aXJlIDogbnVsbDtcclxuY29uc3QgcGF0aCA9IGhvc3RSZXF1aXJlID8gaG9zdFJlcXVpcmUoXCJwYXRoXCIpIDogbnVsbDtcclxuY29uc3QgTW9kdWxlID0gaG9zdFJlcXVpcmUgPyBob3N0UmVxdWlyZShcIm1vZHVsZVwiKSA6IG51bGw7XHJcblxyXG4vKipcclxuICogcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQoKTogTWVuZXJqZW1haGthbiBpbXBvcnQgcmVsYXRpZiBNSUxJSyBNT0RVTFxyXG4gKiBGUkFNRVdPUksga2UgbW9kdWxlLWlkIChgQHRzaXgveGAsIGBAY29tbW9uL2EvYmApLlxyXG4gKlxyXG4gKiBLZW5hcGEgcGVybHU6IFdvcmtlckVudHJ5IG1lLV9jb21waWxlKCkgbW9kdWwgZnJhbWV3b3JrIGRhcmkgbWVtb3J5IGRlbmdhblxyXG4gKiBuYW1hIGZpbGUgYnVhdGFuIChgQGNvbW1vbl9uZXRmcy9OZXRGU1NlcnZlci5qc2ApLCBqYWRpIGAuL05ldEZTUHJvdG9jb2xgXHJcbiAqIGhhbnlhIGJpc2EgZGktcmVzb2x2ZSBrYWxhdSBraXRhIHRhaHUgaWQgbW9kdWwgaW5kdWtueWEuIENhcmEgbGFtYSBtZW1ha2FpXHJcbiAqIGBwYXRoLmJhc2VuYW1lKHBhcmVudC5maWxlbmFtZSlgOlxyXG4gKlxyXG4gKiAgIC0gYEB0c2l4X0FwcGxpY2F0aW9uLmpzYCAgICAgIFx1MjE5MiBiYXNlbmFtZSBjb2NvaywgYC4veGAgXHUyMTkyIGBAdHNpeC94YCAgIFx1MjcwNVxyXG4gKiAgIC0gYE5ldEZTU2VydmVyLmpzYCAoYmVyc2FyYW5nKSBcdTIxOTIgYmFzZW5hbWUgVElEQUsgY29jb2ssIGAuL05ldEZTUHJvdG9jb2xgXHJcbiAqICAgICBkaWJpYXJrYW4gYXBhIGFkYW55YSBcdTIxOTIgYENhbm5vdCBmaW5kIG1vZHVsZSAnLi9OZXRGU1Byb3RvY29sJ2AgIFx1Mjc0Q1xyXG4gKlxyXG4gKiBEZW5nYW4gcmVzb2x1c2kgZGkgcnVhbmcgbW9kdWxlLWlkLCBrZWRhbGFtYW4gYmVyYXBhIHB1biB0ZXRhcCBiZW5hcjpcclxuICogICBgQGNvbW1vbi9uZXRmcy9OZXRGU1NlcnZlcmAgKyBgLi9OZXRGU1Byb3RvY29sYCBcdTIxOTIgYEBjb21tb24vbmV0ZnMvTmV0RlNQcm90b2NvbGBcclxuICogICBgQGNvbW1vbi9uZXRmcy9OZXRGU1NlcnZlcmAgKyBgLi4vTG9nZ2VyYCAgICAgICBcdTIxOTIgYEBjb21tb24vTG9nZ2VyYFxyXG4gKi9cclxuZnVuY3Rpb24gcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQocGFyZW50SWQ6IHN0cmluZywgcmVxdWVzdDogc3RyaW5nKTogc3RyaW5nIHtcclxuICAgIGNvbnN0IHBhcnRzID0gcGFyZW50SWQuc3BsaXQoXCIvXCIpO1xyXG4gICAgcGFydHMucG9wKCk7IC8vIGJ1YW5nIG5hbWEgbW9kdWwgaW5kdWtcclxuICAgIGZvciAoY29uc3Qgc2VnIG9mIHJlcXVlc3Quc3BsaXQoXCIvXCIpKSB7XHJcbiAgICAgICAgaWYgKHNlZyA9PT0gXCJcIiB8fCBzZWcgPT09IFwiLlwiKSBjb250aW51ZTtcclxuICAgICAgICBpZiAoc2VnID09PSBcIi4uXCIpIHtcclxuICAgICAgICAgICAgLy8gU2lzYWthbiBzZWdtZW4gc2NvcGUgKGBAdHNpeGAgLyBgQGNvbW1vbmApIFx1MjAxNCBqYW5nYW4gcGVybmFoIGhhYmlzLlxyXG4gICAgICAgICAgICBpZiAocGFydHMubGVuZ3RoID4gMSkgcGFydHMucG9wKCk7XHJcbiAgICAgICAgICAgIGNvbnRpbnVlO1xyXG4gICAgICAgIH1cclxuICAgICAgICBwYXJ0cy5wdXNoKHNlZyk7XHJcbiAgICB9XHJcbiAgICByZXR1cm4gcGFydHMuam9pbihcIi9cIik7XHJcbn1cclxuXHJcbi8qKlxyXG4gKiBNT0RVTCBSRUxBVElGIE1JTElLIFBST0dSQU0gVkZTIChtaXMuIGAvc2Jpbi90cGtnZGAgKyBgLi9UcGtnUHJvdG9jb2xgKS5cclxuICpcclxuICogYE1vZHVsZS5fbG9hZGAgc2lua3Jvbiwgc2VkYW5na2FuIGJhY2EgVkZTIGFzaW5rcm9uIFx1MjAxNCBqYWRpIGlzaW55YSBkaWt1bXB1bGthblxyXG4gKiBsZWJpaCBkdWx1IGRpIGBtYWluKClgIChsaWhhdCBgY29sbGVjdFJlbGF0aXZlTW9kdWxlc2ApLCBsYWx1IGhvb2sgZGkgYmF3YWhcclxuICogaGFueWEgTUVMSUhBVCBwZXRhIGluaTogaWQgbW9kdWxlIChgL3NiaW4vVHBrZ1Byb3RvY29sYCkgXHUyMTkyIGtvZGUgSlMuXHJcbiAqXHJcbiAqIER1bHUgaW1wb3J0IHNlc2FtYSBkaXJla3RvcmkgdGlkYWsgZGlkdWt1bmcgc2FtYSBzZWthbGkgKHNlbGFsdSBqYXR1aCBrZSBob3N0XHJcbiAqIGZpbGVzeXN0ZW0gXHUyMTkyIFwiQ2Fubm90IGZpbmQgbW9kdWxlICcuL1Rwa2dQcm90b2NvbCdcIikuXHJcbiAqL1xyXG5sZXQgcHJvZ3JhbU1vZHVsZXM6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7fTtcclxuXHJcbi8qKlxyXG4gKiBEaXBhc2FuZyBgcmVzdHJpY3RIb3N0QVBJKClgLiBgbnVsbGAgPSBiZWx1bSBkaWt1bmNpIChib290bG9hZGVyIG1lbXVhdFxyXG4gKiBwdXN0YWthbnlhIHNlbmRpcmkpLiBIYXNpbCBgbnVsbGAgPSB0ZXJ1c2thbiBrZSBsb2FkZXIgTm9kZS5cclxuICovXHJcbmxldCBzYW5kYm94R2F0ZTogKChyZXF1ZXN0OiBzdHJpbmcsIHBhcmVudDogYW55KSA9PiB7IGV4cG9ydHM6IGFueSB9IHwgbnVsbCkgfCBudWxsID0gbnVsbDtcclxuXHJcbmlmIChNb2R1bGUgJiYgcGF0aCkge1xyXG4gICAgY29uc3Qgb3JpZ2luYWxMb2FkID0gTW9kdWxlLl9sb2FkO1xyXG4gICAgY29uc3QgdmZzQ2FjaGUgPSAod29ya2VyRGF0YSBhcyBhbnkpLnZmc0NhY2hlIHx8IHt9O1xyXG4gICAgY29uc3QgbW9kdWxlQ2FjaGU6IFJlY29yZDxzdHJpbmcsIGFueT4gPSBPYmplY3QuY3JlYXRlKG51bGwpO1xyXG4gICAgLy8gUGV0YSBkdW1teUZpbGVuYW1lIFx1MjE5MiBtb2R1bGUtaWQgKGBAdHNpeC94YCwgYEBjb21tb24vYS9iYCkuIERpcGFrYWkgdW50dWtcclxuICAgIC8vIG1lbmVyamVtYWhrYW4gaW1wb3J0IFJFTEFUSUYgbWlsaWsgbW9kdWwgZnJhbWV3b3JrIChsaWhhdFxyXG4gICAgLy8gcmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQpLlxyXG4gICAgY29uc3QgbW9kdWxlSWRCeUZpbGU6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7fTtcclxuXHJcbiAgICBNb2R1bGUuX2xvYWQgPSBmdW5jdGlvbiAocmVxdWVzdDogc3RyaW5nLCBwYXJlbnQ6IGFueSwgaXNNYWluOiBib29sZWFuKSB7XHJcbiAgICAgICAgbGV0IG5vcm1hbGl6ZWRSZXF1ZXN0ID0gcmVxdWVzdDtcclxuXHJcbiAgICAgICAgLy8gUmVzb2x2ZSByZWxhdGl2ZSBwYXRoc1xyXG4gICAgICAgIGlmIChyZXF1ZXN0LnN0YXJ0c1dpdGgoXCIuXCIpKSB7XHJcbiAgICAgICAgICAgIGlmIChyZXF1ZXN0LmluY2x1ZGVzKFwiL2NvbW1vbi9cIikpIHtcclxuICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gXCJAY29tbW9uL1wiICsgcmVxdWVzdC5zcGxpdChcIi9jb21tb24vXCIpWzFdO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKHJlcXVlc3QuaW5jbHVkZXMoXCIvbGliL1wiKSkge1xyXG4gICAgICAgICAgICAgICAgbm9ybWFsaXplZFJlcXVlc3QgPSBcIkB0c2l4L1wiICsgcmVxdWVzdC5zcGxpdChcIi9saWIvXCIpWzFdO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKHBhcmVudCAmJiBwYXJlbnQuZmlsZW5hbWUpIHtcclxuICAgICAgICAgICAgICAgIGNvbnN0IHBhcmVudElkID0gbW9kdWxlSWRCeUZpbGVbcGFyZW50LmZpbGVuYW1lXTtcclxuICAgICAgICAgICAgICAgIGlmIChwYXJlbnRJZCkge1xyXG4gICAgICAgICAgICAgICAgICAgIC8vIE1vZHVsIGZyYW1ld29yayB5YW5nIGtpdGEgbXVhdCBzZW5kaXJpOiByZXNvbHVzaSByZWxhdGlmXHJcbiAgICAgICAgICAgICAgICAgICAgLy8gZGlsYWt1a2FuIGRpIHJ1YW5nIG1vZHVsZS1pZCAoYmVuYXIgdW50dWsgc2VtdWEga2VkYWxhbWFuKS5cclxuICAgICAgICAgICAgICAgICAgICBub3JtYWxpemVkUmVxdWVzdCA9IHJlc29sdmVSZWxhdGl2ZU1vZHVsZUlkKHBhcmVudElkLCByZXF1ZXN0KTtcclxuICAgICAgICAgICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgICAgICAgICAgLy8gUHJvZ3JhbSBWRlMgKGJ1a2FuIG1vZHVsIGZyYW1ld29yayk6IGZpbGVueWEgYmVydXBhIHBhdGggVkZTXHJcbiAgICAgICAgICAgICAgICAgICAgLy8gKGAvc2Jpbi90cGtnZC5qc2ApLiBSZXNvbHVzaWthbiByZWxhdGlmIHRlcmhhZGFwIGRpcmVrdG9yaW55YSxcclxuICAgICAgICAgICAgICAgICAgICAvLyBsYWx1IGNhcmkgZGkgcGV0YSBtb2R1bCB5YW5nIHN1ZGFoIGRpYmFjYSBkYXJpIFZGUy5cclxuICAgICAgICAgICAgICAgICAgICAvL1xyXG4gICAgICAgICAgICAgICAgICAgIC8vIFVydXRhbiBwZW50aW5nOiBjYWJhbmcgYC9saWIvYCAmIGAvY29tbW9uL2AgZGkgYXRhcyBkaWRhaHVsdWthblxyXG4gICAgICAgICAgICAgICAgICAgIC8vIHN1cGF5YSBgLi4vbGliL3hgIHRldGFwIGRpbGF5YW5pIGNhY2hlIGZyYW1ld29yay5cclxuICAgICAgICAgICAgICAgICAgICBjb25zdCB2ZnNUYXJnZXQgPSBwYXJlbnQuZmlsZW5hbWUuc3RhcnRzV2l0aChcIi9cIilcclxuICAgICAgICAgICAgICAgICAgICAgICAgPyByZXNvbHZlVmZzUmVsYXRpdmUocGFyZW50LmZpbGVuYW1lLCByZXF1ZXN0KVxyXG4gICAgICAgICAgICAgICAgICAgICAgICA6IG51bGw7XHJcbiAgICAgICAgICAgICAgICAgICAgaWYgKHZmc1RhcmdldCAmJiBwcm9ncmFtTW9kdWxlc1t2ZnNUYXJnZXRdKSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gdmZzVGFyZ2V0O1xyXG4gICAgICAgICAgICAgICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGNvbnN0IGJhc2VuYW1lID0gcGF0aCEuYmFzZW5hbWUocGFyZW50LmZpbGVuYW1lKTtcclxuICAgICAgICAgICAgICAgICAgICAgICAgaWYgKGJhc2VuYW1lLnN0YXJ0c1dpdGgoXCJAdHNpeF9cIikgJiYgcmVxdWVzdC5zdGFydHNXaXRoKFwiLi9cIikpIHtcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIG5vcm1hbGl6ZWRSZXF1ZXN0ID0gXCJAdHNpeC9cIiArIHJlcXVlc3Quc3Vic3RyaW5nKDIpO1xyXG4gICAgICAgICAgICAgICAgICAgICAgICB9IGVsc2UgaWYgKGJhc2VuYW1lLnN0YXJ0c1dpdGgoXCJAY29tbW9uX1wiKSAmJiByZXF1ZXN0LnN0YXJ0c1dpdGgoXCIuL1wiKSkge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgbm9ybWFsaXplZFJlcXVlc3QgPSBcIkBjb21tb24vXCIgKyByZXF1ZXN0LnN1YnN0cmluZygyKTtcclxuICAgICAgICAgICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gQ2FjaGVkIE1vZHVsZVxyXG4gICAgICAgIGlmIChtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF0pIHJldHVybiBtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF07XHJcblxyXG4gICAgICAgIC8vIFJlc29sdXNpIE1lbW9yeSBGcmFtZXdvcmsgKFZGUylcclxuICAgICAgICBsZXQgdmZzUGF0aCA9IG51bGw7XHJcbiAgICAgICAgaWYgKG5vcm1hbGl6ZWRSZXF1ZXN0LnN0YXJ0c1dpdGgoXCJAdHNpeC9cIikpIHtcclxuICAgICAgICAgICAgdmZzUGF0aCA9IFwiL2xpYi9cIiArIG5vcm1hbGl6ZWRSZXF1ZXN0LnN1YnN0cmluZyg2KSArIFwiLnRzXCI7XHJcbiAgICAgICAgfSBlbHNlIGlmIChub3JtYWxpemVkUmVxdWVzdC5zdGFydHNXaXRoKFwiQGNvbW1vbi9cIikpIHtcclxuICAgICAgICAgICAgdmZzUGF0aCA9IFwiL2xpYi9jb21tb24vXCIgKyBub3JtYWxpemVkUmVxdWVzdC5zdWJzdHJpbmcoOCkgKyBcIi50c1wiO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gTW9kdWwgcmVsYXRpZiBtaWxpayBwcm9ncmFtIChwZXRhIGRhcmkgYGNvbGxlY3RSZWxhdGl2ZU1vZHVsZXNgKS5cclxuICAgICAgICAvLyBJZC1ueWEgc3VkYWggdGFucGEgZWtzdGVuc2ksIGphZGkgZGljYXJpIGxhbmdzdW5nLlxyXG4gICAgICAgIGlmICghdmZzUGF0aCAmJiBwcm9ncmFtTW9kdWxlc1tub3JtYWxpemVkUmVxdWVzdF0pIHtcclxuICAgICAgICAgICAgY29uc3QgY29udGVudCA9IHByb2dyYW1Nb2R1bGVzW25vcm1hbGl6ZWRSZXF1ZXN0XTtcclxuICAgICAgICAgICAgY29uc3QgZHVtbXlGaWxlbmFtZSA9IHBhdGghLmpvaW4ocHJvY2Vzcy5jd2QoKSwgbm9ybWFsaXplZFJlcXVlc3QucmVwbGFjZSgvXFwvL2csIFwiX1wiKSArIFwiLmpzXCIpO1xyXG5cclxuICAgICAgICAgICAgY29uc3QgbmV3TW9kID0gbmV3IE1vZHVsZShkdW1teUZpbGVuYW1lLCBwYXJlbnQpO1xyXG4gICAgICAgICAgICBuZXdNb2QuZmlsZW5hbWUgPSBkdW1teUZpbGVuYW1lO1xyXG4gICAgICAgICAgICBuZXdNb2QucGF0aHMgPSBNb2R1bGUuX25vZGVNb2R1bGVQYXRocyhwcm9jZXNzLmN3ZCgpKTtcclxuXHJcbiAgICAgICAgICAgIC8vIERhZnRhcmthbiBTRUJFTFVNIF9jb21waWxlOiBtb2R1bCBpbmkgYmlzYSBtZS1yZXF1aXJlIGFuYWtueWEgc2FhdFxyXG4gICAgICAgICAgICAvLyBfY29tcGlsZSBiZXJqYWxhbi4gSWQtbnlhIHBhdGggVkZTIHN1cGF5YSBpbXBvcnQgcmVsYXRpZiBiZXJzYXJhbmdcclxuICAgICAgICAgICAgLy8gaWt1dCBiZW5hciAocmVzb2x2ZVJlbGF0aXZlTW9kdWxlSWQgbWVuYW5nYW5pIGJlbnR1ayBcIi9hL2JcIikuXHJcbiAgICAgICAgICAgIG1vZHVsZUlkQnlGaWxlW2R1bW15RmlsZW5hbWVdID0gbm9ybWFsaXplZFJlcXVlc3Q7XHJcbiAgICAgICAgICAgIChuZXdNb2QgYXMgYW55KS5fY29tcGlsZShjb250ZW50LCBkdW1teUZpbGVuYW1lKTtcclxuXHJcbiAgICAgICAgICAgIG1vZHVsZUNhY2hlW25vcm1hbGl6ZWRSZXF1ZXN0XSA9IG5ld01vZC5leHBvcnRzO1xyXG4gICAgICAgICAgICByZXR1cm4gbmV3TW9kLmV4cG9ydHM7XHJcbiAgICAgICAgfVxyXG5cclxuICAgICAgICBpZiAodmZzUGF0aCAmJiB2ZnNDYWNoZVt2ZnNQYXRoXSkge1xyXG4gICAgICAgICAgICBjb25zdCBjb250ZW50ID0gdmZzQ2FjaGVbdmZzUGF0aF07XHJcbiAgICAgICAgICAgIGNvbnN0IGR1bW15RmlsZW5hbWUgPSBwYXRoIS5qb2luKHByb2Nlc3MuY3dkKCksIG5vcm1hbGl6ZWRSZXF1ZXN0LnJlcGxhY2UoXCIvXCIsIFwiX1wiKSArIFwiLmpzXCIpO1xyXG5cclxuICAgICAgICAgICAgY29uc3QgbmV3TW9kID0gbmV3IE1vZHVsZShkdW1teUZpbGVuYW1lLCBwYXJlbnQpO1xyXG4gICAgICAgICAgICBuZXdNb2QuZmlsZW5hbWUgPSBkdW1teUZpbGVuYW1lO1xyXG4gICAgICAgICAgICBuZXdNb2QucGF0aHMgPSBNb2R1bGUuX25vZGVNb2R1bGVQYXRocyhwcm9jZXNzLmN3ZCgpKTtcclxuXHJcbiAgICAgICAgICAgIC8vIFBFTlRJTkc6IGRhZnRhcmthbiBTRUJFTFVNIF9jb21waWxlIFx1MjAxNCBpc2kgbW9kdWwgbWUtcmVxdWlyZSBhbmFrbnlhXHJcbiAgICAgICAgICAgIC8vIHNhYXQgX2NvbXBpbGUgYmVyamFsYW4sIGphZGkgcGV0YSBpbmkgaGFydXMgc3VkYWggdGVyaXNpLlxyXG4gICAgICAgICAgICBtb2R1bGVJZEJ5RmlsZVtkdW1teUZpbGVuYW1lXSA9IG5vcm1hbGl6ZWRSZXF1ZXN0O1xyXG5cclxuICAgICAgICAgICAgLy8gRnJhbWV3b3JrIG1vZHVsZXMgYXJlIG5vdyBwcmUtY29tcGlsZWQgaW4gS2VybmVsLlxyXG4gICAgICAgICAgICAvLyBEaXJlY3QgZXhlY3V0aW9uIGZvciBtYXhpbXVtIHBlcmZvcm1hbmNlLlxyXG4gICAgICAgICAgICAobmV3TW9kIGFzIGFueSkuX2NvbXBpbGUoY29udGVudCwgZHVtbXlGaWxlbmFtZSk7XHJcblxyXG4gICAgICAgICAgICBtb2R1bGVDYWNoZVtub3JtYWxpemVkUmVxdWVzdF0gPSBuZXdNb2QuZXhwb3J0cztcclxuICAgICAgICAgICAgcmV0dXJuIG5ld01vZC5leHBvcnRzO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgaWYgKHNhbmRib3hHYXRlKSB7XHJcbiAgICAgICAgICAgIGNvbnN0IGdhdGVkID0gc2FuZGJveEdhdGUocmVxdWVzdCwgcGFyZW50KTtcclxuICAgICAgICAgICAgaWYgKGdhdGVkKSByZXR1cm4gZ2F0ZWQuZXhwb3J0cztcclxuICAgICAgICB9XHJcbiAgICAgICAgcmV0dXJuIG9yaWdpbmFsTG9hZC5hcHBseSh0aGlzLCBhcmd1bWVudHMpO1xyXG4gICAgfTtcclxuXHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuaGlqYWNrUmVxdWlyZSA9IChpZDogc3RyaW5nKSA9PiB7XHJcbiAgICAgICAgaWYgKGhvc3RSZXF1aXJlKSByZXR1cm4gaG9zdFJlcXVpcmUoaWQpO1xyXG4gICAgICAgIHRocm93IG5ldyBFcnJvcihgUmVxdWlyZSBmYWlsZWQgZm9yICR7aWR9IChObyBob3N0IHJlcXVpcmUpYCk7XHJcbiAgICB9O1xyXG59XHJcblxyXG5jb25zdCBoaWphY2tSZXF1aXJlID0gKGlkOiBzdHJpbmcpID0+XHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuaGlqYWNrUmVxdWlyZSA/IChnbG9iYWwgYXMgYW55KS5oaWphY2tSZXF1aXJlKGlkKSA6IGhvc3RSZXF1aXJlID8gaG9zdFJlcXVpcmUoaWQpIDogbnVsbDtcclxuXHJcbmlmICh0eXBlb2YgcmVxdWlyZSAhPT0gXCJ1bmRlZmluZWRcIikge1xyXG4gICAgKGdsb2JhbCBhcyBhbnkpLnJlcXVpcmUgPSBoaWphY2tSZXF1aXJlO1xyXG59XHJcblxyXG4vKipcclxuICogTUVNT1JZIFNUQVQgUkVTUE9OREVSIFx1MjAxNCBqYWx1ciBmYWxsYmFjayBgcHMgLS1tZW1gIC8gYG1lbSAtLXBlci1wcm9jYFxyXG4gKlxyXG4gKiBLZXJuZWwgbGViaWggc3VrYSBtZW1iYWNhIGlzb2xhdGUgd29ya2VyIHNlbmRpcmkgbGV3YXRcclxuICogYHdvcmtlci5nZXRIZWFwU3RhdGlzdGljcygpYCwgVEFQSSBtZXRob2QgaXR1IGJhcnUgYWRhIGRpIE5vZGUgPj0gMjIuMTYuXHJcbiAqIERpIE5vZGUgbGFtYSBrZXJuZWwgbWVuZ2lyaW0gcGVzYW4gYHsgX190c2l4TWVtU3RhdFJlcXVlc3QgfWAgZGFuIG1lbnVuZ2d1XHJcbiAqIGJhbGFzYW47IHJlc3BvbmRlciBpbmkgeWFuZyBtZW5qYXdhYm55YS5cclxuICpcclxuICogS2VuYXBhIGRpIHNpbmkgKFdvcmtlckVudHJ5KSBkYW4gYnVrYW4gZGkgVXNlckxpYjogYm9vdGxvYWRlciBpbmkgU0VMQUxVXHJcbiAqIGphbGFuLCBiYWhrYW4gdW50dWsgYXBwIHlhbmcgZ2FnYWwgZGltdWF0IFx1MjAxNCBzZWRhbmdrYW4gVXNlckxpYiBiYXJ1IGhpZHVwXHJcbiAqIHNldGVsYWggYXBwIG1lbmctaW1wb3J0IGZyYW1ld29yay4gVGFucGEgaXR1LCBwcm9zZXMgYmVybWFzYWxhaCBqdXN0cnVcclxuICoga2VoaWxhbmdhbiBhbmdrYSBtZW1vcmlueWEuXHJcbiAqXHJcbiAqIGByc3NgIHNlbmdhamEgVElEQUsgZGlsYXBvcmthbjogZGkgZGFsYW0gd29ya2VyIG5pbGFpbnlhIHByb2Nlc3Mtd2lkZVxyXG4gKiAobWFpbiB0aHJlYWQgKyBzZW11YSB3b3JrZXIpLCBtZW55ZXNhdGthbiB1bnR1ayBhdHJpYnVzaSBwZXItcHJvc2VzLlxyXG4gKi9cclxuY29uc3QgdjhTdGF0cyA9IHR5cGVvZiByZXF1aXJlICE9PSBcInVuZGVmaW5lZFwiID8gcmVxdWlyZShcInY4XCIpIDogbnVsbDtcclxuXHJcbmlmIChwYXJlbnRQb3J0KSB7XHJcbiAgICBwYXJlbnRQb3J0Lm9uKFwibWVzc2FnZVwiLCAobXNnOiBhbnkpID0+IHtcclxuICAgICAgICBjb25zdCByZXF1ZXN0SWQgPSBtc2cgJiYgbXNnLl9fdHNpeE1lbVN0YXRSZXF1ZXN0O1xyXG4gICAgICAgIGlmICh0eXBlb2YgcmVxdWVzdElkICE9PSBcInN0cmluZ1wiKSByZXR1cm47XHJcblxyXG4gICAgICAgIC8vIEphbmdhbiBiaWFya2FuIGtlZ2FnYWxhbiBwZW1iYWNhYW4gbWVtYXRpa2FuIHByb3NlcyBcdTIwMTQgYmFsYXMgYXBhIGFkYW55YS5cclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICBjb25zdCBtID0gcHJvY2Vzcy5tZW1vcnlVc2FnZSgpO1xyXG4gICAgICAgICAgICBsZXQgaGVhcExpbWl0ID0gMDtcclxuICAgICAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgICAgIGhlYXBMaW1pdCA9IHY4U3RhdHMgPyB2OFN0YXRzLmdldEhlYXBTdGF0aXN0aWNzKCkuaGVhcF9zaXplX2xpbWl0IDogMDtcclxuICAgICAgICAgICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgICAgICAgICAgLyogdjggb3BzaW9uYWwgXHUyMDE0IDAgYmVyYXJ0aSB0aWRhayBkaWtldGFodWkgKi9cclxuICAgICAgICAgICAgfVxyXG5cclxuICAgICAgICAgICAgcGFyZW50UG9ydCEucG9zdE1lc3NhZ2Uoe1xyXG4gICAgICAgICAgICAgICAgX190c2l4TWVtU3RhdDogcmVxdWVzdElkLFxyXG4gICAgICAgICAgICAgICAgc3RhdHM6IHtcclxuICAgICAgICAgICAgICAgICAgICBoZWFwVXNlZDogbS5oZWFwVXNlZCxcclxuICAgICAgICAgICAgICAgICAgICBoZWFwVG90YWw6IG0uaGVhcFRvdGFsLFxyXG4gICAgICAgICAgICAgICAgICAgIGV4dGVybmFsOiBtLmV4dGVybmFsLFxyXG4gICAgICAgICAgICAgICAgICAgIGFycmF5QnVmZmVyczogbS5hcnJheUJ1ZmZlcnMsXHJcbiAgICAgICAgICAgICAgICAgICAgaGVhcExpbWl0LFxyXG4gICAgICAgICAgICAgICAgfSxcclxuICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgICAgICAvLyBCYWxhcyBudWxsIHN1cGF5YSBrZXJuZWwgdGlkYWsgbWVudW5nZ3Ugc2FtcGFpIHRpbWVvdXQuXHJcbiAgICAgICAgICAgIHBhcmVudFBvcnQhLnBvc3RNZXNzYWdlKHsgX190c2l4TWVtU3RhdDogcmVxdWVzdElkLCBzdGF0czogbnVsbCB9KTtcclxuICAgICAgICB9XHJcbiAgICB9KTtcclxufVxyXG5cclxucHJvY2Vzcy5vbihcInVuaGFuZGxlZFJlamVjdGlvblwiLCAocmVhc29uKSA9PiB7XHJcbiAgICBjb25zdCBtc2cgPSByZWFzb24gaW5zdGFuY2VvZiBFcnJvciA/IHJlYXNvbi5tZXNzYWdlIDogU3RyaW5nKHJlYXNvbik7XHJcbiAgICBjb25zb2xlLmVycm9yKFwiW1dvcmtlciBGYXRhbF0gVW5oYW5kbGVkIFJlamVjdGlvbjpcIiwgbXNnKTtcclxuICAgIHRyeVNlbmRFcnJvclRvUGFyZW50KG1zZyk7XHJcbiAgICByZWFsRXhpdCgxKTtcclxufSk7XHJcblxyXG5wcm9jZXNzLm9uKFwidW5jYXVnaHRFeGNlcHRpb25cIiwgKGVycikgPT4ge1xyXG4gICAgY29uc3QgbXNnID0gZXJyIGluc3RhbmNlb2YgRXJyb3IgPyBlcnIubWVzc2FnZSA6IFN0cmluZyhlcnIpO1xyXG4gICAgY29uc29sZS5lcnJvcihcIltXb3JrZXIgRmF0YWxdIFVuY2F1Z2h0IEV4Y2VwdGlvbjpcIiwgbXNnKTtcclxuICAgIHRyeVNlbmRFcnJvclRvUGFyZW50KG1zZyk7XHJcbiAgICByZWFsRXhpdCgxKTtcclxufSk7XHJcblxyXG4vLyBIZWxwZXI6IGNvYmEga2lyaW0gR1VJX1dJTkRPV19FUlJPUiBrZSBwYXJlbnQgKEFzdGVyYWNlYSkgc2ViZWx1bSBleGl0XHJcbmZ1bmN0aW9uIHRyeVNlbmRFcnJvclRvUGFyZW50KG1lc3NhZ2U6IHN0cmluZykge1xyXG4gICAgdHJ5IHtcclxuICAgICAgICBjb25zdCBsaWIgPSAoZ2xvYmFsIGFzIGFueSkuX3RzaXhMaWIgYXMgYW55O1xyXG4gICAgICAgIGlmIChsaWIgJiYgdHlwZW9mIGxpYi5nZXRQYXJlbnRQaWQgPT09IFwiZnVuY3Rpb25cIiAmJiB0eXBlb2YgbGliLnNoZWxsPy5zZW5kID09PSBcImZ1bmN0aW9uXCIpIHtcclxuICAgICAgICAgICAgbGliLmdldFBhcmVudFBpZCgpXHJcbiAgICAgICAgICAgICAgICAudGhlbigocGFyZW50UGlkOiBudW1iZXIpID0+IHtcclxuICAgICAgICAgICAgICAgICAgICBpZiAocGFyZW50UGlkKSB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGxpYi5zaGVsbC5zZW5kKHBhcmVudFBpZCwge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgdHlwZTogXCJHVUlfV0lORE9XX0VSUk9SXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB3aWQ6IFwiXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBwaWQ6IGxpYi5nZXRQaWQoKSxcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGZpbGU6IFwiXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBlcnJvcjogYFJ1bnRpbWUgRXJyb3I6ICR7bWVzc2FnZX1gLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgY29udGV4dDogXCJydW50aW1lXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB0aW1lc3RhbXA6IG5ldyBEYXRlKCkudG9JU09TdHJpbmcoKS5yZXBsYWNlKFwiVFwiLCBcIiBcIikuc3Vic3RyaW5nKDAsIDE5KSxcclxuICAgICAgICAgICAgICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgICAgICAgICAgfVxyXG4gICAgICAgICAgICAgICAgfSlcclxuICAgICAgICAgICAgICAgIC5jYXRjaCgoKSA9PiB7fSk7XHJcbiAgICAgICAgfVxyXG4gICAgfSBjYXRjaCAoXykge1xyXG4gICAgICAgIC8qIGlnbm9yZSAqL1xyXG4gICAgfVxyXG59XHJcblxyXG4vLyAtLS0gU0FOREJPWCAoU0VDLTA3LCBTRUMtMTIpIC0tLVxyXG4vL1xyXG4vLyBTZW11YSBrb2RlIGRpIGJlcmthcyBpbmkgU0VOR0FKQSB0aWRhayBkaXBpbmRhaCBrZSBtb2R1bCB0ZXJwaXNhaDogYmVya2FzXHJcbi8vIGJvb3Rsb2FkZXIgYmFydSB0aWRhayBha2FuIGRpc2FsaW4gb2xlaCBgYXBwbHktdXBkYXRlYCB2ZXJzaSBsYW1hIGRpIG5vZGVcclxuLy8geWFuZyBkaXBlcmJhcnVpIGxld2F0IFRQS0csIGRhbiBub2RlIGl0dSBnYWdhbCBib290LlxyXG5cclxuLyoqIE1vZHVsIHlhbmcgYm9sZWggZGlwYWthaSBzZW11YSBwcm9ncmFtOiB0YW5wYSBha3NlcyBrZSBob3N0LiAqL1xyXG5jb25zdCBTQUZFX01PRFVMRVMgPSBbXHJcbiAgICBcImFzc2VydFwiLFxyXG4gICAgXCJhc3NlcnQvc3RyaWN0XCIsXHJcbiAgICBcImJ1ZmZlclwiLFxyXG4gICAgXCJjcnlwdG9cIixcclxuICAgIFwiZXZlbnRzXCIsXHJcbiAgICBcInBhdGhcIixcclxuICAgIFwicGF0aC9wb3NpeFwiLFxyXG4gICAgXCJwYXRoL3dpbjMyXCIsXHJcbiAgICBcInB1bnljb2RlXCIsXHJcbiAgICBcInF1ZXJ5c3RyaW5nXCIsXHJcbiAgICBcInN0cmVhbVwiLFxyXG4gICAgXCJzdHJlYW0vY29uc3VtZXJzXCIsXHJcbiAgICBcInN0cmVhbS9wcm9taXNlc1wiLFxyXG4gICAgXCJzdHJpbmdfZGVjb2RlclwiLFxyXG4gICAgXCJ0aW1lcnNcIixcclxuICAgIFwidGltZXJzL3Byb21pc2VzXCIsXHJcbiAgICBcInVybFwiLFxyXG4gICAgXCJ1dGlsXCIsXHJcbiAgICBcInV0aWwvdHlwZXNcIixcclxuICAgIFwiemxpYlwiLFxyXG5dO1xyXG5cclxuLyoqIFBha2V0IG5wbSBtdXJuaSB5YW5nIGRpcGFrYWkgcHJvZ3JhbSBiaWFzYSAoYmNyeXB0anM6IGxvZ2luL3Bhc3N3ZC9zdWRvKS4gKi9cclxuY29uc3QgU0FGRV9QQUNLQUdFUyA9IFtcImJjcnlwdGpzXCIsIFwidXVpZFwiXTtcclxuXHJcbi8qKiBBbmdnb3RhIGBwcm9jZXNzYCB5YW5nIG1lbWJlcmkgamFsYW4ga2UgaG9zdDsgZGloYXB1cyB1bnR1ayBwcm9ncmFtIGJpYXNhLiAqL1xyXG5jb25zdCBQUk9DRVNTX0VTQ0FQRVMgPSBbXHJcbiAgICBcIl9kZWJ1Z0VuZFwiLFxyXG4gICAgXCJfZGVidWdQcm9jZXNzXCIsXHJcbiAgICBcIl9nZXRBY3RpdmVIYW5kbGVzXCIsXHJcbiAgICBcIl9nZXRBY3RpdmVSZXF1ZXN0c1wiLFxyXG4gICAgXCJfa2lsbFwiLFxyXG4gICAgXCJfbGlua2VkQmluZGluZ1wiLFxyXG4gICAgXCJhYm9ydFwiLFxyXG4gICAgXCJiaW5kaW5nXCIsXHJcbiAgICBcImNoZGlyXCIsXHJcbiAgICBcImRsb3BlblwiLFxyXG4gICAgXCJleGVjdmVcIixcclxuICAgIFwiZ2V0QnVpbHRpbk1vZHVsZVwiLFxyXG4gICAgXCJsb2FkRW52RmlsZVwiLFxyXG4gICAgXCJtYWluTW9kdWxlXCIsXHJcbiAgICBcInJlcG9ydFwiLFxyXG5dO1xyXG5cclxuLyoqIEFuZ2dvdGEgc3RhdGlzIGBNb2R1bGVgIHlhbmcgbWVtdWF0IGZpbGUgaG9zdCBhdGF1IG1lbWFzYW5nIGxvYWRlci4gKi9cclxuY29uc3QgTU9EVUxFX0VTQ0FQRVMgPSBbXCJlbmFibGVDb21waWxlQ2FjaGVcIiwgXCJmaW5kUGFja2FnZUpTT05cIiwgXCJyZWdpc3RlclwiLCBcInJlZ2lzdGVySG9va3NcIiwgXCJydW5NYWluXCJdO1xyXG5cclxuY29uc3QgdmlvbGF0aW9uID0gKG1vZDogdW5rbm93bikgPT5cclxuICAgIG5ldyBFcnJvcihgU2VjdXJpdHkgVmlvbGF0aW9uOiBNb2R1bGUgJyR7U3RyaW5nKG1vZCl9JyBpcyBub3QgYWxsb3dlZCBpbiB0aGUgVFNJWCBzYW5kYm94LmApO1xyXG5cclxuLyoqIEhhcHVzIHByb3BlcnRpIGRhbiBrdW5jaSBzdXBheWEgcHJvZ3JhbSB0aWRhayBiaXNhIG1lbWFzYW5nbnlhIGxhZ2kuICovXHJcbmNvbnN0IHNlYWxBd2F5ID0gKHRhcmdldDogYW55LCBuYW1lOiBzdHJpbmcpID0+IHtcclxuICAgIHRyeSB7XHJcbiAgICAgICAgT2JqZWN0LmRlZmluZVByb3BlcnR5KHRhcmdldCwgbmFtZSwgeyB2YWx1ZTogdW5kZWZpbmVkLCB3cml0YWJsZTogZmFsc2UsIGNvbmZpZ3VyYWJsZTogZmFsc2UgfSk7XHJcbiAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgLyogdGlkYWsgYWRhIC8gdGlkYWsgYmlzYSBkaXViYWggZGkgdmVyc2kgTm9kZSBpbmkgKi9cclxuICAgIH1cclxufTtcclxuXHJcbi8qKlxyXG4gKiByZXN0cmljdEhvc3RBUEkoKTogS3VuY2kgcGludHUga2UgaG9zdCBTRUJFTFVNIGJhcmlzIHBlcnRhbWEgcHJvZ3JhbSBqYWxhbi5cclxuICpcclxuICogUHJvZ3JhbSBiaWFzYSBoYW55YSBtZW5kYXBhdCBmcmFtZXdvcmssIG1vZHVsIHJlbGF0aWZueWEgc2VuZGlyaSwgZGFuIG1vZHVsIGRpXHJcbiAqIHRhYmVsIHlhbmcgZGltdWF0IGRpIHNpbmkuIFNldGVsYWggZGlrdW5jaSwgbG9hZGVyIGFzbGkgTm9kZSB0aWRhayBwZXJuYWhcclxuICogZGlwYW5nZ2lsIGxhZ2kgdW50dWsgcHJvZ3JhbSBpdHUsIGphZGkgbWVuZ3ViYWggYE1vZHVsZS5fcmVzb2x2ZUZpbGVuYW1lYCxcclxuICogcGFyZW50IHBhbHN1LCBhdGF1IHByb3RvdHlwZSBiYXdhYW4gdGlkYWsgbWVtYnVrYSBhcGEgcHVuLlxyXG4gKlxyXG4gKiBQcm9ncmFtIHRlcGVyY2F5YSAoa2VybmVsIHlhbmcgbWVtdXR1c2thbiwgYHNyYy9jb21tb24vVHJ1c3RlZFByb2dyYW1zLnRzYClcclxuICogbWVuZGFwYXQgdGFtYmFoYW4gbW9kdWwgZGkgZGFmdGFybnlhLlxyXG4gKlxyXG4gKiBJbmkgdGV0YXAgcGFnYXIgZGkgZGFsYW0gc2F0dSBpc29sYXRlIFY4LCBidWthbiBiYXRhcyBwcm9zZXMuXHJcbiAqL1xyXG5jb25zdCByZXN0cmljdEhvc3RBUEkgPSAoaG9zdE1vZHVsZXM6IHN0cmluZ1tdID0gW10pID0+IHtcclxuICAgIGlmICghTW9kdWxlKSByZXR1cm47XHJcbiAgICBjb25zdCBhbGxvd2VkID0gQXJyYXkuaXNBcnJheShob3N0TW9kdWxlcykgPyBob3N0TW9kdWxlcy5maWx0ZXIoKG0pID0+IHR5cGVvZiBtID09PSBcInN0cmluZ1wiKSA6IFtdO1xyXG4gICAgY29uc3QgaXNQcml2aWxlZ2VkID0gYWxsb3dlZC5sZW5ndGggPiAwO1xyXG5cclxuICAgIC8vIFRhYmVsIHRhbnBhIHByb3RvdHlwZTogaGFueWEgeWFuZyBkaW1hc3Vra2FuIGRpIHNpbmkgeWFuZyBiaXNhIGtlbHVhci5cclxuICAgIGNvbnN0IHRhYmxlOiBSZWNvcmQ8c3RyaW5nLCBhbnk+ID0gT2JqZWN0LmNyZWF0ZShudWxsKTtcclxuICAgIGNvbnN0IHByZWxvYWQgPSAobmFtZTogc3RyaW5nLCBpc0J1aWx0aW46IGJvb2xlYW4pID0+IHtcclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICB0YWJsZVtuYW1lXSA9IGhvc3RSZXF1aXJlIShuYW1lKTtcclxuICAgICAgICAgICAgaWYgKGlzQnVpbHRpbikgdGFibGVbXCJub2RlOlwiICsgbmFtZV0gPSB0YWJsZVtuYW1lXTtcclxuICAgICAgICB9IGNhdGNoIChfKSB7XHJcbiAgICAgICAgICAgIC8qIG1vZHVsIHRpZGFrIHRlcnBhc2FuZyBkaSBob3N0ICovXHJcbiAgICAgICAgfVxyXG4gICAgfTtcclxuXHJcbiAgICBjb25zdCBzYWZlQ3J5cHRvID0gaG9zdFJlcXVpcmUhKFwiY3J5cHRvXCIpO1xyXG4gICAgc2VhbEF3YXkoc2FmZUNyeXB0bywgXCJzZXRFbmdpbmVcIik7IC8vIG1lbXVhdCBwdXN0YWthIG5hdGl2ZVxyXG4gICAgZm9yIChjb25zdCBuYW1lIG9mIFNBRkVfTU9EVUxFUykgcHJlbG9hZChuYW1lLCB0cnVlKTtcclxuICAgIGZvciAoY29uc3QgbmFtZSBvZiBTQUZFX1BBQ0tBR0VTKSBwcmVsb2FkKG5hbWUsIGZhbHNlKTtcclxuICAgIGZvciAoY29uc3QgbmFtZSBvZiBhbGxvd2VkKSBwcmVsb2FkKG5hbWUucmVwbGFjZSgvXm5vZGU6LywgXCJcIiksIE1vZHVsZS5pc0J1aWx0aW4/LihuYW1lKSA9PT0gdHJ1ZSk7XHJcblxyXG4gICAgLy8gaW1wb3J0KCkgdGlkYWsgbGV3YXQgTW9kdWxlLl9sb2FkLCBqYWRpIGRpamFnYSBsZXdhdCBob29rIHJlc29sdmUuXHJcbiAgICBpZiAoIWlzUHJpdmlsZWdlZCkge1xyXG4gICAgICAgIGlmICh0eXBlb2YgTW9kdWxlLnJlZ2lzdGVySG9va3MgPT09IFwiZnVuY3Rpb25cIikge1xyXG4gICAgICAgICAgICBNb2R1bGUucmVnaXN0ZXJIb29rcyh7XHJcbiAgICAgICAgICAgICAgICByZXNvbHZlKHNwZWNpZmllcjogc3RyaW5nLCBjb250ZXh0OiBhbnksIG5leHRSZXNvbHZlOiBhbnkpIHtcclxuICAgICAgICAgICAgICAgICAgICBjb25zdCBjb25kaXRpb25zID0gY29udGV4dC5jb25kaXRpb25zO1xyXG4gICAgICAgICAgICAgICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY29uZGl0aW9ucy5sZW5ndGg7IGkrKykge1xyXG4gICAgICAgICAgICAgICAgICAgICAgICBpZiAoY29uZGl0aW9uc1tpXSA9PT0gXCJpbXBvcnRcIiAmJiB0YWJsZVtzcGVjaWZpZXJdID09PSB1bmRlZmluZWQpIHRocm93IHZpb2xhdGlvbihzcGVjaWZpZXIpO1xyXG4gICAgICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgICAgICAgICByZXR1cm4gbmV4dFJlc29sdmUoc3BlY2lmaWVyLCBjb250ZXh0KTtcclxuICAgICAgICAgICAgICAgIH0sXHJcbiAgICAgICAgICAgIH0pO1xyXG4gICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgIGNvbnNvbGUud2FybihcIltTYW5kYm94XSBOb2RlLmpzIDwgMjIuMTU6IGltcG9ydCgpIG9mIGhvc3QgbW9kdWxlcyBpcyBOT1QgYmxvY2tlZC4gUGxlYXNlIHVwZ3JhZGUgTm9kZS5qcy5cIik7XHJcbiAgICAgICAgfVxyXG4gICAgfVxyXG5cclxuICAgIHNhbmRib3hHYXRlID0gKHJlcXVlc3Q6IHN0cmluZywgcGFyZW50OiBhbnkpID0+IHtcclxuICAgICAgICBjb25zdCBmb3VuZCA9IHRhYmxlW3JlcXVlc3RdO1xyXG4gICAgICAgIGlmIChmb3VuZCAhPT0gdW5kZWZpbmVkKSByZXR1cm4geyBleHBvcnRzOiBmb3VuZCB9O1xyXG4gICAgICAgIC8vIFByb2dyYW0gdGVwZXJjYXlhOiBkZXBlbmRlbnNpIGludGVybmFsIG1vZHVsIHlhbmcgZGlpemlua2FuLlxyXG4gICAgICAgIGNvbnN0IGZyb21EZXBlbmRlbmN5ID1cclxuICAgICAgICAgICAgaXNQcml2aWxlZ2VkICYmIC9bXFxcXC9dbm9kZV9tb2R1bGVzW1xcXFwvXS8udGVzdChTdHJpbmcocGFyZW50Py5maWxlbmFtZSA/PyBcIlwiKSk7XHJcbiAgICAgICAgaWYgKGZyb21EZXBlbmRlbmN5KSByZXR1cm4gbnVsbDtcclxuICAgICAgICB0aHJvdyB2aW9sYXRpb24ocmVxdWVzdCk7XHJcbiAgICB9O1xyXG5cclxuICAgIC8vIFJlZmVyZW5zaSBob29rIGRpc2ltcGFuIHNla2FyYW5nOiBwcm9ncmFtIGJpc2EgbWVuaW1wYSBNb2R1bGUuX2xvYWQuXHJcbiAgICBjb25zdCBndWFyZGVkTG9hZCA9IChNb2R1bGUgYXMgYW55KS5fbG9hZDtcclxuICAgIChnbG9iYWwgYXMgYW55KS5yZXF1aXJlID0gKGlkOiBzdHJpbmcpID0+IGd1YXJkZWRMb2FkKGlkLCBudWxsLCBmYWxzZSk7XHJcbiAgICAoZ2xvYmFsIGFzIGFueSkuaGlqYWNrUmVxdWlyZSA9IChnbG9iYWwgYXMgYW55KS5yZXF1aXJlO1xyXG5cclxuICAgIGNvbnN0IHAgPSAoZ2xvYmFsIGFzIGFueSkucHJvY2VzcztcclxuICAgIHAuZXhpdCA9IGZvcmJpZGRlbjtcclxuICAgIHAua2lsbCA9IGZvcmJpZGRlbjtcclxuXHJcbiAgICBpZiAoIWlzUHJpdmlsZWdlZCkge1xyXG4gICAgICAgIGZvciAoY29uc3QgbmFtZSBvZiBQUk9DRVNTX0VTQ0FQRVMpIHNlYWxBd2F5KHAsIG5hbWUpO1xyXG4gICAgICAgIGZvciAoY29uc3QgbmFtZSBvZiBNT0RVTEVfRVNDQVBFUykgc2VhbEF3YXkoTW9kdWxlLCBuYW1lKTtcclxuICAgICAgICAvLyBDYWNoZSBtZW11YXQgZXhwb3J0cyBtb2R1bCBob3N0OyBfZXh0ZW5zaW9ucyBtZW1iYWNhIGZpbGUgaG9zdC5cclxuICAgICAgICBmb3IgKGNvbnN0IGtleSBvZiBPYmplY3Qua2V5cyhNb2R1bGUuX2NhY2hlKSkgZGVsZXRlIE1vZHVsZS5fY2FjaGVba2V5XTtcclxuICAgICAgICBmb3IgKGNvbnN0IGtleSBvZiBPYmplY3Qua2V5cyhNb2R1bGUuX2V4dGVuc2lvbnMpKSBkZWxldGUgTW9kdWxlLl9leHRlbnNpb25zW2tleV07XHJcbiAgICB9XHJcbn07XHJcblxyXG5jb25zdCBmb3JiaWRkZW4gPSAoKTogbmV2ZXIgPT4ge1xyXG4gICAgdGhyb3cgbmV3IEVycm9yKFwiU2VjdXJpdHkgVmlvbGF0aW9uOiBEaXJlY3QgSG9zdCBBUEkgYWNjZXNzIGlzIGZvcmJpZGRlbiBpbiBUU0lYIFNhbmRib3guXCIpO1xyXG59O1xyXG5cclxuLyoqXHJcbiAqIGVtaXRXb3JrZXJFcnJvcigpOiBDZXRhayBwZXNhbiBlcnJvciBsb2FkLXBhdGggYXBsaWthc2kga2UgVFRZIChTVERPVVQpLFxyXG4gKiBzZWhpbmdnYSB0ZXJsaWhhdCBqdWdhIGRpIHBpeGVsdGVybSAvIGtvbnNvbCBUVFkgKGJ1a2FuIGN1bWEgaG9zdCBzdGRlcnIpLlxyXG4gKiBGaXJlLWFuZC1mb3JnZXQgKHRpZGFrIGRpLWF3YWl0KSBzdXBheWEgdGlkYWsgbWVuZ3ViYWggYWx1ciBtYWluKCk7IGZhbGxiYWNrXHJcbiAqIGtlIGNvbnNvbGUuZXJyb3IgKGhvc3Qgc3RkZXJyKSBiaWxhIHByaW50IGtlIFRUWSBnYWdhbC5cclxuICovXHJcbmZ1bmN0aW9uIGVtaXRXb3JrZXJFcnJvcihsaWI6IGFueSwgcGlkOiBudW1iZXIsIG1lc3NhZ2U6IHN0cmluZykge1xyXG4gICAgdHJ5IHtcclxuICAgICAgICBpZiAobGliICYmIGxpYi5zdGQgJiYgdHlwZW9mIGxpYi5zdGQucHJpbnQgPT09IFwiZnVuY3Rpb25cIikge1xyXG4gICAgICAgICAgICB2b2lkIGxpYi5zdGQucHJpbnQoYFxceDFiWzMxbVtXb3JrZXIgJHtwaWR9XVxceDFiWzBtICR7bWVzc2FnZX1cXG5gKS5jYXRjaCgoKSA9PiB7XHJcbiAgICAgICAgICAgICAgICBjb25zb2xlLmVycm9yKGBbV29ya2VyICR7cGlkfV0gJHttZXNzYWdlfWApO1xyXG4gICAgICAgICAgICB9KTtcclxuICAgICAgICAgICAgcmV0dXJuO1xyXG4gICAgICAgIH1cclxuICAgIH0gY2F0Y2ggKF8pIHtcclxuICAgICAgICAvLyBmYWxsYmFjayBrZSBjb25zb2xlLmVycm9yIGRpIGJhd2FoXHJcbiAgICB9XHJcbiAgICBjb25zb2xlLmVycm9yKGBbV29ya2VyICR7cGlkfV0gJHttZXNzYWdlfWApO1xyXG59XHJcblxyXG4vKipcclxuICogbm90aWZ5TG9hZEVycm9yKCk6IEtpcmltIEdVSV9XSU5ET1dfRVJST1Iga2UgcGFyZW50ICYgV2luZG93IE1hbmFnZXIgKEFzdGVyYWNlYSlcclxuICogc3VwYXlhIGVycm9yIGdhZ2FsLWxvYWQgYXBsaWthc2kganVnYSB0YW1waWwgc2ViYWdhaSBwb3B1cCBkaSBkZXNrdG9wIFx1MjAxNCB0ZXJtYXN1a1xyXG4gKiBzYWF0IGFwcCBkaWphbGFua2FuIGRhcmkgZmlsZS1jcnVpc2VyL3Rlcm1pbmFsIChmb3JlaWduIGFwcCkuIFBvbGFueWEgc2FtYSBkZW5nYW5cclxuICogbm90aWZ5UGFyZW50V2luZG93RXZlbnQoKSBkaSBFbWVyYWxkOiBraXJpbSBrZSBwYXJlbnQgZHVsdSwgbGFsdSBrZSBXTSB2aWFcclxuICogUElEIGZpbGUgKGAvdmFyL3J1bi9hc3RlcmFjZWEvd20tcGlkYCkuIEZpcmUtYW5kLWZvcmdldDsga2VnYWdhbGFuIHBlbmdpcmltYW5cclxuICogdGlkYWsgZmF0YWwuXHJcbiAqL1xyXG5hc3luYyBmdW5jdGlvbiBub3RpZnlMb2FkRXJyb3IobGliOiBhbnksIHBpZDogbnVtYmVyLCBhcHBOYW1lOiBzdHJpbmcsIG1lc3NhZ2U6IHN0cmluZykge1xyXG4gICAgdHJ5IHtcclxuICAgICAgICBjb25zdCB0aW1lc3RhbXAgPSBuZXcgRGF0ZSgpLnRvSVNPU3RyaW5nKCkucmVwbGFjZShcIlRcIiwgXCIgXCIpLnN1YnN0cmluZygwLCAxOSk7XHJcbiAgICAgICAgY29uc3QgcGF5bG9hZCA9IHtcclxuICAgICAgICAgICAgdHlwZTogXCJHVUlfV0lORE9XX0VSUk9SXCIsXHJcbiAgICAgICAgICAgIHdpZDogXCJcIixcclxuICAgICAgICAgICAgcGlkLFxyXG4gICAgICAgICAgICBmaWxlOiBhcHBOYW1lLFxyXG4gICAgICAgICAgICBlcnJvcjogbWVzc2FnZSxcclxuICAgICAgICAgICAgY29udGV4dDogXCJsb2FkXCIsXHJcbiAgICAgICAgICAgIHRpbWVzdGFtcCxcclxuICAgICAgICB9O1xyXG5cclxuICAgICAgICAvLyAxLiBLaXJpbSBrZSBwYXJlbnQgcHJvY2VzcyAoYmlzYSBXTSBiaWxhIGFwcCBkaS1sYXVuY2ggZGFyaSBsYXVuY2hlcilcclxuICAgICAgICBjb25zdCBwYXJlbnRQaWQgPSBhd2FpdCBsaWIuZ2V0UGFyZW50UGlkKCk7XHJcbiAgICAgICAgaWYgKHBhcmVudFBpZCkge1xyXG4gICAgICAgICAgICBhd2FpdCBsaWIuc2hlbGwuc2VuZChwYXJlbnRQaWQsIHBheWxvYWQpO1xyXG4gICAgICAgIH1cclxuXHJcbiAgICAgICAgLy8gMi4gS2lyaW0ganVnYSBrZSBBc3RlcmFjZWEgV00gXHUyMDE0IHVudHVrIGFwcCB5YW5nIGRpLXJ1biB2aWFcclxuICAgICAgICAvLyAgICBmaWxlLWNydWlzZXIvdGVybWluYWwgKGZvcmVpZ24gYXBwKS4gQmFjYSBQSUQgV00gZGFyaSB3bS1waWQgZmlsZS5cclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICBjb25zdCB3bVBpZFJhdyA9IGF3YWl0IGxpYi5mcy5yZWFkRmlsZShXTV9QSURfRklMRSk7XHJcbiAgICAgICAgICAgIGlmICh3bVBpZFJhdykge1xyXG4gICAgICAgICAgICAgICAgY29uc3Qgd21QaWQgPSBwYXJzZUludChTdHJpbmcod21QaWRSYXcpLnRyaW0oKSk7XHJcbiAgICAgICAgICAgICAgICBjb25zdCBteVBpZCA9IGxpYi5nZXRQaWQoKTtcclxuICAgICAgICAgICAgICAgIGlmICh3bVBpZCAmJiB3bVBpZCAhPT0gbXlQaWQgJiYgd21QaWQgIT09IHBhcmVudFBpZCkge1xyXG4gICAgICAgICAgICAgICAgICAgIGF3YWl0IGxpYi5zaGVsbC5zZW5kKHdtUGlkLCBwYXlsb2FkKTtcclxuICAgICAgICAgICAgICAgIH1cclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH0gY2F0Y2ggKF8pIHtcclxuICAgICAgICAgICAgLy8gQXN0ZXJhY2VhIHRpZGFrIGJlcmphbGFuIFx1MjAxNCBuby1vcFxyXG4gICAgICAgIH1cclxuICAgIH0gY2F0Y2ggKF8pIHtcclxuICAgICAgICAvLyBOb3RpZmlrYXNpIGdhZ2FsIFx1MjAxNCBub24tZmF0YWxcclxuICAgIH1cclxufVxyXG5cclxuYXN5bmMgZnVuY3Rpb24gbWFpbigpIHtcclxuICAgIGNvbnN0IGRhdGEgPSB3b3JrZXJEYXRhIGFzIFdvcmtlckluaXREYXRhO1xyXG4gICAgY29uc3QgeyBwaWQsIGFwcE5hbWUsIGFyZ3MsIGFwcFBhdGggfSA9IGRhdGE7XHJcblxyXG4gICAgLy8gTG9hZCBVc2VyTGliIGRpbmFtaXMgZGFyaSBWRlMgQ2FjaGUgKE1lbW9yeSBFeGVjdXRpb24pXHJcbiAgICBjb25zdCBVc2VyTGliTW9kID0gaGlqYWNrUmVxdWlyZShcIkB0c2l4L1VzZXJMaWJcIik7XHJcbiAgICBjb25zdCBVc2VyTGliQ2xhc3MgPSBVc2VyTGliTW9kLlVzZXJMaWI7XHJcblxyXG4gICAgaWYgKCFVc2VyTGliQ2xhc3MpIHtcclxuICAgICAgICBjb25zb2xlLmVycm9yKGBbV29ya2VyICR7cGlkfV0gQ1JJVElDQUwgRVJST1I6IEZhaWxlZCB0byBsb2FkIFVzZXJMaWIgZnJvbSBWRlMgTWVtb3J5IENhY2hlIWApO1xyXG4gICAgICAgIHJlYWxFeGl0KDEpO1xyXG4gICAgfVxyXG5cclxuICAgIGNvbnN0IGxpYiA9IG5ldyBVc2VyTGliQ2xhc3MocGlkKTtcclxuICAgIChnbG9iYWwgYXMgYW55KS5fdHNpeExpYiA9IGxpYjsgLy8gUmVnaXN0ZXIgZm9yIGV4cGxpY2l0IGltcG9ydHMgKHYyLjEpXHJcblxyXG4gICAgLy8gSlMtRGlyZWN0IHBhdGggc2hvdWxkIE5PVCBoYXZlIC1yIGluIGV4ZWNBcmd2XHJcbiAgICBjb25zdCBpc0pzRGlyZWN0ID0gIXByb2Nlc3MuZXhlY0FyZ3Yuc29tZSgoYXJnKSA9PiBhcmcuaW5jbHVkZXMoXCItclwiKSk7XHJcblxyXG4gICAgLy8gMi4gQ2FyaSBhcGxpa2FzaW55YVxyXG4gICAgY29uc3QgdGFyZ2V0S2V5ID0gYXBwTmFtZS50cmltKCk7XHJcbiAgICBsZXQgQXBwQ2xhc3M6IGFueSA9IG51bGw7XHJcbiAgICBsZXQgZmluYWxBcHBQYXRoID0gYXBwUGF0aDtcclxuICAgIC8vIFJlYXNvbiB0aGUgbG9hZCBmYWlsZWQgKHRyYW5zcGlsZS9leGVjdXRpb24pIFx1MjAxNCB1c2VkIGZvciBhIG1vcmUgaG9uZXN0XHJcbiAgICAvLyBmaW5hbCBtZXNzYWdlIGluc3RlYWQgb2YgdGhlIG1pc2xlYWRpbmcgXCJBcHBsaWNhdGlvbiBub3QgZm91bmRcIi5cclxuICAgIGxldCBsb2FkRmFpbHVyZTogc3RyaW5nIHwgbnVsbCA9IG51bGw7XHJcbiAgICAvLyBEZXRhaWwgZXJyb3IgYXNsaW55YSAocGVzYW4gZXNidWlsZC9ydW50aW1lKSBcdTIwMTQgZGlwYWthaSB1bnR1ayBwb3B1cCBkZXNrdG9wXHJcbiAgICAvLyBiaWFyIHNwZXNpZmlrLCBidWthbiBzZWthZGFyIGthdGVnb3JpIFwidHJhbnNwaWxlIGZhaWxlZFwiLlxyXG4gICAgbGV0IGxvYWRFcnJvckRldGFpbDogc3RyaW5nIHwgbnVsbCA9IG51bGw7XHJcblxyXG4gICAgLy8gLS0tIFNUUkFURUdJIEJBUlU6IERpcmVjdCBNZW1vcnkgRXhlY3V0aW9uIChUYW5wYSAudmZzX2NhY2hlKSAtLS1cclxuICAgIGlmICghZmluYWxBcHBQYXRoICYmIChkYXRhIGFzIGFueSkuYXBwQ29udGVudCAmJiBNb2R1bGUpIHtcclxuICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICBsZXQgY29udGVudCA9IChkYXRhIGFzIGFueSkuYXBwQ29udGVudDtcclxuICAgICAgICAgICAgY29uc3QgaXNUeXBlU2NyaXB0ID0gIShhcHBQYXRoIHx8IGFwcE5hbWUgfHwgXCJcIikudG9Mb3dlckNhc2UoKS5lbmRzV2l0aChcIi5qc1wiKTtcclxuICAgICAgICAgICAgLy8gTW9kdWxlIGZpbGVuYW1lIEhBUlVTIHBoeXNpY2FsIHBhdGggdW50dWsgcmVxdWlyZSgpIG5lbXUgbm9kZV9tb2R1bGVzXHJcbiAgICAgICAgICAgIGNvbnN0IG1vZHVsZUZpbGVuYW1lID0gcGF0aCEuam9pbihwcm9jZXNzLmN3ZCgpLCBhcHBOYW1lICsgXCIuanNcIik7XHJcbiAgICAgICAgICAgIC8vIFN0YWNrIGZpbGVuYW1lID0gQktGUyBwYXRoIGJpYXIgc3RhY2sgdHJhY2UgYmVuZXIgKC9vcHQvdGVzdC9ndWktdGVzdC5qcylcclxuICAgICAgICAgICAgLy8gc3RhY2tCa2ZzUGF0aCA9IEJLRlMgcGF0aCB1bnR1ayBzdGFjayB0cmFjZSAoL29wdC90ZXN0L2d1aS10ZXN0LmpzKVxyXG4gICAgICAgICAgICBjb25zdCBzdGFja0JrZnNQYXRoID0gKGRhdGEgYXMgYW55KS5zdGFja0JrZnNQYXRoO1xyXG4gICAgICAgICAgICBjb25zdCBzdGFja0ZpbGVuYW1lID0gc3RhY2tCa2ZzUGF0aCA/IHN0YWNrQmtmc1BhdGgucmVwbGFjZSgvXFwudHMkLywgXCIuanNcIikgOiBtb2R1bGVGaWxlbmFtZTtcclxuICAgICAgICAgICAgLy8gc291cmNlZmlsZSB1bnR1ayBlc2J1aWxkIHNvdXJjZW1hcCBcdTIwMTQgY3VrdXAgbmFtYSBmaWxlIGFqYSAodGFucGEgcGF0aClcclxuICAgICAgICAgICAgY29uc3Qgc291cmNlRmlsZU5hbWUgPSAoc3RhY2tCa2ZzUGF0aCB8fCBtb2R1bGVGaWxlbmFtZSkuc3BsaXQoL1tcXFxcL10vKS5wb3AoKSEucmVwbGFjZSgvXFwuanMkLywgXCIudHNcIik7XHJcblxyXG4gICAgICAgICAgICAvLyAtLS0gTU9EVUwgUkVMQVRJRiBQUk9HUkFNICguL3gsIC4uL3kpIC0tLVxyXG4gICAgICAgICAgICAvL1xyXG4gICAgICAgICAgICAvLyBEaWt1bXB1bGthbiBTRUtBUkFORyAobWFpbigpIGFzeW5jKSBrYXJlbmEgYE1vZHVsZS5fbG9hZGAgc2lua3JvblxyXG4gICAgICAgICAgICAvLyBzZWRhbmdrYW4gYmFjYSBWRlMgbGV3YXQgc3lzY2FsbCBhc2lua3JvbjogaG9vayByZXF1aXJlIHRpZGFrIG11bmdraW5cclxuICAgICAgICAgICAgLy8gbWVtYmFjYSBmaWxlIHNlbmRpcmkuIFRhbnBhIGxhbmdrYWggaW5pLCBgcmVxdWlyZShcIi4vVHBrZ1Byb3RvY29sXCIpYFxyXG4gICAgICAgICAgICAvLyBtZW5jYXJpIGZpbGUgaXR1IGRpIEhPU1QgZmlsZXN5c3RlbSBkYW4gZ2FnYWwuXHJcbiAgICAgICAgICAgIGlmIChzdGFja0JrZnNQYXRoKSB7XHJcbiAgICAgICAgICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IGVzYnVpbGRNb2QgPSBob3N0UmVxdWlyZSEoXCJlc2J1aWxkXCIpO1xyXG4gICAgICAgICAgICAgICAgICAgIHByb2dyYW1Nb2R1bGVzID0gYXdhaXQgY29sbGVjdFJlbGF0aXZlTW9kdWxlcyh7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGVudHJ5SWQ6IHN0YWNrQmtmc1BhdGgucmVwbGFjZSgvXFwuKHRzfGpzKSQvaSwgXCJcIiksXHJcbiAgICAgICAgICAgICAgICAgICAgICAgIHNvdXJjZTogY29udGVudCxcclxuICAgICAgICAgICAgICAgICAgICAgICAgLy8gSXNpIFZGUyA9IEJZVEU7IG1vZHVsIHJlbGF0aWYgZGlrb21waWxhc2kgc2ViYWdhaSBURUtTLlxyXG4gICAgICAgICAgICAgICAgICAgICAgICByZWFkRmlsZTogYXN5bmMgKHZmc1BhdGg6IHN0cmluZykgPT4gdmZzQnl0ZXNUb1V0ZjgoYXdhaXQgbGliLmZzLnJlYWRGaWxlKHZmc1BhdGgpKSxcclxuICAgICAgICAgICAgICAgICAgICAgICAgdHJhbnNwaWxlOiAoc3JjOiBzdHJpbmcsIG1vZHVsZUlkOiBzdHJpbmcpID0+XHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBlc2J1aWxkTW9kLnRyYW5zZm9ybVN5bmMoc3JjLCB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgbG9hZGVyOiBcInRzXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgZm9ybWF0OiBcImNqc1wiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIHRhcmdldDogXCJub2RlMThcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBzb3VyY2VtYXA6IFwiaW5saW5lXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgc291cmNlZmlsZTogbW9kdWxlSWQuc3BsaXQoXCIvXCIpLnBvcCgpICsgXCIudHNcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIH0pLmNvZGUsXHJcbiAgICAgICAgICAgICAgICAgICAgfSk7XHJcbiAgICAgICAgICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcclxuICAgICAgICAgICAgICAgICAgICAvLyBOb24tZmF0YWw6IGltcG9ydCByZWxhdGlmIGFrYW4gZ2FnYWwgZGVuZ2FuIHBlc2FuIE5vZGUgYmlhc2EuXHJcbiAgICAgICAgICAgICAgICAgICAgY29uc29sZS5lcnJvcihgW1dvcmtlciAke3BpZH1dIExvY2FsIG1vZHVsZSBzY2FuIGZhaWxlZDogJHtlLm1lc3NhZ2V9YCk7XHJcbiAgICAgICAgICAgICAgICB9XHJcbiAgICAgICAgICAgIH1cclxuXHJcbiAgICAgICAgICAgIC8vIEppa2EgY29udGVudCBhZGFsYWggVHlwZVNjcmlwdCwgdHJhbnNwaWxlIGR1bHUga2UgSmF2YVNjcmlwdFxyXG4gICAgICAgICAgICBpZiAoaXNUeXBlU2NyaXB0KSB7XHJcbiAgICAgICAgICAgICAgICB0cnkge1xyXG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IGVzYnVpbGQgPSBob3N0UmVxdWlyZSEoXCJlc2J1aWxkXCIpO1xyXG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IHJlc3VsdCA9IGVzYnVpbGQudHJhbnNmb3JtU3luYyhjb250ZW50LCB7XHJcbiAgICAgICAgICAgICAgICAgICAgICAgIGxvYWRlcjogXCJ0c1wiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICBmb3JtYXQ6IFwiY2pzXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgICAgIHRhcmdldDogXCJub2RlMThcIixcclxuICAgICAgICAgICAgICAgICAgICAgICAgc291cmNlbWFwOiBcImlubGluZVwiLFxyXG4gICAgICAgICAgICAgICAgICAgICAgICBzb3VyY2VmaWxlOiBzb3VyY2VGaWxlTmFtZSxcclxuICAgICAgICAgICAgICAgICAgICB9KTtcclxuICAgICAgICAgICAgICAgICAgICBjb250ZW50ID0gcmVzdWx0LmNvZGU7XHJcbiAgICAgICAgICAgICAgICB9IGNhdGNoICh0cmFuc3BpbGVFcnI6IGFueSkge1xyXG4gICAgICAgICAgICAgICAgICAgIGxvYWRGYWlsdXJlID0gXCJ0cmFuc3BpbGUgZmFpbGVkXCI7XHJcbiAgICAgICAgICAgICAgICAgICAgbG9hZEVycm9yRGV0YWlsID0gYFRTIFRyYW5zcGlsZSBFcnJvcjogJHt0cmFuc3BpbGVFcnIubWVzc2FnZX1gO1xyXG4gICAgICAgICAgICAgICAgICAgIGVtaXRXb3JrZXJFcnJvcihsaWIsIHBpZCwgYFRTIFRyYW5zcGlsZSBFcnJvcjogJHt0cmFuc3BpbGVFcnIubWVzc2FnZX1gKTtcclxuICAgICAgICAgICAgICAgICAgICB0aHJvdyB0cmFuc3BpbGVFcnI7XHJcbiAgICAgICAgICAgICAgICB9XHJcbiAgICAgICAgICAgIH1cclxuXHJcbiAgICAgICAgICAgIC8vIEt1bmNpIFNFQkVMVU0gX2NvbXBpbGU6IGtvZGUgdG9wLWxldmVsIHByb2dyYW0gaWt1dCBqYWxhbiBkaSBzYW5hLlxyXG4gICAgICAgICAgICByZXN0cmljdEhvc3RBUEkoZGF0YS5ob3N0TW9kdWxlcyk7XHJcblxyXG4gICAgICAgICAgICAvLyBDcmVhdGUgYSBuZXcgbW9kdWxlIGluc3RhbmNlIHdpdGggcGh5c2ljYWwgcGF0aCAoZm9yIG5vZGVfbW9kdWxlcyByZXNvbHV0aW9uKVxyXG4gICAgICAgICAgICBjb25zdCBhcHBNb2R1bGUgPSBuZXcgTW9kdWxlKG1vZHVsZUZpbGVuYW1lLCBtb2R1bGUucGFyZW50KTtcclxuICAgICAgICAgICAgYXBwTW9kdWxlLmZpbGVuYW1lID0gc3RhY2tGaWxlbmFtZTsgLy8gX19maWxlbmFtZSBzaG93cyBCS0ZTIHBhdGhcclxuICAgICAgICAgICAgYXBwTW9kdWxlLnBhdGhzID0gTW9kdWxlLl9ub2RlTW9kdWxlUGF0aHMocGF0aCEuZGlybmFtZShtb2R1bGVGaWxlbmFtZSkpO1xyXG5cclxuICAgICAgICAgICAgLy8gX2NvbXBpbGUgZGVuZ2FuIHN0YWNrRmlsZW5hbWUgYWdhciBzdGFjayB0cmFjZSBudW5qdWsgQktGUyBwYXRoXHJcbiAgICAgICAgICAgIChhcHBNb2R1bGUgYXMgYW55KS5fY29tcGlsZShjb250ZW50LCBzdGFja0ZpbGVuYW1lKTtcclxuXHJcbiAgICAgICAgICAgIEFwcENsYXNzID1cclxuICAgICAgICAgICAgICAgIGFwcE1vZHVsZS5leHBvcnRzLm1haW4gfHwgYXBwTW9kdWxlLmV4cG9ydHMuTWFpbiB8fCBhcHBNb2R1bGUuZXhwb3J0cy5kZWZhdWx0IHx8IGFwcE1vZHVsZS5leHBvcnRzO1xyXG5cclxuICAgICAgICAgICAgLy8gSmlrYSBtYXNpaCBiZWx1bSBrZXRlbXUgKGUuZy4gZXhwb3J0IGNsYXNzIGJ1a2FuIGRlZmF1bHQvbWFpbilcclxuICAgICAgICAgICAgaWYgKHR5cGVvZiBBcHBDbGFzcyAhPT0gXCJmdW5jdGlvblwiKSB7XHJcbiAgICAgICAgICAgICAgICBjb25zdCBlbnRyaWVzID0gT2JqZWN0LmVudHJpZXMoYXBwTW9kdWxlLmV4cG9ydHMpO1xyXG4gICAgICAgICAgICAgICAgY29uc3QgZm91bmQgPSBlbnRyaWVzLmZpbmQoKFtfLCB2YWxdOiBbc3RyaW5nLCBhbnldKSA9PiB0eXBlb2YgdmFsID09PSBcImZ1bmN0aW9uXCIpO1xyXG4gICAgICAgICAgICAgICAgaWYgKGZvdW5kKSBBcHBDbGFzcyA9IGZvdW5kWzFdO1xyXG4gICAgICAgICAgICB9XHJcblxyXG4gICAgICAgICAgICBpZiAoQXBwQ2xhc3MpIHtcclxuICAgICAgICAgICAgICAgIC8vIGNvbnNvbGUubG9nKGBbV29ya2VyICR7cGlkfV0gRGlyZWN0IE1lbW9yeSBFeGVjdXRpb24gc3VjY2VzcyBmb3IgJHthcHBOYW1lfWApO1xyXG4gICAgICAgICAgICB9XHJcbiAgICAgICAgfSBjYXRjaCAoZXJyOiBhbnkpIHtcclxuICAgICAgICAgICAgaWYgKCFsb2FkRmFpbHVyZSkgbG9hZEZhaWx1cmUgPSBcImRpcmVjdCBleGVjdXRpb24gZmFpbGVkXCI7XHJcbiAgICAgICAgICAgIGlmICghbG9hZEVycm9yRGV0YWlsKSBsb2FkRXJyb3JEZXRhaWwgPSBgRGlyZWN0IEV4ZWN1dGlvbiBFcnJvcjogJHtlcnIubWVzc2FnZX1gO1xyXG4gICAgICAgICAgICBlbWl0V29ya2VyRXJyb3IobGliLCBwaWQsIGBEaXJlY3QgRXhlY3V0aW9uIEVycm9yOiAke2Vyci5tZXNzYWdlfWApO1xyXG4gICAgICAgIH1cclxuICAgIH1cclxuXHJcbiAgICBpZiAoZmluYWxBcHBQYXRoICYmIGhvc3RSZXF1aXJlKSB7XHJcbiAgICAgICAgLy8gU1RSQVRFR0kgQkFSVTogRHluYW1pYyBMb2FkaW5nIGRhcmkgRmlsZSBGaXNpayAoTGludXgtbGlrZSlcclxuICAgICAgICAvLyBTVFJBVEVHSTogRHluYW1pYyBMb2FkaW5nIGRhcmkgRmlsZSBGaXNpayAoSnVqdXIgUGFrZSAudHMpXHJcbiAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgY29uc3QgbW9kdWxlID0gaG9zdFJlcXVpcmUoZmluYWxBcHBQYXRoKTtcclxuICAgICAgICAgICAgY29uc3QgZW50cmllcyA9IE9iamVjdC5lbnRyaWVzKG1vZHVsZSk7XHJcblxyXG4gICAgICAgICAgICAvLyBbREVCVUddIENoZWNrIHdoYXQgd2UgZm91bmRcclxuICAgICAgICAgICAgLy8gY29uc29sZS5sb2coYFtXb3JrZXIgJHtwaWR9XSBMb2FkZWQgbW9kdWxlIGZvciAke2FwcE5hbWV9LiBLZXlzOiAke09iamVjdC5rZXlzKG1vZHVsZSkuam9pbihcIiwgXCIpfWApO1xyXG5cclxuICAgICAgICAgICAgLy8gU1RSQVRFR0kgU1RBTkRBUjogQ2FyaSBleHBvcnQgYmVybmFtYSAnbWFpbidcclxuICAgICAgICAgICAgaWYgKG1vZHVsZS5tYWluKSB7XHJcbiAgICAgICAgICAgICAgICBBcHBDbGFzcyA9IG1vZHVsZS5tYWluO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKG1vZHVsZS5NYWluKSB7XHJcbiAgICAgICAgICAgICAgICBBcHBDbGFzcyA9IG1vZHVsZS5NYWluO1xyXG4gICAgICAgICAgICB9IGVsc2UgaWYgKG1vZHVsZS5kZWZhdWx0KSB7XHJcbiAgICAgICAgICAgICAgICBBcHBDbGFzcyA9IG1vZHVsZS5kZWZhdWx0O1xyXG4gICAgICAgICAgICB9IGVsc2Uge1xyXG4gICAgICAgICAgICAgICAgLy8gRmFsbGJhY2s6IEFtYmlsIGV4cG9ydCBwZXJ0YW1hIHlhbmcgYmVydXBhIGNsYXNzL2Z1bmN0aW9uXHJcbiAgICAgICAgICAgICAgICBjb25zdCBmb3VuZCA9IGVudHJpZXMuZmluZCgoW18sIHZhbF06IFtzdHJpbmcsIGFueV0pID0+IHR5cGVvZiB2YWwgPT09IFwiZnVuY3Rpb25cIik7XHJcbiAgICAgICAgICAgICAgICBpZiAoZm91bmQpIEFwcENsYXNzID0gZm91bmRbMV07XHJcbiAgICAgICAgICAgIH1cclxuXHJcbiAgICAgICAgICAgIGlmIChBcHBDbGFzcykge1xyXG4gICAgICAgICAgICAgICAgLy8gY29uc29sZS5sb2coYFtXb3JrZXIgJHtwaWR9XSBJZGVudGlmaWVkIEFwcENsYXNzIGZvciAke2FwcE5hbWV9YCk7XHJcbiAgICAgICAgICAgIH0gZWxzZSB7XHJcbiAgICAgICAgICAgICAgICBsb2FkRmFpbHVyZSA9IFwibm8gdmFsaWQgJ21haW4nIGV4cG9ydCBmb3VuZFwiO1xyXG4gICAgICAgICAgICAgICAgbG9hZEVycm9yRGV0YWlsID0gYEZhaWxlZCB0byBpZGVudGlmeSBBcHBDbGFzcyBmb3IgJHthcHBOYW1lfS4gTW9kdWxlIGV4cG9ydHM6ICR7T2JqZWN0LmtleXMobW9kdWxlKS5qb2luKFwiLCBcIil9YDtcclxuICAgICAgICAgICAgICAgIGVtaXRXb3JrZXJFcnJvcihcclxuICAgICAgICAgICAgICAgICAgICBsaWIsXHJcbiAgICAgICAgICAgICAgICAgICAgcGlkLFxyXG4gICAgICAgICAgICAgICAgICAgIGBGYWlsZWQgdG8gaWRlbnRpZnkgQXBwQ2xhc3MgZm9yICR7YXBwTmFtZX0uIE1vZHVsZSBleHBvcnRzOiAke09iamVjdC5rZXlzKG1vZHVsZSkuam9pbihcIiwgXCIpfWAsXHJcbiAgICAgICAgICAgICAgICApO1xyXG4gICAgICAgICAgICB9XHJcbiAgICAgICAgfSBjYXRjaCAoZXJyOiBhbnkpIHtcclxuICAgICAgICAgICAgbG9hZEZhaWx1cmUgPSBcImZhaWxlZCB0byBsb2FkIG1vZHVsZVwiO1xyXG4gICAgICAgICAgICBsb2FkRXJyb3JEZXRhaWwgPSBgUnVudGltZSBFcnJvcjogRmFpbGVkIHRvIHJlcXVpcmUgJHtmaW5hbEFwcFBhdGggfHwgYXBwTmFtZX06ICR7ZXJyLm1lc3NhZ2V9YDtcclxuICAgICAgICAgICAgZW1pdFdvcmtlckVycm9yKGxpYiwgcGlkLCBgUnVudGltZSBFcnJvcjogRmFpbGVkIHRvIHJlcXVpcmUgJHtmaW5hbEFwcFBhdGggfHwgYXBwTmFtZX06ICR7ZXJyLm1lc3NhZ2V9YCk7XHJcbiAgICAgICAgfVxyXG4gICAgfVxyXG5cclxuICAgIGlmICghQXBwQ2xhc3MpIHtcclxuICAgICAgICBpZiAocGFyZW50UG9ydCkge1xyXG4gICAgICAgICAgICBjb25zdCBlcnJvck1zZyA9IGxvYWRGYWlsdXJlXHJcbiAgICAgICAgICAgICAgICA/IGAtYmFzaDogJHthcHBOYW1lfTogRmFpbGVkIHRvIGxvYWQgXHUyMDE0ICR7bG9hZEZhaWx1cmV9XFxuYFxyXG4gICAgICAgICAgICAgICAgOiBgLWJhc2g6ICR7YXBwTmFtZX06IEFwcGxpY2F0aW9uIG5vdCBmb3VuZCAoUGF0aDogJHthcHBQYXRoIHx8IFwiVkZTLU9ubHlcIn0pXFxuYDtcclxuICAgICAgICAgICAgYXdhaXQgbGliLnN0ZC5wcmludChlcnJvck1zZyk7XHJcbiAgICAgICAgICAgIHBhcmVudFBvcnQucG9zdE1lc3NhZ2Uoe1xyXG4gICAgICAgICAgICAgICAgc3VjY2VzczogZmFsc2UsXHJcbiAgICAgICAgICAgICAgICBlcnJvcjogZXJyb3JNc2cudHJpbSgpLFxyXG4gICAgICAgICAgICB9KTtcclxuICAgICAgICAgICAgLy8gVGFtcGlsa2FuIGp1Z2EgZGkgZGVza3RvcCAoV00vQXN0ZXJhY2VhKSB2aWEgR1VJX1dJTkRPV19FUlJPUi5cclxuICAgICAgICAgICAgLy8gV0FKSUIgZGktYXdhaXQ6IHJlYWxFeGl0KDEpIGRpIGJhd2FoIGxhbmdzdW5nIG1lbWF0aWthbiB3b3JrZXIsIGRhblxyXG4gICAgICAgICAgICAvLyBrYWxhdSBmaXJlLWFuZC1mb3JnZXQsIGtpcmltYW4gYXN5bmMtbnlhIHRhayBzZW1wYXQgc2VsZXNhaS5cclxuICAgICAgICAgICAgLy8gUG9wdXAgcGFrYWkgZGV0YWlsIGVycm9yIGFzbGkgKGxvYWRFcnJvckRldGFpbCkgYmlhciBzcGVzaWZpay5cclxuICAgICAgICAgICAgYXdhaXQgbm90aWZ5TG9hZEVycm9yKGxpYiwgcGlkLCBhcHBOYW1lLCBsb2FkRXJyb3JEZXRhaWwgfHwgZXJyb3JNc2cudHJpbSgpKTtcclxuICAgICAgICB9XHJcbiAgICAgICAgcmVhbEV4aXQoMSk7XHJcbiAgICB9XHJcblxyXG4gICAgLy8gMy4gSmFsdXIgZmlsZSBob3N0IChmaW5hbEFwcFBhdGgpIGRpa3VuY2kgZGkgc2luaTsgamFsdXIgVkZTIHN1ZGFoIGRpIGF0YXMuXHJcbiAgICBpZiAoIXNhbmRib3hHYXRlKSByZXN0cmljdEhvc3RBUEkoZGF0YS5ob3N0TW9kdWxlcyk7XHJcblxyXG4gICAgdHJ5IHtcclxuICAgICAgICBjb25zdCBhcHAgPSBuZXcgQXBwQ2xhc3MoKTtcclxuICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBhcHAuZXhlY3V0ZShsaWIgYXMgYW55LCBhcmdzKTtcclxuXHJcbiAgICAgICAgLy8gMy4gSmlrYSBhcGxpa2FzaSBtZS1yZXR1cm4gc3RyaW5nLCBjZXRhayBrZSBsYXlhciB2aWEgUFJJTlQgc3lzY2FsbFxyXG4gICAgICAgIGlmIChyZXN1bHQgJiYgdHlwZW9mIHJlc3VsdCA9PT0gXCJzdHJpbmdcIiAmJiByZXN1bHQudHJpbSgpICE9PSBcIlwiKSB7XHJcbiAgICAgICAgICAgIGF3YWl0IGxpYi5zdGQucHJpbnQocmVzdWx0ICsgXCJcXG5cIik7XHJcbiAgICAgICAgfVxyXG5cclxuICAgICAgICAvLyA0LiBCZXJpdGFodSBLZXJuZWwgYmFod2EgcHJvc2VzIHNlbGVzYWlcclxuICAgICAgICBhd2FpdCBsaWIuc2hlbGwuZXhpdCgwKTtcclxuICAgIH0gY2F0Y2ggKGVycm9yOiBhbnkpIHtcclxuICAgICAgICAvLyBMYXBvcmthbiBlcnJvciBrZSBwYXJlbnQgKFdNKSB2aWEgSVBDXHJcbiAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgY29uc3QgcGFyZW50UGlkID0gYXdhaXQgbGliLmdldFBhcmVudFBpZCgpO1xyXG4gICAgICAgICAgICBpZiAocGFyZW50UGlkKSB7XHJcbiAgICAgICAgICAgICAgICBhd2FpdCBsaWIuc2hlbGwuc2VuZChwYXJlbnRQaWQsIHtcclxuICAgICAgICAgICAgICAgICAgICB0eXBlOiBcIkdVSV9XSU5ET1dfRVJST1JcIixcclxuICAgICAgICAgICAgICAgICAgICB3aWQ6IFwiXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgcGlkOiBsaWIuZ2V0UGlkKCksXHJcbiAgICAgICAgICAgICAgICAgICAgZmlsZTogYXBwTmFtZSB8fCBcIlwiLFxyXG4gICAgICAgICAgICAgICAgICAgIGVycm9yOiBgUnVudGltZSBFcnJvcjogJHtlcnJvci5tZXNzYWdlfWAsXHJcbiAgICAgICAgICAgICAgICAgICAgY29udGV4dDogXCJydW50aW1lXCIsXHJcbiAgICAgICAgICAgICAgICAgICAgdGltZXN0YW1wOiBuZXcgRGF0ZSgpLnRvSVNPU3RyaW5nKCkucmVwbGFjZShcIlRcIiwgXCIgXCIpLnN1YnN0cmluZygwLCAxOSksXHJcbiAgICAgICAgICAgICAgICB9KTtcclxuICAgICAgICAgICAgfVxyXG4gICAgICAgIH0gY2F0Y2ggKF8pIHtcclxuICAgICAgICAgICAgLyogSVBDIHNlbmQgZmFpbHVyZSBpcyBub24tZmF0YWwgKi9cclxuICAgICAgICB9XHJcblxyXG4gICAgICAgIC8vIEp1Z2EgY29iYSBsZXdhdCBzdGQuZXJyb3IgeWFuZyBwdW55YSBtZWthbmlzbWUgbGViaWggbGVuZ2thcFxyXG4gICAgICAgIHRyeSB7XHJcbiAgICAgICAgICAgIGF3YWl0IGxpYi5zdGQuZXJyb3IoZXJyb3IubWVzc2FnZSB8fCBTdHJpbmcoZXJyb3IpLCBhcHBOYW1lIHx8IFwiYXBwXCIpO1xyXG4gICAgICAgIH0gY2F0Y2ggKF8pIHt9XHJcblxyXG4gICAgICAgIC8vIExhcG9ya2FuIGVycm9yIGtlIFRUWSBjb25zb2xlXHJcbiAgICAgICAgdHJ5IHtcclxuICAgICAgICAgICAgYXdhaXQgbGliLnN0ZC5wcmludChgXFxuW1dvcmtlciAke3BpZH1dIFJ1bnRpbWUgRXJyb3I6ICR7ZXJyb3IubWVzc2FnZX1cXG5gKTtcclxuICAgICAgICB9IGNhdGNoIChlKSB7fVxyXG4gICAgICAgIHJlYWxFeGl0KDEpO1xyXG4gICAgfVxyXG59XHJcblxyXG5tYWluKCk7XHJcbiJdLAogICJtYXBwaW5ncyI6ICJBQUFBLDRCQUF1QztBQUV2QywrQkFBMkQ7QUFpQjNELE1BQU0saUJBQWlCLENBQUMsUUFDcEIsUUFBUSxRQUFRLFFBQVEsU0FBWSxLQUFLLE9BQU8sS0FBSyxLQUFLLFFBQVEsRUFBRSxTQUFTLE1BQU07QUFVdkYsTUFBTSxjQUFjO0FBWXBCLE1BQU0sV0FBVyxRQUFRLEtBQUssS0FBSyxPQUFPO0FBSzFDLE1BQU0sY0FBYyxPQUFPLFlBQVksY0FBYyxVQUFVO0FBQy9ELE1BQU0sT0FBTyxjQUFjLFlBQVksTUFBTSxJQUFJO0FBQ2pELE1BQU0sU0FBUyxjQUFjLFlBQVksUUFBUSxJQUFJO0FBbUJyRCxTQUFTLHdCQUF3QixVQUFrQixTQUF5QjtBQUN4RSxRQUFNLFFBQVEsU0FBUyxNQUFNLEdBQUc7QUFDaEMsUUFBTSxJQUFJO0FBQ1YsYUFBVyxPQUFPLFFBQVEsTUFBTSxHQUFHLEdBQUc7QUFDbEMsUUFBSSxRQUFRLE1BQU0sUUFBUSxJQUFLO0FBQy9CLFFBQUksUUFBUSxNQUFNO0FBRWQsVUFBSSxNQUFNLFNBQVMsRUFBRyxPQUFNLElBQUk7QUFDaEM7QUFBQSxJQUNKO0FBQ0EsVUFBTSxLQUFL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
