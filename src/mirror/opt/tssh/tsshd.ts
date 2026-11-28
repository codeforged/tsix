import { UserLib } from "@tsix/UserLib";
import { PacketFlags } from "@common/PacketFlags";
import { SecurityAgent } from "@common/SecurityAgent";
import {
  TSSHProtocol,
  TSSHOpcode,
  TSSHChannel,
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
}

export default class TSSHDaemon {
  /** Batas sesi (pending + aktif) di seluruh daemon. Tiap sesi aktif = login + PTY (~10–25 MB). */
  static readonly MAX_SESSIONS = 32;
  /** Batas sesi per alamat sumber. Alamat bisa dipalsukan, jadi MAX_SESSIONS tetap batas utama. */
  static readonly MAX_SESSIONS_PER_SOURCE = 4;
  /** Sesi yang belum selesai handshake dibuang setelah ini (ms). */
  static readonly PENDING_TIMEOUT_MS = 15_000;

  private sessions: Map<string, Session> = new Map();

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
      await lib.std.print("Usage: tsshd [port]\nTSIX Secure Shell Daemon.\n");
      return;
    }
    const port = args.length > 0 ? parseInt(args[0]) : 24;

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
          await this.handlePacket(lib, socket, sid, raw, pkt);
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
      if (sess) {
        if (sess.active) return;
        await this.releasePty(lib, sess);
        this.sessions.delete(sid);
      } else {
        // Kuota: global (batas sebenarnya) dan per alamat sumber.
        if (this.sessions.size >= TSSHDaemon.MAX_SESSIONS) return;
        let fromSrc = 0;
        for (const s of this.sessions.values()) if (s.src === raw.src) fromSrc++;
        if (fromSrc >= TSSHDaemon.MAX_SESSIONS_PER_SOURCE) return;
      }
      const newSess: Session = {
        id: sid,
        fd,
        src: raw.src,
        port: raw.port,
        localPort: raw.localPort || raw.dstPort,
        agent: new SecurityAgent(),
        active: false,
        shellPid: -1,
        ptyId: -1,
        lastSeen: Date.now(),
      };
      this.sessions.set(sid, newSess);
      sess = newSess;

      const payload = Buffer.from(
        `${this.publicKey}::${this.fingerprint}`,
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

    if (pkt.opcode === TSSHOpcode.KEY_EXCHANGE && !sess.active) {
      try {
        const encryptedHex = pkt.payload.toString("utf8");
        const sessionKey = SecurityAgent.decryptWithPrivateKey(
          this.privateKey,
          encryptedHex,
        );
        sess.agent.setSessionKey(sessionKey);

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

    if (pkt.opcode === TSSHOpcode.CONNECT_REQ && !sess.active) {
      try {
        // Payload CONNECT_REQ sengaja DIABAIKAN. Dulu payload non-kosong
        // dijalankan langsung sebagai perintah (`tssh -c`), tapi tsshd berjalan
        // sebagai root, jadi perintah itu ikut root tanpa pernah login.
        // Sekarang setiap sesi selalu lewat /bin/login.js, yang mengautentikasi
        // dan menurunkan privilege ke user yang login.

        // Alokasi PTY on-demand (bukan slot TTY konsol yang terbatas)
        const pty = await lib.pty.alloc(24, 80);
        sess.ptyId = pty.id;

        const procInfo = await lib.shell.exec(
          // login.js adalah sidecar — menghindari preload transpiler di worker.
          "/bin/login.js",
          // `--remote`: login menolak root dengan password bawaan (SEC-20).
          ["--remote"],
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
          if (decrypted) await lib.shell.write(sess.shellPid, decrypted);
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
          await lib.shell.kill(sess.shellPid, 9);
          try {
            await lib.pty.free(sess.ptyId);
          } catch (_) { }
          this.sessions.delete(sid);
          break;
        }
      }
    }
  }

  private startBridges(lib: UserLib, sess: Session) {
    (async () => {
      try {
        // Adaptive sleep: 10ms saat ada output (responsif), 50ms saat idle
        // (hemat CPU — shell.read TTY bersifat non-blocking).
        let idle = false;
        while (sess.active) {
          const output = await lib.shell.read(sess.shellPid);
          if (output && sess.active) {
            idle = false;
            const encrypted = sess.agent.securePacketOut(output);
            const pkt = TSSHProtocol.pack(
              TSSHOpcode.DATA,
              TSSHChannel.SHELL,
              encrypted,
            );
            await lib.net.sendto(
              sess.fd,
              sess.src,
              sess.port,
              pkt,
              PacketFlags.FLAG_DATA,
              sess.localPort,
            );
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
      if (sess.active) {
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
