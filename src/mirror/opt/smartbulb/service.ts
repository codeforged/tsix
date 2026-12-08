/**
 * smartbulb/service.ts — 💡 JayaLaras Smart Home Service (daemon)
 *
 * Migrasi `jayalarasiot_i2c.js` (NOS, 2020) ke TSIX. Daemon ini yang
 * MEMILIKI hardware (2 chip MCP23017: relay + saklar) dan logika
 * saklar→lampu (multi-state, dusk, mapping lama — dipertahankan apa adanya).
 *
 * UI (`control.ts`) cukup terhubung via IPC (SEND_MSG/ipc_message) ke identity
 * `jayalaras.service`:
 *   - kirim  { type:"REGISTER" }        → subscribe (biar dapat push state)
 *   - kirim  { type:"UNREGISTER" }      → berhenti subscribe
 *   - kirim  { type:"GET" }             → minta state sekarang
 *   - kirim  { type:"SET", port, on }   → set satu port (logika lampu 0..15)
 *   - kirim  { type:"SETALL", on }      → set semua port
 *   - terima { type:"SMARTBULB_STATE", ports[], switches[], manual }
 *
 * Remote Saturnus memakai perintah yang sama lewat MQTNL2. Listener dibatasi
 * ke `smqtnl0:45453` secara default dan hanya aktif bila join-code interface
 * tersedia; command yang diterima: REGISTER, UNREGISTER, GET, PING, SET, SETALL.
 *
 * Device (didaftarkan di kernel, lihat wiki/mcp23017-registration.md):
 *   relay  → /dev/mcp-bulb
 *   saklar → /dev/mcp-sw
 *
 * Cara jalan (di dalam TSIX, root):
 *   /opt/smartbulb/service.js [--hw]
 *   (tanpa --hw: bila chip tidak ketemu → jalan "simulasi" di memori,
 *    state tetap bisa diatur & dipush via IPC — enak buat tes GUI dulu)
 *
 * ⚠️ Mapping port = konfigurasi NOS 2020. Periksa ulang wiring sebelum
 *    mengandalkan mode hardware sungguhan.
 *
 * (c) 2026 TSIX Project
 */

import { UserLib } from "@tsix/UserLib";
import { NetSocket, type NetPacket } from "@tsix/Application";

// ── IOCTL MCP23017 (cocok dgn MCP23017Device.ts) ──
const IOCTL_SET_PIN_MODE = 0x3001;
const IOCTL_DIGITAL_WRITE = 0x3002;
const IOCTL_READ_ALL = 0x3004;
const MODE_OUTPUT = 0;
const MODE_INPUT_PULLUP = 2;

const CONFIG_PATH = "/etc/smartbulb/config.json";
const MQTNL_LISTEN_PORT = 45453;
const DEFAULT_CONFIG = {
  service: {
    identity: "jayalaras.service",
    relayDevices: ["/dev/mcp-bulb"],
    switchDevices: ["/dev/mcp-sw"],
    pollMs: 300,
    wcAutoOffMinutes: 15,
    mqtnl: {
      enabled: true,
      iface: "smqtnl0",
    },
  },
};

/** Port logika NOS → pin fisik relay (genap → bank A, ganjil → bank B). */
function portToPin(port: number): number {
  if (port < 0 || port > 15) return 0;
  return port % 2 === 0 ? port / 2 : Math.floor(port / 2) + 8;
}

/** Jam desimal utk logika dusk (sama dgn NOS: hr += mn/59). */
function getHrMn(): { hr: number; mn: number } {
  const dt = new Date();
  let hr = dt.getHours();
  const mn = dt.getMinutes();
  hr += mn / 59;
  return { hr, mn };
}

export default class SmartBulbService {
  async execute(lib: UserLib, args: string[]) {
    const { std, fs, shell } = lib;

    let config: any = DEFAULT_CONFIG;
    try {
      const rawConfig = await fs.readFile(CONFIG_PATH);
      if (rawConfig) {
        const parsed = JSON.parse(String(rawConfig));
        config = {
          ...DEFAULT_CONFIG,
          ...parsed,
          service: {
            ...DEFAULT_CONFIG.service,
            ...(parsed.service || {}),
            mqtnl: {
              ...DEFAULT_CONFIG.service.mqtnl,
              ...(parsed.service?.mqtnl || {}),
            },
          },
        };
      }
    } catch (_) {
      await std.log(
        `[service] Config tidak ditemukan/invalid (${CONFIG_PATH}), memakai default`,
      );
    }
    const serviceConfig = config.service;
    const relayDevices = Array.isArray(serviceConfig.relayDevices)
      ? serviceConfig.relayDevices
      : DEFAULT_CONFIG.service.relayDevices;
    const switchDevices = Array.isArray(serviceConfig.switchDevices)
      ? serviceConfig.switchDevices
      : DEFAULT_CONFIG.service.switchDevices;
    const serviceId = String(serviceConfig.identity || DEFAULT_CONFIG.service.identity);
    const pollMs = Number.isFinite(Number(serviceConfig.pollMs))
      ? Math.max(50, Number(serviceConfig.pollMs))
      : DEFAULT_CONFIG.service.pollMs;
    const wcAutoOffMs =
      (Number.isFinite(Number(serviceConfig.wcAutoOffMinutes))
        ? Math.max(0, Number(serviceConfig.wcAutoOffMinutes))
        : DEFAULT_CONFIG.service.wcAutoOffMinutes) *
      60 *
      1000;
    const mqtnlConfig = serviceConfig.mqtnl;

    if (args.includes("--help") || args.includes("-h")) {
      await std.print("Usage: service [--hw]\nJayaLaras Smart Home Service.\n");
      return;
    }

    if (await shell.daemonize("JayaLaras Smart Home Service")) {
      await std.log("=== JayaLaras Smart Home Service (daemon) ===");
    }

    const requireHw = args.includes("--hw");

    // ── Buka device relay & saklar ──
    let relayFd: number | null = null;
    let swFd: number | null = null;
    let relayDev = "";
    let swDev = "";
    for (const dev of relayDevices) {
      try {
        const fd = await fs.open(dev, "w+");
        if (fd !== null) {
          relayFd = fd as number;
          relayDev = dev;
          break;
        }
      } catch (_) {
        /* coba berikutnya */
      }
    }
    for (const dev of switchDevices) {
      try {
        const fd = await fs.open(dev, "w+");
        if (fd !== null) {
          swFd = fd as number;
          swDev = dev;
          break;
        }
      } catch (_) {
        /* coba berikutnya */
      }
    }
    if (relayFd === null && requireHw) {
      if (swFd !== null) await fs.close(swFd).catch(() => {});
      await std.log(
        `[service] ❌ --hw diminta tapi relay MCP23017 tidak ditemukan.`,
      );
      return;
    }
    await std.log(
      `[service] Relay: ${relayFd !== null ? relayDev : "(simulasi)"} | Saklar: ${
        swFd !== null ? swDev : "(tidak ada → tanpa saklar fisik)"
      }`,
    );

    // ── State (sama dgn NOS) ──
    const portStates: number[] = Array(16).fill(0); // status lampu logika 0..15
    const swStates: number[] = Array(16).fill(0); // status saklar (nilai chip)
    const allowMulti: number[] = Array(16).fill(0);
    allowMulti[15] = 3; // ruang utama depan (4 langkah)
    allowMulti[8] = 2; // ruang utama belakang (3 langkah: 0..2)
    // allowMulti[7] = 3; // (dikomentari di NOS — kamar utama bukan multi)
    const multiState: number[] = Array(16).fill(0);
    let manual = 0;
    const subscribers = new Set<number>();
    const remoteSubscribers = new Map<
      string,
      { address: string; port: number; lastSeen: number }
    >();
    let remoteSocket: NetSocket | null = null;
    let pollInFlight = false;

    // ── Inisialisasi output relay: semua OUTPUT & OFF (HIGH = mati) ──
    if (relayFd !== null) {
      for (let p = 0; p < 16; p++) {
        const pin = portToPin(p);
        try {
          await fs.ioctl(relayFd, IOCTL_SET_PIN_MODE, {
            pin,
            mode: MODE_OUTPUT,
          });
          // Relay active-low: OFF = HIGH (1). WAJIB ditulis eksplisit — tanpa
          // ini pin mengikuti latch hasil boot chip (GPIOA/B = 0x00 = LOW) →
          // relay ikut nyala. Ini penyebab "lampu menyala sendiri" setelah
          // TSIX restart padahal semua touch switch OFF.
          await fs.ioctl(relayFd, IOCTL_DIGITAL_WRITE, { pin, value: 1 });
        } catch (_) {
          /* ignore */
        }
      }
    }
    // Saklar: INPUT_PULLUP (seperti NOS mcpSw.INPUT_PULLUP)
    if (swFd !== null) {
      for (let p = 0; p < 16; p++) {
        try {
          await fs.ioctl(swFd, IOCTL_SET_PIN_MODE, {
            pin: p,
            mode: MODE_INPUT_PULLUP,
          });
        } catch (_) {
          /* ignore */
        }
      }
    }
    // Seed status saklar dari pembacaan pertama — supaya poll pertama TIDAK
    // menganggap semua saklar "berubah" (mencegah lampu ke-toggle acak saat
    // boot). Setelah ini, mapping hanya bereaksi pada perubahan sungguhan.
    if (swFd !== null) {
      try {
        const rawInit = (await fs.ioctl(swFd, IOCTL_READ_ALL, {})) as any;
        if (typeof rawInit === "number") {
          for (let i = 0; i < 16; i++) swStates[i] = (rawInit >> i) & 0x01;
        }
      } catch (_) {
        /* ignore */
      }
    }

    // ── Tulis relay: aktif-low (ON = LOW, OFF = HIGH) ──
    let relayWriteQueue: Promise<void> = Promise.resolve();
    function writeRelayPort(port: number, on: boolean): Promise<void> {
      relayWriteQueue = relayWriteQueue.then(async () => {
        if (relayFd === null) return;
        try {
          const pin = portToPin(port);
          const value = on ? 0 : 1;
          await fs.ioctl(relayFd, IOCTL_DIGITAL_WRITE, { pin, value });
        } catch (_) {
          /* Keep the queue alive after a transient I2C error. */
        }
      });
      return relayWriteQueue;
    }

    // ── Auto-OFF lampu WC (kamar/utama): bila nyala & lupa dipadamkan,
    //    padam paksa setelah 15 menit. Timer di-restart tiap kali dinyalakan
    //    lagi, dan dibatalkan bila dimatikan manual lebih dulu. ──
    const WC_PORTS = new Set<number>([10, 11]); // 10 = WC Kamar, 11 = WC Utama
    const wcAutoOffTimers = new Map<number, ReturnType<typeof setTimeout>>();

    function disarmWcAutoOff(port: number) {
      const t = wcAutoOffTimers.get(port);
      if (t) {
        clearTimeout(t);
        wcAutoOffTimers.delete(port);
      }
    }
    function armWcAutoOff(port: number) {
      if (!WC_PORTS.has(port)) return;
      disarmWcAutoOff(port);
      const t = setTimeout(() => {
        wcAutoOffTimers.delete(port);
        if (portStates[port] === 1) {
          void std.log(
            `[service] 💡 Auto-OFF WC port ${port} — 15 menit, lupa dipadamkan`,
          );
          turnOff(port);
          pushState();
        }
      }, wcAutoOffMs);
      wcAutoOffTimers.set(port, t);
    }

    function turnOff(io: number) {
      if (io < 0 || io > 15) return;
      portStates[io] = 0;
      void writeRelayPort(io, false);
      disarmWcAutoOff(io);
    }
    function turnOn(io: number) {
      if (io < 0 || io > 15) return;
      portStates[io] = 1;
      void writeRelayPort(io, true);
      armWcAutoOff(io);
    }

    /** setPortValue(port, value) — API yg dipakai control/web (NOS: manual=0). */
    function setPortValue(port: number, value: number) {
      if (value) turnOn(port);
      else turnOff(port);
      manual = 0;
    }

    // ── Baca saklar (READ_ALL → 16 bit) ──
    async function readSwitches(): Promise<number | null> {
      if (swFd === null) return null;
      try {
        const raw = (await fs.ioctl(swFd, IOCTL_READ_ALL, {})) as number | null;
        return typeof raw === "number" ? raw : null;
      } catch (_) {
        return null;
      }
    }

    // ── updateSwitchAndLamp() — transliterasi jayalarasiot_i2c.js ──
    async function updateSwitchAndLamp() {
      const raw = await readSwitches();
      if (raw === null) return;
      for (let i = 0; i < 16; i++) {
        let pin = i;
        const value = (raw >> pin) & 0x01;
        if (value === swStates[pin]) continue;
        swStates[pin] = value;

        if (allowMulti[pin] > 0) {
          multiState[pin]++;
          if (multiState[pin] > allowMulti[pin]) multiState[pin] = 0;
          const m = multiState[pin];

          if (pin === 7) {
            // kamar utama
            if (m === 0) {
              turnOff(15);
              turnOff(10);
            } else if (m === 1) {
              turnOff(15);
              turnOn(10);
            } else if (m === 2) {
              turnOn(15);
              turnOff(10);
            } else {
              turnOn(15);
              turnOn(10);
            }
          } else if (pin === 8) {
            // ruang utama belakang
            if (m === 0) {
              turnOff(3);
              turnOff(8);
            } else if (m === 1) {
              turnOff(3);
              turnOn(8);
            } else if (m === 2) {
              turnOn(3);
              turnOff(8);
            } else {
              turnOn(3);
              turnOn(8);
            }
          } else if (pin === 15) {
            // ruang utama depan — logika dusk (jam >=18 atau <5)
            const hrmn = getHrMn();
            if (hrmn.hr >= 18 || hrmn.hr < 5) {
              if (m === 0 || m === 2) turnOff(4);
              else turnOn(4);
            } else {
              if (m === 0) {
                turnOff(9);
                turnOff(4);
              } else if (m === 1) {
                turnOff(9);
                turnOn(4);
              } else if (m === 2) {
                turnOn(9);
                turnOff(4);
              } else {
                turnOn(9);
                turnOn(4);
              }
            }
          }
        } else {
          // Mapping saklar → lampu (sama dgn NOS, apa adanya)
          if (pin === 15) pin = 9;
          else if (pin === 9) pin = 11;
          else if (pin === 8) pin = 8;
          else if (pin === 3) pin = 7;
          else if (pin === 7) pin = 15;
          else if (pin === 12) pin = 10;
          else if (pin === 11) {
            pin = 12;
          }

          // Aktif-low: state 0 = saklar ditekan → lampu ON, state 1 → OFF.
          if (value === 0) {
            turnOn(pin);
          } else {
            turnOff(pin);
          }
        }
        manual = 1;
        pushState();
      }
    }

    // ── Push state ke subscriber (GUI) ──
    function pushState(toPid?: number) {
      const data = {
        type: "SMARTBULB_STATE",
        ports: [...portStates],
        switches: [...swStates],
        manual,
      };
      void publishRemoteState(data);
      if (toPid !== undefined) {
        void shell.send(toPid, data).catch(() => {
          subscribers.delete(toPid);
        });
      } else {
        for (const p of subscribers) {
          void shell.send(p, data).catch(() => {
            subscribers.delete(p);
          });
        }
      }
    }

    // ── Remote MQTNL2 listener (limited to SmartBulb commands) ──
    const REMOTE_SUBSCRIBER_TTL_MS = 90_000;
    const MAX_REMOTE_SUBSCRIBERS = 16;

    function remotePeerKey(pkt: NetPacket): string {
      return `${pkt.src}:${pkt.port}`;
    }

    function pruneRemoteSubscribers() {
      const now = Date.now();
      for (const [key, peer] of remoteSubscribers) {
        if (now - peer.lastSeen > REMOTE_SUBSCRIBER_TTL_MS) {
          remoteSubscribers.delete(key);
        }
      }
    }

    async function publishRemoteState(data: object) {
      const socket = remoteSocket;
      if (!socket?.isOpen) return;
      pruneRemoteSubscribers();
      const payload = JSON.stringify(data);
      for (const [key, peer] of remoteSubscribers) {
        try {
          const sent = await socket.sendTo(peer.address, peer.port, payload);
          if (!sent) {
            remoteSubscribers.delete(key);
            await std.log(
              `[service] MQTNL2 state tidak terkirim ke ${peer.address}:${peer.port}; subscriber dilepas`,
            );
          }
        } catch (error: any) {
          remoteSubscribers.delete(key);
          await std.log(
            `[service] MQTNL2 state gagal ke ${peer.address}:${peer.port}: ${error?.message || error}`,
          );
        }
      }
    }

    async function replyRemote(
      socket: NetSocket,
      pkt: NetPacket,
      value: object,
    ) {
      try {
        const sent = await socket.replyJson(pkt, value);
        if (!sent) {
          await std.log(
            `[service] MQTNL2 balasan tidak terkirim ke ${pkt.src}:${pkt.port}`,
          );
        }
      } catch (error: any) {
        await std.log(
          `[service] MQTNL2 gagal membalas ${pkt.src}:${pkt.port}: ${error?.message || error}`,
        );
      }
    }

    async function handleRemoteMessage(
      socket: NetSocket,
      value: unknown,
      pkt: NetPacket,
    ) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        await replyRemote(socket, pkt, {
          type: "ERROR",
          message: "Expected a JSON object",
        });
        return;
      }

      const message = value as Record<string, unknown>;
      const requestId =
        typeof message.requestId === "string" && message.requestId.length <= 128
          ? message.requestId
          : undefined;
      const type = message.type;
      const subscriberKey = remotePeerKey(pkt);
      const subscriber = remoteSubscribers.get(subscriberKey);
      if (subscriber) subscriber.lastSeen = Date.now();
      pruneRemoteSubscribers();

      if (typeof type !== "string") {
        await replyRemote(socket, pkt, {
          type: "ERROR",
          message: "Missing command type",
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "REGISTER") {
        if (
          !remoteSubscribers.has(subscriberKey) &&
          remoteSubscribers.size >= MAX_REMOTE_SUBSCRIBERS
        ) {
          await replyRemote(socket, pkt, {
            type: "ERROR",
            message: "Subscriber capacity reached",
            ...(requestId === undefined ? {} : { requestId }),
          });
          return;
        }
        remoteSubscribers.set(subscriberKey, {
          address: pkt.src,
          port: pkt.port,
          lastSeen: Date.now(),
        });
        await replyRemote(socket, pkt, {
          type: "SMARTBULB_STATE",
          ports: [...portStates],
          switches: [...swStates],
          manual,
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "UNREGISTER") {
        remoteSubscribers.delete(subscriberKey);
        await replyRemote(socket, pkt, {
          type: "UNREGISTERED",
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "GET") {
        await replyRemote(socket, pkt, {
          type: "SMARTBULB_STATE",
          ports: [...portStates],
          switches: [...swStates],
          manual,
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "PING") {
        await replyRemote(socket, pkt, {
          type: "PONG",
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "SET") {
        const port = message.port;
        if (
          typeof port !== "number" ||
          !Number.isInteger(port) ||
          port < 0 ||
          port > 15 ||
          typeof message.on !== "boolean"
        ) {
          await replyRemote(socket, pkt, {
            type: "ERROR",
            message: "SET requires port 0-15 and boolean on",
            ...(requestId === undefined ? {} : { requestId }),
          });
          return;
        }
        setPortValue(port, message.on ? 1 : 0);
        pushState();
        await replyRemote(socket, pkt, {
          type: "COMMAND_RESULT",
          success: true,
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      if (type === "SETALL") {
        if (typeof message.on !== "boolean") {
          await replyRemote(socket, pkt, {
            type: "ERROR",
            message: "SETALL requires boolean on",
            ...(requestId === undefined ? {} : { requestId }),
          });
          return;
        }
        const value = message.on ? 1 : 0;
        for (let port = 0; port < 16; port++) setPortValue(port, value);
        pushState();
        await replyRemote(socket, pkt, {
          type: "COMMAND_RESULT",
          success: true,
          ...(requestId === undefined ? {} : { requestId }),
        });
        return;
      }

      await replyRemote(socket, pkt, {
        type: "ERROR",
        message: "Unsupported command",
        ...(requestId === undefined ? {} : { requestId }),
      });
    }

    async function startMqtnlListener() {
      if (mqtnlConfig.enabled === false) {
        await std.log("[service] MQTNL2 listener nonaktif lewat konfigurasi");
        return;
      }
      if (mqtnlConfig.enabled !== true) {
        await std.log(
          "[service] MQTNL2 listener tidak dimulai: service.mqtnl.enabled harus boolean",
        );
        return;
      }

      const iface =
        typeof mqtnlConfig.iface === "string" ? mqtnlConfig.iface : "";
      if (!/^[a-zA-Z0-9._-]{1,63}$/.test(iface)) {
        await std.log(
          "[service] MQTNL2 listener tidak dimulai: service.mqtnl.iface tidak valid",
        );
        return;
      }

      const codePath = `/etc/mqtnl2/${iface}.code`;
      let networkCode: string | null;
      try {
        networkCode = await fs.readFile(codePath);
      } catch (error: any) {
        await std.log(
          `[service] MQTNL2 listener tidak dimulai: gagal membaca ${codePath}: ${error?.message || error}`,
        );
        return;
      }
      if (!networkCode?.trim()) {
        await std.log(
          `[service] MQTNL2 listener nonaktif: join code belum tersedia di ${codePath}`,
        );
        return;
      }

      const socket = new NetSocket({
        port: MQTNL_LISTEN_PORT,
        iface,
        protocol: "JSON",
        autoCleanup: false,
      });
      socket.onJson = async (message, pkt) => {
        await handleRemoteMessage(socket, message, pkt);
      };
      socket.onError = (error) => {
        void std.log(`[service] MQTNL2 socket error: ${error.message}`);
      };
      remoteSocket = socket;
      try {
        await socket.open();
        await std.log(
          `[service] MQTNL2 listener siap di ${iface}:${socket.port} (SmartBulb commands only)`,
        );
      } catch (error: any) {
        remoteSocket = null;
        await socket.close("listener gagal dibuka");
        await std.log(
          `[service] MQTNL2 listener gagal dibuka di ${iface}:${MQTNL_LISTEN_PORT}: ${error?.message || error}`,
        );
      }
    }

    // ── Identity + listener IPC ──
    try {
      await shell.registerIdentity(serviceId);
      await std.log(`[service] Identity terdaftar: ${serviceId}`);
    } catch (e: any) {
      await std.log(`[service] Identity gagal: ${e?.message || e}`);
    }

    lib.onEvent("ipc_message", (msg: any) => {
      const p = msg?.data || msg;
      if (!p || !p.type) return;
      const fromPid =
        typeof msg?.fromPid === "number" ? msg.fromPid : undefined;

      if (p.type === "REGISTER") {
        if (fromPid !== undefined) subscribers.add(fromPid);
        pushState(fromPid);
      } else if (p.type === "UNREGISTER") {
        if (fromPid !== undefined) subscribers.delete(fromPid);
      } else if (p.type === "GET") {
        pushState(fromPid);
      } else if (p.type === "SET") {
        const port = p.port;
        if (typeof port === "number" && port >= 0 && port < 16) {
          setPortValue(port, p.on ? 1 : 0);
          pushState();
        }
      } else if (p.type === "SETALL") {
        const on = p.on ? 1 : 0;
        for (let i = 0; i < 16; i++) setPortValue(i, on);
        pushState();
      } else if (p.type === "PING") {
        pushState(fromPid);
      }
    });

    let shuttingDown = false;
    const cleanup = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (remoteSocket) {
        await remoteSocket.close("service shutdown");
        remoteSocket = null;
      }
      remoteSubscribers.clear();
      if (relayFd !== null) await fs.close(relayFd).catch(() => {});
      if (swFd !== null) await fs.close(swFd).catch(() => {});
    };

    await startMqtnlListener();

    lib.onEvent("signal", async (sig: any) => {
      if (sig === "SIGTERM") {
        await cleanup();
        await shell.exit(0);
      }
    });

    // ── Loop utama: poll saklar (NOS: 500ms; di sini 300ms biar responsif) ──
    setInterval(() => {
      if (pollInFlight) return;
      pollInFlight = true;
      void updateSwitchAndLamp()
        .catch(() => {})
        .finally(() => {
          pollInFlight = false;
        });
    }, pollMs);

    await std.log(
      `[service] Siap. ${swFd !== null ? "Poll saklar aktif" : "Tanpa saklar fisik (sim)"}. ` +
        `Kirim perintah via IPC ke "${serviceId}".`,
    );

    // Tetap hidup sebagai daemon.
    await new Promise<never>(() => {});
  }
}
