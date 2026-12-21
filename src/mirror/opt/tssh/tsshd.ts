import { UserLib } from "@tsix/UserLib";
import { PacketFlags } from "@common/PacketFlags";
import { SecurityAgent } from "@common/SecurityAgent";
import {
  TSSHProtocol,
  TSSHOpcode,
  TSSHChannel,
  decodeConnectRequest,
  TSSH_V2,
} from "@common/protocols/TSSHProtocol";
import * as crypto from "crypto";

interface Session {
  id: string;
  fd: number;
  src: string;
  port: number;
  localPort: number;
  agent: SecurityAgent;
  active: boolean;
  shellPid: number;
  ptyId: number; // PTY on-demand (bukan slot TTY konsol)
  lastSeen: number;
  nonce: string; // v2 handshake nonce, "" for a v1 client
  keyed: boolean; // key exchange done
}

export default class TSSHDaemon {
  /** Batas sesi (pending + aktif) di seluruh daemon. Tiap sesi aktif = login + PTY (~10–25 MB). */
  static readonly MAX_SESSIONS = 32;
  /** Batas sesi per alamat sumber. Alamat bisa dipalsukan, jadi MAX_SESSIONS tetap batas utama. */
  static readonly MAX_SESSIONS_PER_SOURCE = 4;
  /** Sesi yang belum selesai handshake dibuang setelah ini (ms). */
  static readonly PENDING_TIMEOUT_MS = 15_000;

  private sessions: Map<string, Session> = new Map();
  private requireV2 = false;

  /** releasePty(): bebaskan PTY sesi (kalau ada), aman dipanggil berulang. */
  private async releasePty(lib: UserLib, sess: Session) {
    if (sess.ptyId !== undefined && sess.ptyId >= 0) {
      try {
        await lib.pty.free(sess.ptyId);
      } catch (_) { }
      sess.ptyId = -1;
    }
  }
  private publicKey!: string;
  private privateKey!: string;
  private fingerprint!: string;

  async execute(lib: UserLib, args: string[]) {
    if (args.includes("--help") || args.includes("-h")) {
      await lib.std.print("Usage: tsshd [port] [--require-v2]\nTSIX Secure Shell Daemon.\n  --require-v2  refuse old clients (their sessions can be replayed)\n");
      return;
    }
    this.requireV2 = args.includes("--require-v2");
    const port = Number(args.find((a) => /^\d+$/.test(a))) || 24;

    // Private key host hanya bisa dibaca root, dan daemon menjalankan login
    // untuk tiap sesi: tanpa root pesan "Keys missing" menyesatkan.
    const { uid } = await lib.shell.whoami();
    if (uid !== 0) {
      await lib.std.print("tsshd: must be root (sudo /opt/tssh/tsshd)\n");
      return;
    }

    const keyDir = "/etc/keys/rsa";
    try {
      this.publicKey = (await lib.fs.readFile(`${keyDir}/id_rsa.pub`)) || "";
      this.privateKey = (await lib.fs.readFile(`${keyDir}/id_rsa`)) || "";
    } catch (e: any) {
      await lib.std.print(`[tsshd] CRITICAL: cannot read host keys in ${keyDir} (${e?.message ?? e}).\n`);
      return;
    }
    if (!this.publicKey || !this.privateKey) {
      await lib.std.print(`[tsshd] CRITICAL: host keys missing in ${keyDir}.\n`);
      return;
    }

    this.fingerprint = crypto
      .createHash("sha256")
      .update(this.publicKey)
      .digest("hex");

    // --- 1. DAEMONIZE FIRST ---
    // Panggil daemonize terlebih dahulu SEBELUM membuat socket IPC agar FD tidak terputus
    if (await lib.shell.daemonize("TSIX SSH Daemon")) {
      await lib.std.log(
        `[tsshd] Service running on MQTNL port ${port}...`,
        "tsshd",
      );
    }

    // --- 2. BIND SOCKET AFTER DAEMONIZE ---
    const socket = await lib.net.socket();
    await lib.net.bind(socket, port);
    // Aktifkan protocol Binfeo PER-PORT (bukan global) supaya aplikasi lain
    // (ping, scanif, dsb) tetap memakai JSON v1.0 di port mereka. Binfeo =
    // biner TERSANDI utk komunikasi normal (bukan OTA Binary yg bypass security).
    await lib.net.ioctl(socket, 0x1002, { port, protocol: "Binfeo" });

    // Signal Handler
    (lib as any).onEvent("signal", async (sig: any) => {
      if (sig === "SIGTERM") {
        for (const [_, sess] of this.sessions.entries()) {
          if (sess.active) {
            sess.active = false;
            const byePkt = TSSHProtocol.pack(
              TSSHOpcode.EXIT,
              TSSHChannel.CONTROL,
              "Host rebooting...",
            );
            await lib.net.sendto(
              sess.fd,
              sess.src,
              sess.port,
              byePkt,
              PacketFlags.FLAG_DATA,
              sess.localPort,
            );
          }
        }
        await new Promise((r) => setTimeout(r, 300));
        await lib.shell.exit(0);
      }
    });

    // --- 3. DISPATCHER LOOP ---
    while (true) {
      const raw = await lib.net.recv(socket);
      if (raw) {
        // Ekstrak buffer payload dari pkt.data (kernel hanya mengirim field `data`)
        const payloadRaw = raw.data || raw;
        const sid = `${raw.src}:${raw.port}`;
        const pkt = TSSHProtocol.unpack(payloadRaw);

        if (pkt) {
          // One session's error must never take down the whole daemon.
          try {
            await this.handlePacket(lib, socket, sid, raw, pkt);
          } catch (e: any) {
            await lib.std.log(`[tsshd] ${sid}: ${e?.message ?? e}`, "tsshd");
          }
        }
      }

      // Cleanup sessions
      const now = Date.now();
      for (const [sid, sess] of this.sessions.entries()) {
        if (now - sess.lastSeen > TSSHDaemon.PENDING_TIMEOUT_MS && !sess.active) {
          // Session belum aktif (handshake belum selesai) → buang
          await this.releasePty(lib, sess);
          this.sessions.delete(sid);
        } else if (now - sess.lastSeen > 90000 && sess.active) {
          // Client mati / tidak respons (keep-alive PING berhenti) → putus
          sess.active = false;
          try {
            await lib.shell.kill(sess.shellPid, 9);
          } catch (_) { }
          try {
            if (sess.ptyId !== undefined && sess.ptyId >= 0)
              await lib.pty.free(sess.ptyId);
          } catch (_) { }
          const byePkt = TSSHProtocol.pack(
            TSSHOpcode.EXIT,
            TSSHChannel.CONTROL,
            "Connection timed out",
          );
          await lib.net.sendto(
            socket,
            sess.src,
            sess.port,
            byePkt,
            PacketFlags.FLAG_DATA,
            sess.localPort,
          );
          this.sessions.delete(sid);
        }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private async handlePacket(
    lib: UserLib,
    fd: number,
    sid: string,
    raw: any,
    pkt: any,
  ) {
    let sess = this.sessions.get(sid);

    if (pkt.opcode === TSSHOpcode.HANDSHAKE_REQ) {
      // SEC-14: src:port bisa dipalsukan, jadi HANDSHAKE_REQ tidak boleh
      // menggusur sesi yang sudah aktif (dulu: sesi admin putus + shell & PTY
      // lama yatim). Sesi PENDING boleh diganti, setelah PTY-nya dibebaskan.
      const v2 = pkt.payload.toString("utf8") === TSSH_V2;
      if (!v2 && this.requireV2) return;
      let nonce = "";
      if (sess) {
        if (sess.active) return;
        // A retried hello must get the same nonce as the reply still in flight.
        if (!sess.keyed) nonce = sess.nonce;
        await this.releasePty(lib, sess);
        this.sessions.delete(sid);
      } else {
        // Kuota: global (batas sebenarnya) dan per alamat sumber.
        if (this.sessions.size >= TSSHDaemon.MAX_SESSIONS) return;
        let fromSrc = 0;
        for (const s of this.sessions.values()) if (s.src === raw.src) fromSrc++;
        if (fromSrc >= TSSHDaemon.MAX_SESSIONS_PER_SOURCE) return;
      }
      if (!v2) nonce = "";
      else if (!nonce) nonce = crypto.randomBytes(16).toString("hex");
      const newSess: Session = {
        id: sid,
        fd,
        src: raw.src,
        port: raw.port,
        localPort: raw.localPort || raw.dstPort,
        agent: new SecurityAgent(),
        nonce,
        keyed: false,
        active: false,
        shellPid: -1,
        ptyId: -1,
        lastSeen: Date.now(),
      };
      this.sessions.set(sid, newSess);
      sess = newSess;

      const payload = Buffer.from(
        `${this.publicKey}::${this.fingerprint}` + (nonce ? `::${TSSH_V2}:${nonce}` : ""),
        "utf8",
      );
      const resp = TSSHProtocol.pack(
        TSSHOpcode.HANDSHAKE_RESP,
        TSSHChannel.CONTROL,
        payload,
      );
      await lib.net.sendto(
        fd,
        raw.src,
        raw.port,
        resp,
        PacketFlags.FLAG_DATA,
        sess.localPort,
      );
      return;
    }

    if (!sess) return;
    sess.lastSeen = Date.now();

    // Only one key exchange per session, so a spoofed packet cannot swap the key.
    if (pkt.opcode === TSSHOpcode.KEY_EXCHANGE && !sess.active && !sess.keyed) {
      try {
        const encryptedHex = pkt.payload.toString("utf8");
        const sessionKey = SecurityAgent.decryptWithPrivateKey(
          this.privateKey,
          encryptedHex,
        );
        sess.agent.setSessionKey(
          sess.nonce ? SecurityAgent.bindSessionKey(sessionKey, sess.nonce) : sessionKey,
        );
        sess.keyed = true;

        // JANGAN upgrade ioctl 0x1001 di sini: driver TIDAK mengenkripsi
        // (Binfeo dipakai hanya utk framing biner), payload TSSH dienkripsi
        // MANUAL oleh agent per-session — karena banyak client berbagi SATU
        // port (key berbeda), sedangkan security driver per-port hanya 1 key.
        // Lapisan driver ganda hanya merusak frame. (Pola sama dgn airtermd.)

        const ack = TSSHProtocol.pack(
          TSSHOpcode.CONNECT_ACK,
          TSSHChannel.CONTROL,
          "OK",
        );
        await lib.net.sendto(
          fd,
          raw.src,
          raw.port,
          ack,
          PacketFlags.FLAG_DATA,
          sess.localPort,
        );
      } catch (e: any) {
        this.sessions.delete(sid);
      }
      return;
    }

    // Without a key the agent passes text through as plaintext: never accept that.
    if (pkt.opcode === TSSHOpcode.CONNECT_REQ && !sess.active && sess.keyed) {
      const plain = sess.agent.securePacketIn(pkt.payload.toString("utf8"));
      if (sess.agent.lastInFailure !== "none") return; // forged or damaged
      // v1 sessions can be replayed, so their payload stays ignored.
      const req = sess.nonce ? decodeConnectRequest(plain) : {};
      try {
        // Never execute anything from the payload here: tsshd runs as root.
        // Every session goes through /bin/login.js, which authenticates, drops
        // privileges and only then runs the requested command.
        const loginArgs = ["--remote"]; // login rejects root/root remotely (SEC-20)
        if (req.command) loginArgs.push("--command", req.command);
        if (req.user) loginArgs.push(req.user);

        // Alokasi PTY on-demand (bukan slot TTY konsol yang terbatas)
        const pty = await lib.pty.alloc(24, 80);
        sess.ptyId = pty.id;

        const procInfo = await lib.shell.exec(
          // login.js adalah sidecar — menghindari preload transpiler di worker.
          "/bin/login.js",
          loginArgs,
          undefined,
          undefined,
          undefined,
          pty.id,
        );

        if (!procInfo) throw new Error("Spawn Failed");

        sess.shellPid = procInfo.pid;
        sess.active = true;

        this.startBridges(lib, sess);
      } catch (e: any) {
        // Pastikan PTY ikut dibebaskan kalau spawn gagal
        if (sess.ptyId !== undefined && sess.ptyId >= 0) {
          try {
            await lib.pty.free(sess.ptyId);
          } catch (_) { }
        }
        this.sessions.delete(sid);
      }
      return;
    }

    if (sess.active) {
      switch (pkt.opcode) {
        case TSSHOpcode.DATA: {
          const decrypted = sess.agent.securePacketIn(
            pkt.payload.toString("utf8"),
          );
          if (!decrypted) break;
          // login may already be gone (Ctrl+C at the password prompt) while
          // the client is still sending; the waitpid bridge sends EXIT.
          try {
            await lib.shell.write(sess.shellPid, decrypted);
          } catch (_) { }
          break;
        }
        case TSSHOpcode.RESIZE: {
          if (pkt.payload.length >= 4) {
            const rows = pkt.payload.readUInt16BE(0);
            const cols = pkt.payload.readUInt16BE(2);
            try {
              // Resize slave PTY via /dev/pts/N (TIOCSWINSZ ioctl 3)
              const ptyFd = await lib.fs.open(`/dev/pts/${sess.ptyId}`, "w+");
              if (ptyFd >= 0) {
                await lib.fs.ioctl(ptyFd, 3, { lines: rows, columns: cols });
                await lib.fs.close(ptyFd);
              }
            } catch (_) { }
          }
          break;
        }
        case TSSHOpcode.PING: {
          const pong = TSSHProtocol.pack(TSSHOpcode.PING, TSSHChannel.CONTROL);
          await lib.net.sendto(
            fd,
            sess.src,
            sess.port,
            pong,
            PacketFlags.FLAG_DATA,
            sess.localPort,
          );
          break;
        }
        case TSSHOpcode.EXIT: {
          sess.active = false;
          try {
            await lib.shell.kill(sess.shellPid, 9);
          } catch (_) { } // already exited
          try {
            await lib.pty.free(sess.ptyId);
          } catch (_) { }
          this.sessions.delete(sid);
          break;
        }
      }
    }
  }

  /** Send terminal output in chunks: the TSSH payload length is only 16 bits. */
  private async sendOutput(lib: UserLib, sess: Session, output: string) {
    const chars = Array.from(output); // do not split surrogate pairs
    for (let i = 0; i < chars.length; i += 4096) {
      const encrypted = sess.agent.securePacketOut(chars.slice(i, i + 4096).join(""));
      const pkt = TSSHProtocol.pack(TSSHOpcode.DATA, TSSHChannel.SHELL, encrypted);
      await lib.net.sendto(sess.fd, sess.src, sess.port, pkt, PacketFlags.FLAG_DATA, sess.localPort);
    }
  }

  /**
   * Read what is left in the PTY. Once the login process is reaped,
   * `shell.read(pid)` no longer works, so read the device itself.
   */
  private async drainPty(lib: UserLib, sess: Session) {
    try {
      const fd = await lib.fs.open(`/dev/pts/${sess.ptyId}`, "w+");
      if (fd === null || fd < 0) return;
      const output = await lib.fs.ioctl(fd, 0x2002, null);
      await lib.fs.close(fd);
      if (output) await this.sendOutput(lib, sess, String(output));
    } catch (_) { }
  }

  private startBridges(lib: UserLib, sess: Session) {
    let exited = false;
    const reader = (async () => {
      try {
        // Adaptive sleep: 10ms saat ada output (responsif), 50ms saat idle
        // (hemat CPU — shell.read TTY bersifat non-blocking).
        let idle = false;
        while (sess.active && !exited) {
          const output = await lib.shell.read(sess.shellPid);
          if (output && sess.active) {
            idle = false;
            await this.sendOutput(lib, sess, output);
            await new Promise((r) => setTimeout(r, 10));
          } else {
            await new Promise((r) => setTimeout(r, idle ? 50 : 10));
            idle = true;
          }
        }
      } catch (_) { }
    })();

    (async () => {
      await lib.shell.waitpid(sess.shellPid);
      exited = true;
      await reader; // keep the output in order
      if (sess.active) {
        await this.drainPty(lib, sess);
        sess.active = false;
        const exitPkt = TSSHProtocol.pack(TSSHOpcode.EXIT, TSSHChannel.CONTROL);
        await lib.net.sendto(
          sess.fd,
          sess.src,
          sess.port,
          exitPkt,
          PacketFlags.FLAG_DATA,
          sess.localPort,
        );
        // Bebaskan PTY setelah shell keluar
        try {
          await lib.pty.free(sess.ptyId);
        } catch (_) { }
        this.sessions.delete(sess.id);
      }
    })();
  }
}
