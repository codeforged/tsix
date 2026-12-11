import { IDevice, KContext } from "./IDevice";
import { Logger } from "../../common/Logger";
import { Config } from "../../common/Config";
import { PacketFlags } from "../../common/PacketFlags";
import { SecurityAgent } from "../../common/SecurityAgent";
import { ISecurityAgent } from "../../common/ISecurityAgent";
import { AesGcmAgent } from "../../common/AesGcmAgent";
import { IMQTNLProtocol } from "../../common/protocols/IMQTNLProtocol";
import { MQTNLProtocolJSON } from "../../common/protocols/MQTNLProtocolJSON";
import { MQTNLProtocolBinary } from "../../common/protocols/MQTNLProtocolBinary";
import { MQTNLProtocolBinfeo } from "../../common/protocols/MQTNLProtocolBinfeo";
import * as mqtt from "mqtt";
import * as nodeFs from "fs";
import { NetworkKeys, deriveNetwork, senderKey } from "../../common/mqtnl2/Mqtnl2Keys";
import { FrameType, Flags as Mqtnl2Flags, Fmt, Mqtnl2Header, openFrame, sealFrame, unicastTopic } from "../../common/mqtnl2/Mqtnl2Frame";
import { ReplayWindow } from "../../common/mqtnl2/ReplayWindow";
import { Mqtnl2CounterStore } from "./Mqtnl2CounterStore";
import { NodeFirewallLoad, NodeFirewallRules, nodeFirewallBlocks } from "../../common/NodeFirewall";

/** Kredensial broker untuk satu interface (SEC-21b). */
export interface BrokerAuthOptions {
  username?: string;
  password?: string;
  /** Path HOST ke sertifikat CA (PEM). */
  caFile?: string;
}

/**
 * MQTNL2 (SEC-21c, wiki/mqtnl2-spec.md). Ada = interface memakai namespace
 * jaringan + AEAD jaringan + counter; tidak ada = MQTNL 1.x seperti dulu.
 */
export interface Mqtnl2Options {
  /** networkSecret 32 byte (hasil decode kode bergabung `tsixnet2-…`). */
  networkSecret: Buffer;
  /** File HOST untuk instanceId + counter yang tidak pernah mundur. */
  stateFile: string;
}

/** Ukuran fragmen MQTNL2: frame terbesar tetap < buffer MQTT ESP (6144 byte, spec §11). */
const MQTNL2_FRAGMENT = 5120;

interface Mqtnl2State {
  keys: NetworkKeys;
  store: Mqtnl2CounterStore;
  replay: ReplayWindow;
  senderKeys: Map<string, Buffer>;
  topicPrefix: string;
  addressConflict: boolean;
  drops: { aead: number; replay: number; "foreign-network": number; malformed: number };
  reassembly: Map<string, { total: number; parts: Map<number, Buffer>; timestamp: number; header: Mqtnl2Header }>;
}

/**
 * SIMPLE MQTNL DRIVER (/dev/smqtnl0)
 *
 * Versi "Simple" tapi mengikuti standar wire MQTNL v1.0 "Masterpiece" Bapak.
 * Kompatibel dengan ESP32 dan NOS (Standard Packet Flags & SecurityAgent).
 * UPGRADED: Mendukung Packet Fragmentation & Reassembly untuk file besar (tpkg).
 */
export class SimpleMQTNLDriver implements IDevice {
  name = "smqtnl0";

  // [LOOPBACK] Registry semua instance driver (untuk deteksi alamat lokal).
  // Dipakai supaya paket yang menuju node lokal bisa langsung di-loopback
  // tanpa harus keluar ke broker MQTT (mirip localhost).
  private static instances: SimpleMQTNLDriver[] = [];

  // [SECURITY AGENT REGISTRY] Pabrik agent enkripsi per-nama (Jalur A).
  // Driver TIDAK lagi meng-hardcode `new SecurityAgent()` — agent dipilih
  // via nama string dari ioctl UPGRADE_SECURITY. Default "chacha20".
  // Agent kustom didaftarkan lewat registerAgent() (SOP jenis enkripsi baru).
  private static agentRegistry: Map<string, () => ISecurityAgent> = new Map<
    string,
    () => ISecurityAgent
  >([
    ["chacha20", () => new SecurityAgent()],
    ["aes-gcm", () => new AesGcmAgent()],
  ]);

  /** registerAgent(): Daftarkan factory agent kustom (SOP). */
  public static registerAgent(
    name: string,
    factory: () => ISecurityAgent,
  ): void {
    SimpleMQTNLDriver.agentRegistry.set(name, factory);
  }

  /** getAgent(): Instantiate agent berdasarkan nama (default "chacha20"). */
  public static getAgent(name?: string): ISecurityAgent {
    if (name && SimpleMQTNLDriver.agentRegistry.has(name)) {
      return SimpleMQTNLDriver.agentRegistry.get(name)!();
    }
    return new SecurityAgent();
  }

  /** listAgents(): Nama semua agent enkripsi yang terdaftar di registry. */
  public static listAgents(): string[] {
    return [...SimpleMQTNLDriver.agentRegistry.keys()];
  }

  // [FIREWALL] Aturan masuk berlaku untuk semua interface; null = mati.
  private static firewallRules: NodeFirewallRules | null = null;
  private static firewallLoader: (() => Promise<NodeFirewallLoad>) | null = null;
  /** `alamat|portLokal` yang pernah kita kirimi: balasannya boleh masuk. */
  private outbound: Set<string> = new Set();
  /** `portLokal` → batas waktu menerima balasan broadcast. */
  private broadcastUntil: Map<number, number> = new Map();
  private firewallDrops = 0;

  public static setFirewallLoader(loader: () => Promise<NodeFirewallLoad>): void {
    SimpleMQTNLDriver.firewallLoader = loader;
  }

  /**
   * Muat ulang `/etc/firewall.conf`. `strict` (dipakai `fw reload`): berkas yang
   * mengandung error ditolak dan aturan lama tetap berlaku. Tanpa strict (boot):
   * baris yang sah tetap dipakai.
   */
  public static async reloadFirewall(strict = true): Promise<{ ok: boolean; active: boolean; errors: string[] }> {
    const loaded = SimpleMQTNLDriver.firewallLoader
      ? await SimpleMQTNLDriver.firewallLoader()
      : ({ status: "none" } as const);
    const errors =
      loaded.status === "error" ? [loaded.reason] : loaded.status === "ok" ? loaded.errors : [];
    const ok = errors.length === 0;
    if (ok || !strict) {
      SimpleMQTNLDriver.firewallRules = loaded.status === "ok" ? loaded.rules : null;
    }
    return { ok, active: SimpleMQTNLDriver.firewallRules !== null, errors };
  }

  /** Catat pengiriman supaya balasannya dikenali (dilepas saat port ditutup). */
  protected noteOutbound(address: string, srcPort: number): void {
    if (address === "*") {
      this.broadcastUntil.set(srcPort, Date.now() + 30000);
      return;
    }
    const key = `${address.toLowerCase()}|${srcPort}`;
    this.outbound.delete(key);
    this.outbound.add(key);
    if (this.outbound.size > 4096) this.outbound.delete(this.outbound.values().next().value as string);
  }

  /** Paket dari relay/peer yang dikonfigurasi sendiri; allow-list tidak berlaku. */
  protected isConfiguredPeer(_srcAddress: string, _dstPort: number): boolean {
    return false;
  }

  /** true = paket masuk harus dibuang. */
  private firewallDrop(srcAddress: string, dstPort: number): boolean {
    const rules = SimpleMQTNLDriver.firewallRules;
    if (!rules) return false;
    const isReply =
      this.outbound.has(`${String(srcAddress).toLowerCase()}|${dstPort}`) ||
      (this.broadcastUntil.get(dstPort) ?? 0) > Date.now() ||
      this.isConfiguredPeer(srcAddress, dstPort);
    const reason = nodeFirewallBlocks(rules, srcAddress, dstPort, isReply);
    if (!reason) return false;
    this.firewallDrops++;
    this.logger.debug(`[FIREWALL] drop ${srcAddress} -> port ${dstPort} (${reason})`);
    return true;
  }

  private client: mqtt.MqttClient | null = null;
  protected logger: Logger;
  private security: ISecurityAgent;
  private onMessageHandlers: Map<number, (data: any) => void> = new Map();
  private portProcess: Map<number, string> = new Map(); // port -> nama proses/script pemilik
  private portSecurity: Map<number, ISecurityAgent> = new Map();

  // Instance config
  private brokerUrl: string;
  /** Kredensial broker opsional (sysconfig `[iface.*] username/password/caFile`). */
  private brokerAuth: BrokerAuthOptions;
  protected localAddress: string;

  // Stats
  private rxBytes: number = 0;
  private txBytes: number = 0;
  private startTime: number = Date.now();

  // Fragmentation
  private packetSize: number = 32768; // 32KB chunks
  private receivedPackets: Map<
    string,
    { total: number; received: Map<number, Buffer | string>; timestamp: number }
  > = new Map();

  // Pluggable Protocols
  private protocols: IMQTNLProtocol[] = [];
  private activeProtocol: IMQTNLProtocol;
  private protocolRegistry: Map<string, IMQTNLProtocol> = new Map();

  // [PER-PORT PROTOCOL MODE] Port → nama protocol per-port (mis. "Binary" utk
  // OTA, "Binfeo" utk biner TERSANDI komunikasi normal). Dipakai supaya aplikasi
  // TIDAK mengubah activeProtocol GLOBAL (yang membuat aplikasi lain seperti
  // ping/scanif ikut binary). Default: kosong → semua port memakai activeProtocol (JSON).
  protected portProtocols: Map<number, string> = new Map();

  // Sniffer (bitshark): callback menangkap paket
  // TX = payload SEBELUM dienkripsi, RX = payload SETELAH dekripsi (plaintext terbaca)
  private sniffers: Array<(sniff: any) => void> = [];

  /** State MQTNL2; null = interface memakai MQTNL 1.x. */
  private net: Mqtnl2State | null = null;

  /**
   * redactBrokerUrl(): URL broker untuk log/tampilan, tanpa `user:pass@`.
   * URL bisa memuat kredensial; log boot dan `getStats()` (dibaca userland,
   * mis. ifconfig) tidak boleh membocorkannya (SEC-21b).
   */
  public static redactBrokerUrl(url: string): string {
    return String(url || "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1***@");
  }

  constructor(
    deviceName: string,
    brokerUrl: string,
    localAddress: string,
    brokerAuth: BrokerAuthOptions = {},
    mqtnl2?: Mqtnl2Options,
  ) {
    this.name = deviceName;
    this.brokerUrl = brokerUrl;
    this.brokerAuth = brokerAuth;
    this.localAddress = localAddress;

    if (mqtnl2) {
      const keys = deriveNetwork(mqtnl2.networkSecret);
      this.net = {
        keys,
        store: new Mqtnl2CounterStore(mqtnl2.stateFile),
        replay: new ReplayWindow(4096),
        senderKeys: new Map(),
        topicPrefix: `mqtnl2/${keys.networkIdText}/`,
        addressConflict: false,
        drops: { aead: 0, replay: 0, "foreign-network": 0, malformed: 0 },
        reassembly: new Map(),
      };
    }

    // Daftarkan instance untuk lookup loopback
    SimpleMQTNLDriver.instances.push(this);

    this.logger = new Logger(`SimpleMQTNL (${this.name})`);
    this.security = new SecurityAgent();

    // Initialize Protocols (Pluggable)
    this.protocols = [
      new MQTNLProtocolJSON(),
      new MQTNLProtocolBinary(),
      new MQTNLProtocolBinfeo(),
    ];
    this.activeProtocol = this.protocols[0]; // Default: JSON

    // Periodically cleanup abandoned packets (older than 1 minute)
    setInterval(() => this.cleanupExpiredPackets(), 60000);
  }

  /**
   * findLocal(): Cari driver yang memiliki alamat lokal tertentu (localAddress
   * atau nama device). Dipakai untuk loopback — paket menuju alamat ini tidak
   * perlu keluar ke broker MQTT.
   */
  public static findLocal(address: string): SimpleMQTNLDriver | undefined {
    return SimpleMQTNLDriver.instances.find(
      (d) => d.localAddress === address || d.name === address,
    );
  }

  /**
   * isBinaryProtocol(): True kalau protocol mengirim payload sebagai byte mentah
   * (Binary utk OTA, Binfeo utk biner terenkripsi). JSON → false.
   */
  private isBinaryProtocol(proto: IMQTNLProtocol): boolean {
    const n = proto.getName();
    return n === "Binary" || n === "Binfeo";
  }

  /**
   * init(ctx): Unified initialization called by Kernel.
   * Use injected boot logging functions for TSIX standard output.
   */
  public init(ctx: KContext): void {
    ctx.syslog(
      `Enabling interface '${this.name}' on ${this.localAddress} via broker: ${SimpleMQTNLDriver.redactBrokerUrl(this.brokerUrl)}` +
        (this.brokerAuth.username ? ` (user '${this.brokerAuth.username}')` : ""),
    );

    try {
      const connectOpts: mqtt.IClientOptions = {};
      if (this.brokerAuth.username) connectOpts.username = this.brokerAuth.username;
      if (this.brokerAuth.password) connectOpts.password = this.brokerAuth.password;
      if (this.brokerAuth.caFile) {
        // Path HOST (bukan VFS): sertifikat CA untuk broker TLS ber-CA sendiri.
        connectOpts.ca = nodeFs.readFileSync(this.brokerAuth.caFile);
      }
      this.client = mqtt.connect(this.brokerUrl, connectOpts);

      // Subscribe SEMPIT: hanya topik alamat sendiri + broadcast (SEC-21a),
      // sama seperti firmware tsixlib. Dulu `${prefix}#` → setiap node
      // menerima salinan semua paket semua node di broker.
      // Catatan: ini mengurangi paparan & beban, BUKAN kontrol keamanan
      // (siapa pun tetap bisa subscribe `#` dengan klien MQTT biasa).
      this.client.on("connect", () => {
        if (/[+#/]/.test(this.localAddress)) {
          this.logger.error(
            `Interface address '${this.localAddress}' contains an MQTT topic character (+ # /); packets for it cannot be received.`,
          );
        }
        if (this.net) {
          // MQTNL2: tepat dua topik di namespace jaringan (spec §3.4).
          this.client?.subscribe(`${this.net.topicPrefix}${this.localAddress}`);
          this.client?.subscribe(`${this.net.topicPrefix}*`);
          this.startAddrProbe();
          return;
        }
        for (const proto of this.protocols) {
          const prefix = proto.getTopicPrefix();
          this.client?.subscribe(`${prefix}${this.localAddress}`);
          this.client?.subscribe(`${prefix}*`);
        }
      });

      this.client.on("error", (err) => {
        this.logger.error(`MQTT Client Error: ${err.message}`);
      });

      this.client.on("message", (topic, message) => {
        this.handleIncomingMessage(topic, message);
      });
    } catch (e: any) {
      ctx.syslog(`Koneksi MQTNL Gagal: ${e.message}`);
    }
  }

  private handleIncomingMessage(topic: string, message: Buffer | string, loopback = false) {
    if (this.net) {
      this.handleMqtnl2Message(topic, Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"));
      return;
    }
    try {
      let packet: any;

      // Detect protocol by Magic Byte
      const magicByte = Buffer.isBuffer(message)
        ? message[0]
        : (message as string).charCodeAt(0);
      const proto = this.protocols.find((p) =>
        p.getMagicChars().includes(magicByte),
      );
      if (!proto) {
        this.logger.error(
          `Protocol mismatch on ${topic}. Magic: 0x${message[0].toString(16)}`,
        );
        return;
      }

      packet = proto.unpack(message);

      // --- PACKET FILTERING ---
      const localAddr = this.localAddress;

      if (
        packet.header.srcAddress === localAddr &&
        packet.header.dstAddress !== localAddr
      ) {
        return;
      }

      if (
        packet.header.dstAddress !== localAddr &&
        packet.header.dstAddress !== "*"
      ) {
        this.logger.debug(
          `[FILTER DROP] Packet for ${packet.header.dstAddress} dropped (Local: ${localAddr})`,
        );
        return;
      }

      // Sebelum apa pun menyimpan state dari paket ini. Loopback dikecualikan
      // lewat jalurnya, bukan lewat alamat sumber (yang bisa dipalsukan).
      if (!loopback && this.firewallDrop(packet.header.srcAddress, packet.header.dstPort)) return;

      // [MULTI-PROTO] Catat protocol pengirim — SETELAH filter alamat, dan
      // hanya dari paket unicast yang memang ditujukan ke kita (SEC-22).
      //   - Dulu dicatat sebelum filter: paket untuk node lain (atau broadcast)
      //     dengan srcAddress palsu bisa mengubah protocol kiriman kita ke
      //     alamat itu.
      //   - Bukan dari alamat kita SENDIRI: gema broker / loopback lokal akan
      //     menularkan "protocol kita sendiri" ke port lain yang belum di-pin
      //     (kasus N7: tssh Binfeo merusak framing channel NetFS JSON).
      // Registry ini untuk mempelajari protocol PEER, bukan diri sendiri.
      if (
        packet.header.srcAddress !== localAddr &&
        packet.header.dstAddress === localAddr
      ) {
        this.protocolRegistry.set(packet.header.srcAddress, proto);
      }

      // Stats
      this.rxBytes += message.length;

      // --- REASSEMBLY LAYER ---
      const key = `${packet.header.srcAddress}:${packet.header.srcPort}->${packet.header.dstAddress}:${packet.header.dstPort}`;

      if (!this.receivedPackets.has(key)) {
        this.receivedPackets.set(key, {
          total: packet.header.packetCount,
          received: new Map(),
          timestamp: Date.now(),
        });
      }

      const session = this.receivedPackets.get(key)!;
      session.received.set(packet.header.packetIndex, packet.payload);
      session.timestamp = Date.now();

      if (session.received.size < session.total) {
        // Progress logging for large transfers
        if (session.total > 1) {
          this.logger.debug(
            `[REASSEMBLY] Progress ${key}: ${session.received.size}/${session.total}`,
          );
        }
        return;
      }

      // All chunks arrived!
      this.receivedPackets.delete(key);

      let assembledPayload: any;
      const entries = Array.from(session.received.entries()).sort(
        (a, b) => a[0] - b[0],
      );

      if (entries.length > 0 && Buffer.isBuffer(entries[0][1])) {
        assembledPayload = Buffer.concat(entries.map((e) => e[1] as Buffer));
      } else {
        assembledPayload = entries.map((e) => e[1] as string).join("");
      }

      if (session.total > 1) {
        this.logger.debug(
          `[REASSEMBLY] Complete ${key}. Total Size: ${assembledPayload.length}`,
        );
      }

      // --- SECURITY LAYER ---
      const dstPort = packet.header.dstPort;
      const portSec = this.portSecurity.get(dstPort) || this.security;
      const isBinary = this.isBinaryProtocol(proto);
      const protoName = proto.getName();
      const isRawOta = protoName === "Binary"; // OTA: jalur string legacy

      let decryptedPayload: any;
      // Apakah `data` benar-benar hasil DEKRIPSI? Kalau driver tidak punya
      // session key utk port ini (mis. air-type server yang dekripsi manual
      // di app), `data` hanyalah passthrough ciphertext.
      let actuallyDecrypted = false;
      if (isBinary) {
        if (portSec.hasSessionKey()) {
          // Ada session key utk port ini → coba decrypt otomatis.
          // Protocol biner TERSANDI (Binfeo, bukan OTA): dekripsi ke Buffer utuh
          // supaya byte >= 0x80 tidak rusak. OTA tetap jalur string (backward compat).
          const tryRawBuffer =
            !isRawOta && typeof (portSec as any).securePacketInRawBuffer === "function";
          if (tryRawBuffer) {
            const rawBuf = (portSec as any).securePacketInRawBuffer(
              assembledPayload as Buffer,
            );
            // Buffer kosong = sukses (isi kosong); jangan dekripsi dua kali (SEC-09).
            if (rawBuf) {
              decryptedPayload = rawBuf;
              actuallyDecrypted = true;
            }
          }
          // Jalur string hanya bila jalur Buffer TIDAK dicoba: mencoba ulang paket
          // yang sama akan ditolak anti-replay dan hanya menambah kerja.
          if (decryptedPayload === undefined && !tryRawBuffer) {
            decryptedPayload = portSec.securePacketInRaw(
              assembledPayload as Buffer,
            );
            if (decryptedPayload) actuallyDecrypted = true;
          }
        } else if (Buffer.isBuffer(assembledPayload)) {
          // TANPA session key (plain/passthrough). JANGAN panggil
          // securePacketInRaw() — tanpa key ia melakukan
          // buffer.toString("utf8") yang MERUSAK byte >= 0x80 (frame
          // biner seperti TSSH, OTA, dsb) menjadi U+FFFD.
          //
          // Deteksi pintar: round-trip UTF-8.
          //  - Payload teks valid (ASCII/UTF-8) → kirim string
          //    (backward-compat utk airterm/scp/telechat/JSON dll).
          //  - Payload binary asli (byte tidak valid UTF-8) → kirim
          //    Buffer utuh supaya byte >= 0x80 tidak rusak.
          const utf8 = assembledPayload.toString("utf8");
          if (Buffer.from(utf8, "utf8").equals(assembledPayload)) {
            decryptedPayload = utf8;
          } else {
            decryptedPayload = assembledPayload;
          }
        } else {
          // Payload sudah string sejak reassembly (kasus legacy).
          decryptedPayload = assembledPayload;
        }

        // [FALLBACK] Hanya untuk OTA: kalau dekripsi gagal, izinkan payload
        // mentah (Plain Mode) supaya OTA tetap jalan. Untuk Binfeo, kegagalan
        // dekripsi = error asli → dibiarkan drop (bukan passthrough ciphertext).
        if (isRawOta && !decryptedPayload && assembledPayload.length > 0) {
          decryptedPayload = assembledPayload;
        }
      } else {
        // [PROTOCOL 1.0] Legacy path
        decryptedPayload = portSec.securePacketIn(assembledPayload as string);
        // Hanya benar 'decrypted' kalau driver punya key utk port ini
        // (portSecurity) dan hasilnya non-kosong. Tanpa key → passthrough.
        actuallyDecrypted = portSec.hasSessionKey() && !!decryptedPayload;
      }

      if (!decryptedPayload && assembledPayload.length > 0) {
        this.logger.warn(
          `[SECURITY] Decryption failed for ${Buffer.isBuffer(assembledPayload) ? "binary" : "legacy"} packet from ${packet.header.srcAddress}:${packet.header.srcPort} to port ${dstPort}.`,
        );
        return;
      }

      // [SNIFFER] RX — `data` = hasil DEKRIPSI (plaintext, terbaca langsung),
      // `raw` = yang benar-benar tiba di wire (masih encrypted). Kernel
      // memfilter siapa dapat versi mana: root → `data`, non-root → `raw`.
      this.emitSniff({
        type: "NET_SNIFF",
        dir: "RX",
        iface: this.name,
        timestamp: Date.now(),
        srcAddress: packet.header.srcAddress,
        srcPort: packet.header.srcPort,
        dstAddress: packet.header.dstAddress,
        dstPort: packet.header.dstPort,
        flag: packet.header.packetHeaderFlag,
        protocol: proto.getName(),
        size: Buffer.isBuffer(decryptedPayload)
          ? decryptedPayload.length
          : String(decryptedPayload || "").length,
        data: Buffer.isBuffer(decryptedPayload)
          ? decryptedPayload.toString("utf8")
          : decryptedPayload,
        raw: Buffer.isBuffer(assembledPayload)
          ? assembledPayload.toString("utf8")
          : assembledPayload,
        decrypted: actuallyDecrypted,
      });

      // --- INTERNAL PROTOCOL HANDLING ---
      const flag = packet.header.packetHeaderFlag;

      if (flag === PacketFlags.FLAG_PING_REQUEST && dstPort === 65535) {
        this.logger.info(
          `Responded to PING REQUEST from ${packet.header.srcAddress}`,
        );
        this.reply(packet, "", PacketFlags.FLAG_PING_REPLY);
        return;
      }

      if (flag === PacketFlags.FLAG_BROADCAST_PING && dstPort === 65534) {
        this.logger.info(
          `Responded to BROADCAST PING from ${packet.header.srcAddress}`,
        );
        this.reply(packet, "TSIX Node", PacketFlags.FLAG_BROADCAST_REPLY);
        return;
      }

      // [PORT PROBE] scanif -p: PING_REQUEST yang ditujukan ke port SERVICE
      // (bukan 65535/65534) diperlakukan sebagai probe port. Kernel membalas
      // PING_REPLY otomatis HANYA jika dstPort sedang di-bind (ada
      // handler/daemon) → artinya port "terbuka", mirip SYN-ACK di TCP.
      // Tanpa ini daemon tidak pernah membalas probe acak sehingga scan port
      // selalu tampak kosong/closed.
      if (
        flag === PacketFlags.FLAG_PING_REQUEST &&
        dstPort !== 65535 &&
        dstPort !== 65534 &&
        this.onMessageHandlers.has(dstPort)
      ) {
        this.logger.info(
          `[PORT PROBE] ${packet.header.srcAddress} -> port ${dstPort}: OPEN`,
        );
        this.reply(packet, "", PacketFlags.FLAG_PING_REPLY);
        return; // Probe dijawab kernel — jangan diteruskan ke daemon
      }

      // --- USERLAND DISPATCH ---
      const handler = this.onMessageHandlers.get(packet.header.dstPort);
      if (handler) {
        const messageObj = {
          src: packet.header.srcAddress,
          port: packet.header.srcPort,
          localPort: packet.header.dstPort,
          data: decryptedPayload,
          isBinary: isBinary,
          // `flag` diteruskan supaya relay/daemon bisa membedakan DATA dari
          // PING_REPLY/BROADCAST (dipakai jalur tunnel). Properti tambahan —
          // pemakai lama tidak terpengaruh.
          flag: packet.header.packetHeaderFlag,
          ts: Date.now(),
        };

        // [EMERGENCY LOG] Track if flag survives
        this.logger.info(
          `[DISPATCH] Port ${packet.header.dstPort}, BinaryFlag: ${isBinary}`,
        );

        handler(messageObj);
      }
    } catch (e: any) {
      this.logger.error(`Malformatted packet on ${topic}: ${e.message}`);
    }
  }

  private cleanupExpiredPackets() {
    const now = Date.now();
    const ttl = 30000; // 30 seconds for abandoned chunks
    if (this.net) {
      for (const [key, entry] of this.net.reassembly.entries()) {
        if (now - entry.timestamp > ttl) this.net.reassembly.delete(key);
      }
    }
    for (const [key, session] of this.receivedPackets.entries()) {
      if (now - session.timestamp > ttl) {
        this.logger.warn(
          `[REASSEMBLY] Dropped incomplete packet from ${key} (TTL Expired)`,
        );
        this.receivedPackets.delete(key);
      }
    }
  }

  private reply(originalPacket: any, data: any, flag: PacketFlags) {
    const addr = originalPacket.header.srcAddress;
    const port = originalPacket.header.srcPort;
    this.send(addr, port, data, flag, 65535); // Standard system port
  }

  public registerHandler(port: number, handler: (data: any) => void) {
    this.onMessageHandlers.set(port, handler);
  }

  /**
   * deliverLocal(): Serahkan payload ke handler userland pada port LOKAL,
   * dengan identitas pengirim yang ditentukan pemanggil.
   *
   * Ini jalur "inject" yang dipakai device turunan (mis. SimpleMQTNLDriverTunnel)
   * ketika paket datang lewat jalur alternatif: payload sudah di-decode di luar
   * mesin RX normal, tetapi aplikasi tetap harus menerimanya seolah-olah datang
   * dari node aslinya. Tanpa method ini, satu-satunya cara adalah `send()` —
   * yang selalu menimpa `srcAddress` jadi alamat lokal (identitas asli hilang).
   *
   * Penting: TIDAK ada dekripsi/enkripsi di sini. Pemanggil bertanggung jawab
   * menyerahkan payload yang sudah plaintext.
   *
   * @returns true kalau ada handler yang menerima paket.
   */
  public deliverLocal(
    srcAddress: string,
    srcPort: number,
    dstPort: number,
    data: any,
    isBinary: boolean = false,
    flag: number = PacketFlags.FLAG_DATA,
  ): boolean {
    const handler = this.onMessageHandlers.get(dstPort);
    if (!handler || this.firewallDrop(srcAddress, dstPort)) return false;

    handler({
      src: srcAddress,
      port: srcPort,
      localPort: dstPort,
      data,
      isBinary,
      flag,
      ts: Date.now(),
    });
    return true;
  }

  /**
   * bindProcess(): Catat nama proses/script yang meng-bind port ini (dipanggil
   * kernel saat syscall BIND). Dipakai netstat lokal (`scanif -l`) untuk
   * menampilkan pemilik tiap port, mirip `netstat -ltnp`.
   */
  public bindProcess(port: number, procName: string) {
    this.portProcess.set(port, procName);
  }

  /**
   * onSniff(): Daftarkan callback sniffer untuk interface ini (dipanggil kernel).
   */
  public onSniff(cb: (sniff: any) => void) {
    this.sniffers.push(cb);
  }

  /** emitSniff(): Sebarkan paket ke semua callback sniffer (TX/RX). */
  private emitSniff(sniff: any) {
    for (const cb of this.sniffers) {
      try {
        cb(sniff);
      } catch (_) {
        /* ignore */
      }
    }
  }

  public unregisterHandler(port: number) {
    this.onMessageHandlers.delete(port);
    this.portProcess.delete(port);
    this.broadcastUntil.delete(port);
    for (const key of this.outbound) {
      if (key.endsWith(`|${port}`)) this.outbound.delete(key);
    }
    this.unregisterPortSecurity(port); // Prevent security settings from persisting
    // Pin protocol per-port juga harus dibuang: PortManager melepas nomor port
    // ini saat CLOSE, jadi nomor itu bisa dipakai ulang — kalau pin-nya
    // tertinggal, socket baru mewarisi framing lama (mis. Binfeo) padahal dia
    // minta JSON.
    this.portProtocols.delete(port);
    this.logger.debug(`Handler for port ${port} unregistered.`);
  }

  /**
   * unregisterPortSecurity(): Reset security settings for a specific port.
   */
  public unregisterPortSecurity(port: number) {
    if (this.portSecurity.has(port)) {
      this.portSecurity.delete(port);
      this.logger.debug(`Security settings for port ${port} cleared.`);
    }
  }

  protected getPortSecurityAgent(port: number): ISecurityAgent {
    return this.portSecurity.get(port) || this.security;
  }

  public async send(
    address: string,
    port: number,
    data: any,
    flag: PacketFlags = PacketFlags.FLAG_DATA,
    srcPort: number = 0,
  ) {
    // [LOOPBACK] Reserved alias "localhost" selalu menunjuk ke interface
    // pengirim sendiri — mirip localhost di OS sungguhan.
    if (address === "localhost") {
      address = this.localAddress;
    }

    // [LOOPBACK] Kalau tujuan adalah alamat lokal (milik node ini), kirim
    // langsung ke receiver tanpa keluar ke broker MQTT. Aplikasi userland
    // tetap menganggapnya sebagai node MQTN biasa.
    const localTarget = SimpleMQTNLDriver.findLocal(address);
    if (!localTarget) this.noteOutbound(address, srcPort);

    // Cek koneksi hanya untuk paket yang benar-benar keluar ke broker.
    if (!localTarget && (!this.client || !this.client.connected)) return false;

    let payload = data;
    let incoming = data;

    // [DEEP INSPECTION] Handle strings that are actually stringified decomposed buffers
    if (
      typeof incoming === "string" &&
      incoming.startsWith('{"') &&
      incoming.includes('"0":')
    ) {
      try {
        const parsed = JSON.parse(incoming);
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed[0] === "number"
        ) {
          incoming = parsed;
        }
      } catch (e) {
        // Not a valid JSON or not a buffer object, ignore
      }
    }

    // [RECONSTRUCT] Fix decomposed Buffers that converted to POJOs during transit
    if (
      incoming &&
      typeof incoming === "object" &&
      !Buffer.isBuffer(incoming)
    ) {
      if (
        (incoming as any).type === "Buffer" &&
        Array.isArray((incoming as any).data)
      ) {
        payload = Buffer.from((incoming as any).data);
      } else if (typeof (incoming as any)[0] === "number") {
        // It's a numbered object like {"0":85, "1":0...}
        payload = Buffer.from(Object.values(incoming) as number[]);
      } else {
        payload = JSON.stringify(incoming);
      }
    } else {
      payload = incoming;
    }

    // Final safety stringification for non-buffers if they escaped the logic above
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) {
      payload = JSON.stringify(payload);
    }

    if (this.net) {
      return this.sendMqtnl2(address, port, payload, flag, srcPort, localTarget);
    }

    // --- PROTOCOL SELECTION ---
    // Prioritas:
    //   1. Override per-port EKSPLISIT (portProtocols — dipasang NetSocket
    //      lewat opsi `binary`/`protocol`, juga tssh/scanif/dll) → wire
    //      protocol deterministik, TIDAK bisa di-override protocolRegistry
    //      (protocol "terakhir dipakai" peer). Tanpa ini, sekali ada trafik
    //      Binfeo ke suatu alamat, socket JSON ikut ter-broadcast sbg Binfeo.
    //   2. Tanpa override: protocolRegistry (protocol terakhir dipakai peer)
    //      — supaya balasan mengikuti protocol peer (mis. routing ping/server).
    //   3. Fallback terakhir: activeProtocol global (default JSON).
    const perPortName = this.portProtocols.get(srcPort);
    const explicitProto = perPortName
      ? this.protocols.find((p) => p.getName() === perPortName)
      : undefined;
    // `Binary` (OTA) melewati enkripsi driver. Protocol yang dipelajari dari
    // jaringan (registry) tidak boleh menurunkan port yang punya session key
    // ke Binary (SEC-22). Port tanpa session key (mis. otad, yang membalas ESP
    // lewat mqtnl@1.1 tanpa pin) tetap boleh mengikuti peer seperti dulu.
    const learned = this.protocolRegistry.get(address);
    const srcPortSecured = (this.portSecurity.get(srcPort) || this.security).hasSessionKey();
    const learnedSafe =
      learned && !(learned.getName() === "Binary" && srcPortSecured) ? learned : undefined;
    const protocol =
      explicitProto ??
      learnedSafe ??
      this.activeProtocol;
    const protocolName = protocol.getName();
    const useRaw = protocolName === "Binary"; // OTA: bypass enkripsi
    const isBinfeo = protocolName === "Binfeo"; // biner TERSANDI
    const prefix = protocol.getTopicPrefix();

    // Security: Prioritize specific local port (e.g., 4000 for otad) then fallback to global
    let portSec = this.portSecurity.get(srcPort);
    if (!portSec) portSec = this.security;

    let securedPayload: any;
    if (useRaw) {
      // [BYPASS SECURITY] OTA: JANGAN tambah overhead enkripsi — panjang byte
      // harus persis sesuai ekspektasi receiver (mis. alignment flash OTA).
      securedPayload = payload;
    } else if (isBinfeo) {
      // Binfeo: biner TERSANDI untuk komunikasi normal. Enkripsi kalau ada
      // session key utk srcPort; kalau belum (handshake), kirim byte mentah.
      const enc = portSec.securePacketOutRaw?.(payload) ?? payload;
      securedPayload = Buffer.isBuffer(enc) ? enc : payload;
    } else {
      // Serialisasi DULU, baru enkripsi. Dulu Buffer di jalur ini keluar
      // sebagai JSON.stringify(buffer) tanpa enkripsi walaupun port punya
      // session key (SEC-23). Tanpa session key securePacketOut() hanya
      // meneruskan teksnya, jadi wire tetap sama seperti sebelumnya.
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      securedPayload = portSec.securePacketOut(text);
    }

    // [SNIFFER] TX — `data` = payload SEBELUM enkripsi (plaintext), `raw` = yang
    // benar-benar keluar ke wire (encrypted). Kernel memfilter siapa dapat versi
    // mana: root → `data` (plain), non-root → `raw` (encrypted).
    this.emitSniff({
      type: "NET_SNIFF",
      dir: "TX",
      iface: this.name,
      timestamp: Date.now(),
      srcAddress: this.localAddress,
      srcPort,
      dstAddress: address,
      dstPort: port,
      flag,
      protocol: protocol.getName(),
      size: Buffer.isBuffer(payload) ? payload.length : String(payload).length,
      data: Buffer.isBuffer(payload) ? payload.toString("utf8") : payload,
      raw: Buffer.isBuffer(securedPayload)
        ? securedPayload.toString("utf8")
        : securedPayload,
      // TX: `data` = plaintext hanya kalau driver akan mengenkripsi (punya key
      // utk srcPort). Tanpa key (mis. air-type server kirim ciphertext manual),
      // `data` sebenarnya ciphertext → decrypted:false.
      decrypted: portSec.hasSessionKey(),
    });

    // --- FRAGMENTATION LAYER ---
    const chunks: (string | Buffer)[] = [];
    if (securedPayload.length === 0) {
      chunks.push(this.isBinaryProtocol(protocol) ? Buffer.alloc(0) : "");
    } else {
      for (let i = 0; i < securedPayload.length; i += this.packetSize) {
        if (typeof securedPayload === "string") {
          chunks.push(securedPayload.substring(i, i + this.packetSize));
        } else {
          chunks.push(securedPayload.subarray(i, i + this.packetSize));
        }
      }
    }

    const packetCount = chunks.length;
    const topic = `${prefix}${address}`;

    if (packetCount > 1) {
      this.logger.debug(
        `[FRAGMENTATION] Sending ${securedPayload.length} bytes in ${packetCount} chunks...`,
      );
    }

    for (let i = 0; i < packetCount; i++) {
      const packet = {
        header: {
          srcAddress: this.localAddress,
          srcPort: srcPort,
          dstAddress: address,
          dstPort: port,
          packetCount: packetCount,
          packetIndex: i,
          dataSize: securedPayload.length,
          packetHeaderFlag: flag,
          forwarded: 0,
        },
        payload: chunks[i],
      };

      const payloadBuffer = protocol.pack(packet);
      this.txBytes += payloadBuffer.length;

      if (localTarget) {
        // [LOOPBACK] Langsung serahkan ke receiver driver lokal (tanpa broker)
        this.logger.info(
          `[DRIVER] MQTNL LOOPBACK -> ${address} (${payloadBuffer.length} bytes)`,
        );
        localTarget.handleIncomingMessage(topic, payloadBuffer, true);
      } else {
        // Promise-based publish to ensure it's on the wire before returning
        await new Promise((resolve) => {
          this.logger.info(
            `[DRIVER] MQTNL Publish to ${topic} (${payloadBuffer.length} bytes)`,
          );
          this.client!.publish(
            topic,
            payloadBuffer,
            { qos: 0, retain: false },
            (err) => {
              if (err) this.logger.error(`MQTT Publish error: ${err.message}`);
              resolve(true);
            },
          );
        });
      }
    }

    return true;
  }

  // ==================== MQTNL2 (SEC-21c, wiki/mqtnl2-spec.md) ====================

  private mqtnl2SenderKey(src: string): Buffer {
    const net = this.net!;
    let key = net.senderKeys.get(src);
    if (!key) {
      key = senderKey(net.keys.networkKey, src);
      if (net.senderKeys.size >= 1024) net.senderKeys.delete(net.senderKeys.keys().next().value as string);
      net.senderKeys.set(src, key);
    }
    return key;
  }

  private mqtnl2Drop(reason: keyof Mqtnl2State["drops"], topic: string, src?: string) {
    const net = this.net!;
    net.drops[reason]++;
    this.logger.debug(`[MQTNL2] drop ${reason} on ${topic}${src ? ` (src ${src})` : ""}`);
    this.emitSniff({
      type: "NET_DROP",
      iface: this.name,
      timestamp: Date.now(),
      reason,
      topic,
      srcAddress: src,
      networkId: net.keys.networkIdText,
    });
  }

  /** Frame dari broker: verifikasi PALING AWAL, sebelum apa pun (spec §6). */
  private handleMqtnl2Message(topic: string, raw: Buffer) {
    const net = this.net!;
    try {
      if (!topic.startsWith(net.topicPrefix)) return this.mqtnl2Drop("foreign-network", topic);
      const r = openFrame(raw, topic, (src) => this.mqtnl2SenderKey(src));
      if (!r.ok) return this.mqtnl2Drop(r.reason, topic, r.header?.src);
      const h = r.frame.header;
      if (topic !== `${net.topicPrefix}${h.dst}`) return this.mqtnl2Drop("malformed", topic, h.src);
      const replayKey = `${h.src}|${h.instanceId}`;
      if (!net.replay.check(replayKey, h.counter)) return this.mqtnl2Drop("replay", topic, h.src);
      net.replay.accept(replayKey, h.counter);
      // Gema frame milik sendiri (broadcast / probe yang kembali dari broker).
      if (h.src === this.localAddress && h.instanceId === net.store.instanceId) return;
      this.rxBytes += raw.length;
      this.mqtnl2Receive(h, r.frame.payload, raw);
    } catch (e: any) {
      this.logger.error(`MQTNL2 frame error on ${topic}: ${e.message}`);
    }
  }

  /** Frame terverifikasi (atau loopback lokal): ADDR_*, filter alamat, reassembly. */
  private mqtnl2Receive(h: Mqtnl2Header, payload: Buffer, raw?: Buffer, loopback = false) {
    const net = this.net!;

    if (h.type === FrameType.ADDR_PROBE) {
      // Anggota lain ingin memakai alamat kita → beri tahu (spec §7).
      if (payload.toString("utf8") === this.localAddress && h.instanceId !== net.store.instanceId && !net.addressConflict) {
        const owner = Buffer.alloc(4);
        owner.writeUInt32LE(net.store.instanceId >>> 0);
        this.logger.warn(`[MQTNL2] Alamat '${this.localAddress}' diminta instance lain (${h.instanceId.toString(16)}); kirim ADDR_CONFLICT.`);
        this.emitMqtnl2Frame(this.localAddress, FrameType.ADDR_CONFLICT, Fmt.BYTES, 0, owner, 0, 0, 1, 0, owner.length);
      }
      return;
    }
    if (h.type === FrameType.ADDR_CONFLICT) {
      if (h.dst === this.localAddress && h.src === this.localAddress && h.instanceId !== net.store.instanceId) {
        if (!net.addressConflict) {
          this.logger.error(
            `[MQTNL2] ALAMAT GANDA: '${this.localAddress}' sudah dipakai node lain di jaringan ini. ` +
              `Interface ${this.name} berhenti mengirim; ganti alamat (hostname) node ini.`,
          );
        }
        net.addressConflict = true;
      }
      return;
    }

    if (h.dst !== this.localAddress && h.dst !== "*") return;
    if (!loopback && this.firewallDrop(h.src, h.dstPort)) return;

    let assembled: Buffer;
    if (h.fragCount === 1) {
      assembled = payload;
    } else {
      const key = `${h.src}|${h.instanceId}|${h.srcPort}->${h.dstPort}|${h.totalSize}|${h.fragCount}`;
      let entry = net.reassembly.get(key);
      if (!entry) {
        entry = { total: h.fragCount, parts: new Map(), timestamp: Date.now(), header: h };
        net.reassembly.set(key, entry);
      }
      entry.parts.set(h.fragIndex, payload);
      entry.timestamp = Date.now();
      if (entry.parts.size < entry.total) return;
      net.reassembly.delete(key);
      assembled = Buffer.concat([...entry.parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]));
      if (assembled.length !== h.totalSize) {
        this.logger.warn(`[MQTNL2] reassembly ${key}: ukuran ${assembled.length} != ${h.totalSize}, dibuang`);
        return;
      }
    }
    this.mqtnl2Deliver(h, assembled, raw);
  }

  /** Lapisan sesi per port + sniffer + ping + dispatch (semantik sama dengan 1.x). */
  private mqtnl2Deliver(h: Mqtnl2Header, assembled: Buffer, raw?: Buffer) {
    const net = this.net!;
    const isBytes = h.fmt === Fmt.BYTES;
    const dstPort = h.dstPort;
    const portSec = this.portSecurity.get(dstPort) || this.security;

    let data: any;
    let decrypted = false;
    if (isBytes) {
      if (portSec.hasSessionKey()) {
        const rawFn = (portSec as any).securePacketInRawBuffer;
        if (typeof rawFn === "function") {
          const b = rawFn.call(portSec, assembled);
          // Buffer kosong = dekripsi SUKSES dengan isi kosong. Jangan coba dekripsi
          // kedua kali: anti-replay (SEC-09) akan menolaknya sebagai replay.
          if (b) {
            data = b;
            decrypted = true;
          }
        }
        if (data === undefined && typeof rawFn !== "function") {
          const s = portSec.securePacketInRaw(assembled);
          if (s) {
            data = s;
            decrypted = true;
          }
        }
      } else {
        // Tanpa kunci sesi: teks valid → string, selain itu Buffer utuh (sama dengan 1.x).
        const utf8 = assembled.toString("utf8");
        data = Buffer.from(utf8, "utf8").equals(assembled) ? utf8 : assembled;
      }
    } else {
      data = portSec.securePacketIn(assembled.toString("utf8"));
      decrypted = portSec.hasSessionKey() && !!data;
    }

    if (!data && assembled.length > 0) {
      this.logger.warn(`[SECURITY] Session decryption failed for frame from ${h.src}:${h.srcPort} to port ${dstPort}.`);
      return;
    }

    this.emitSniff({
      type: "NET_SNIFF",
      dir: "RX",
      iface: this.name,
      timestamp: Date.now(),
      srcAddress: h.src,
      srcPort: h.srcPort,
      dstAddress: h.dst,
      dstPort,
      flag: h.type,
      protocol: isBytes ? "MQTNL2/bytes" : "MQTNL2/text",
      size: Buffer.isBuffer(data) ? data.length : String(data || "").length,
      data: Buffer.isBuffer(data) ? data.toString("utf8") : data,
      // `raw` = frame di wire (ciphertext jaringan). Sniffer non-root hanya dapat ini.
      raw: raw ? raw.toString("hex") : undefined,
      decrypted,
      networkId: net.keys.networkIdText,
      instanceId: h.instanceId,
      counter: h.counter.toString(),
      fmt: h.fmt,
    });

    const pkt = { header: { srcAddress: h.src, srcPort: h.srcPort } };
    if (h.type === PacketFlags.FLAG_PING_REQUEST && dstPort === 65535) {
      this.reply(pkt, "", PacketFlags.FLAG_PING_REPLY);
      return;
    }
    if (h.type === PacketFlags.FLAG_BROADCAST_PING && dstPort === 65534) {
      this.reply(pkt, "TSIX Node", PacketFlags.FLAG_BROADCAST_REPLY);
      return;
    }
    if (h.type === PacketFlags.FLAG_PING_REQUEST && this.onMessageHandlers.has(dstPort)) {
      this.reply(pkt, "", PacketFlags.FLAG_PING_REPLY);
      return;
    }

    const handler = this.onMessageHandlers.get(dstPort);
    if (handler) {
      handler({
        src: h.src,
        port: h.srcPort,
        localPort: dstPort,
        data,
        isBinary: isBytes,
        flag: h.type,
        ts: Date.now(),
      });
    }
  }

  /** Kirim satu frame MQTNL2 (sudah difragmentasi) ke broker atau loopback lokal. */
  private emitMqtnl2Frame(
    dst: string,
    type: number,
    fmt: number,
    flags: number,
    chunk: Buffer,
    srcPort: number,
    dstPort: number,
    fragCount: number,
    fragIndex: number,
    totalSize: number,
    localTarget?: SimpleMQTNLDriver,
  ): Buffer | null {
    const net = this.net!;
    const header: Mqtnl2Header = {
      type: type & 0xff,
      fmt,
      flags,
      instanceId: net.store.instanceId,
      counter: net.store.next(),
      src: this.localAddress,
      dst,
      srcPort,
      dstPort,
      fragCount,
      fragIndex,
      totalSize,
    };
    if (localTarget) {
      // Loopback di proses yang sama: tidak lewat broker, jadi tidak perlu AEAD jaringan.
      localTarget.mqtnl2Receive(header, chunk, undefined, true);
      return null;
    }
    const topic = unicastTopic(net.keys.networkIdText, dst);
    const wire = sealFrame({ header, payload: chunk }, this.mqtnl2SenderKey(this.localAddress), topic);
    this.txBytes += wire.length;
    this.client?.publish(topic, wire, { qos: 0, retain: false }, (err) => {
      if (err) this.logger.error(`MQTT Publish error: ${err.message}`);
    });
    return wire;
  }

  private async sendMqtnl2(
    address: string,
    port: number,
    payload: any,
    flag: number,
    srcPort: number,
    localTarget?: SimpleMQTNLDriver,
  ): Promise<boolean> {
    const net = this.net!;
    if (net.addressConflict) {
      this.logger.error(`[MQTNL2] Interface ${this.name} tidak mengirim: alamat '${this.localAddress}' ganda di jaringan.`);
      return false;
    }
    if (localTarget && !localTarget.net) {
      this.logger.warn(`[MQTNL2] Loopback ke ${address} (MQTNL 1.x) tidak didukung dari interface MQTNL2.`);
      return false;
    }

    // Format + lapisan sesi per port (pin protokol 1.x dipertahankan maknanya).
    const pin = this.portProtocols.get(srcPort);
    const portSec = this.portSecurity.get(srcPort) || this.security;
    let bytes: boolean;
    let session: boolean;
    if (pin === "Binary") {
      bytes = true; // OTA: byte persis, tanpa lapisan sesi
      session = false;
    } else if (pin === "Binfeo") {
      bytes = true;
      session = true;
    } else if (pin === "JSON") {
      bytes = false;
      session = true;
    } else {
      bytes = Buffer.isBuffer(payload);
      session = true;
    }

    let body: Buffer;
    let sessionApplied = false;
    if (bytes) {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
      const enc = session && portSec.hasSessionKey() ? (portSec as any).securePacketOutRaw?.(buf) : undefined;
      sessionApplied = Buffer.isBuffer(enc);
      body = sessionApplied ? enc : buf;
    } else {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      body = Buffer.from(portSec.securePacketOut(text), "utf8");
      sessionApplied = portSec.hasSessionKey();
    }

    const chunks: Buffer[] = [];
    if (body.length === 0) chunks.push(Buffer.alloc(0));
    for (let i = 0; i < body.length; i += MQTNL2_FRAGMENT) chunks.push(body.subarray(i, i + MQTNL2_FRAGMENT));

    const fmt = bytes ? Fmt.BYTES : Fmt.TEXT;
    const flags = sessionApplied ? Mqtnl2Flags.SESSION_ENCRYPTED : 0;
    let firstWire: Buffer | null = null;
    try {
      for (let i = 0; i < chunks.length; i++) {
        const w = this.emitMqtnl2Frame(address, flag, fmt, flags, chunks[i], srcPort, port, chunks.length, i, body.length, localTarget);
        if (i === 0) firstWire = w;
      }
    } catch (e: any) {
      this.logger.error(`[MQTNL2] gagal mengirim ke ${address}: ${e.message}`);
      return false;
    }

    this.emitSniff({
      type: "NET_SNIFF",
      dir: "TX",
      iface: this.name,
      timestamp: Date.now(),
      srcAddress: this.localAddress,
      srcPort,
      dstAddress: address,
      dstPort: port,
      flag,
      protocol: bytes ? "MQTNL2/bytes" : "MQTNL2/text",
      size: Buffer.isBuffer(payload) ? payload.length : String(payload).length,
      data: Buffer.isBuffer(payload) ? payload.toString("utf8") : payload,
      raw: firstWire ? firstWire.toString("hex") : undefined,
      decrypted: portSec.hasSessionKey(),
      networkId: net.keys.networkIdText,
      instanceId: net.store.instanceId,
      fmt,
    });
    return true;
  }

  /** ADDR_PROBE x3, jarak 1 detik, saat interface tersambung (spec §7). */
  private startAddrProbe() {
    const probe = Buffer.from(this.localAddress, "utf8");
    for (let i = 0; i < 3; i++) {
      const t = setTimeout(() => {
        if (!this.net || this.net.addressConflict) return;
        try {
          this.emitMqtnl2Frame("*", FrameType.ADDR_PROBE, Fmt.TEXT, 0, probe, 0, 0, 1, 0, probe.length);
        } catch (e: any) {
          this.logger.error(`[MQTNL2] ADDR_PROBE gagal: ${e.message}`);
        }
      }, i * 1000);
      (t as any).unref?.();
    }
  }

  public getStats() {
    return {
      ...(this.net
        ? {
            mqtnl2: {
              networkId: this.net.keys.networkIdText,
              instanceId: this.net.store.instanceId,
              addressConflict: this.net.addressConflict,
              drops: { ...this.net.drops },
            },
          }
        : {}),
      firewall: { active: SimpleMQTNLDriver.firewallRules !== null, drops: this.firewallDrops },
      deviceName: this.name,
      address: this.localAddress,
      broker: SimpleMQTNLDriver.redactBrokerUrl(this.brokerUrl),
      params: {
        connected: this.client?.connected || false,
        rxBytes: this.rxBytes,
        txBytes: this.txBytes,
        uptime: Date.now() - this.startTime,
        binds: this.onMessageHandlers.size,
        // Daftar port yang sedang di-bind (listening) di interface ini beserta
        // nama proses/script pemiliknya (dipakai `scanif -l`, mirip
        // `netstat -ltnp`). Kernel tahu persis port mana yang punya
        // handler/daemon (beda dengan scan remote yang harus mencoba satu2).
        boundPorts: [...this.onMessageHandlers.keys()]
          .sort((a, b) => a - b)
          .map((p) => ({
            port: p,
            proc: this.portProcess.get(p) || "",
          })),
      },
    };
  }

  public read(): any {
    return null;
  }
  public write(_data: any): boolean {
    return false;
  }
  public ioctl(cmd: number, arg: any): any {
    // SMQTNL_IOCTL_FIREWALL_RELOAD: tanpa argumen; hanya membaca ulang berkas
    // milik root, jadi pemanggil tidak bisa memasukkan aturan sendiri.
    if (cmd === 0x1003) return SimpleMQTNLDriver.reloadFirewall();
    if (cmd === 0x1001) {
      // SMQTNL_IOCTL_UPGRADE_SECURITY
      const { port, sessionKey, agent } = arg as {
        port?: number;
        sessionKey?: any;
        agent?: string;
      };
      if (port && sessionKey) {
        // Agent dipilih via nama (default "chacha20") — bukan hardcode.
        const agentInstance = SimpleMQTNLDriver.getAgent(agent);
        agentInstance.setSessionKey(sessionKey);
        this.portSecurity.set(port, agentInstance);
        this.logger.info(
          `✅ SECURITY UPGRADED for port ${port}. Agent=${agent || "chacha20"} is now ACTIVE.`,
        );
        return true;
      }
    }
    if (cmd === 0x1002) {
      // SMQTNL_IOCTL_SET_BINARY_MODE — pilih protocol per-port.
      // Bentuk per-port: { port, protocol?: "<nama>" } → set protocol port tsb
      // (mis. "Binary" utk OTA, "Binfeo" utk biner terenkripsi). Tanpa nama →
      // default "Binary" (backward compat). { port, enabled: false } → kembali
      // ke protocol default (JSON). TIDAK mengubah activeProtocol GLOBAL.
      if (
        arg &&
        typeof arg === "object" &&
        typeof (arg as any).port === "number"
      ) {
        const { port, protocol } = arg as { port: number; protocol?: string };
        if ((arg as any).enabled === false) {
          this.portProtocols.delete(port);
          this.logger.info(
            `Interface ${this.name} port ${port} -> protocol default (per-port override off)`,
          );
        } else {
          const name =
            typeof protocol === "string" && protocol.length > 0
              ? protocol
              : "Binary";
          this.portProtocols.set(port, name);
          this.logger.info(
            `Interface ${this.name} port ${port} -> protocol ${name} (per-port)`,
          );
        }
        return true;
      }

      // Bentuk global (boolean) — backward compat (send-bin/recv-bin/demo).
      const mode = !!arg;
      this.activeProtocol = mode
        ? this.protocols.find((p) => p.getName() === "Binary")!
        : this.protocols.find((p) => p.getName() === "JSON")!;

      this.logger.info(
        `Interface ${this.name} protocol switched to: ${this.activeProtocol.getName()}`,
      );
      return true;
    }
    return true;
  }
}

export default SimpleMQTNLDriver;
