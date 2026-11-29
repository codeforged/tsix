import { IProgram, OSContext } from "../../lib/IProgram";
import { NetworkLib } from "../../lib/NetworkLib";

/**
 * IFCONFIG Utility
 *
 * Display (or change) MQTNL network interfaces.
 *
 *   ifconfig                 → show all interfaces + active default
 *   ifconfig -a              → same as no argument
 *   ifconfig <iface>         → make <iface> the default at RUNTIME
 *                              (deviceName "smqtnl1" or address "mactsix_2")
 *
 * The default change lives in kernel memory only: `/etc/sysconfig.conf` is NOT
 * modified and the original default returns after a reboot.
 */
export class main implements IProgram {
  async execute(os: OSContext, args: string[]): Promise<void> {
    const { std } = os;

    if (args.includes("--help") || args.includes("-h")) {
      await std.print("Usage: ifconfig [<interface>]\n\n");
      await std.print("  ifconfig                 Show all interfaces\n");
      await std.print("  ifconfig -a              Same as no argument\n");
      await std.print(
        "  ifconfig <dev|address>   Set the default interface (runtime)\n\n",
      );
      await std.print("Examples:\n");
      await std.print("  ifconfig                 Show interface status\n");
      await std.print(
        "  ifconfig smqtnl1         Use 'smqtnl1' as the default\n",
      );
      await std.print("  ifconfig mactsix_2       Address works too\n\n");
      await std.print(
        "Note: the change is in-memory (runtime) only — /etc/sysconfig.conf is\n",
      );
      await std.print("not modified, and the default is restored after a reboot.\n");
      return;
    }

    const net = new NetworkLib(os);

    // Argumen non-flag = interface/address yang mau dijadikan default.
    const target = args.find((a) => a && !a.startsWith("-"));

    if (target) {
      try {
        const res = await net.setDefaultDevice(target);
        const prev = res?.previous ?? "-";
        const next = res?.defaultDevice ?? target;
        await std.print(`✅ Default interface: ${prev} → ${next}\n`);
      } catch (e: any) {
        await std.print(`ifconfig: ${e?.message || e}\n`);
      }
      return;
    }

    const data = await net.netstat(); // Returns { interfaces: [], defaultDevice: string }

    if (!data || !data.interfaces) {
      await std.print("Failed to retrieve network statistics.\n");
      return;
    }

    for (const iface of data.interfaces) {
      const stats = iface.params;
      const statusIcon = stats.connected ? "✅ Connected" : "❌ Disconnected";
      const defaultTag =
        iface.deviceName === data.defaultDevice ? "  ⭐ default" : "";

      await std.print(`\n📡  Device:      ${iface.deviceName}${defaultTag}\n`);
      await std.print(`   Address:     ${iface.address}\n`);
      await std.print(`   Broker:      ${iface.broker}\n`);
      await std.print(`   Status:      ${statusIcon}\n`);
      await std.print(`   Uptime:      ${this.formatTime(stats.uptime)}\n`);
      await std.print(
        `   Rx/Tx:       ${this.formatBytes(stats.rxBytes)} / ${this.formatBytes(stats.txBytes)}\n`,
      );
      await std.print(`   Total bind/connections: ${stats.binds}\n`);

      // MQTNL2 (SEC-21c): lapisan jaringan terenkripsi. Tanpa ini = MQTNL 1.x.
      const m2 = (iface as any).mqtnl2;
      if (m2) {
        const d = m2.drops || {};
        const dropped = Object.values(d).reduce((a: number, b: any) => a + Number(b || 0), 0);
        await std.print(`   Network:     🔒 MQTNL2 ${m2.networkId}\n`);
        if (m2.addressConflict) {
          await std.print(`   ⚠️  Address conflict: another node on this network uses '${iface.address}' — sending is disabled\n`);
        }
        await std.print(
          `   Rejected:    ${dropped}` +
            (dropped ? ` (${Object.entries(d).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(", ")})` : "") +
            "\n",
        );
      } else if (!(stats as any).tunnel) {
        await std.print(`   Network:     ⚠️  MQTNL 1.x (no network encryption — 'sudo tsix-net create')\n`);
      }

      // Interface tunnel: tampilkan keadaan jalur supaya masalah "tidak sampai"
      // bisa dilokalisasi tanpa harus membaca log daemon.
      const tun = (stats as any).tunnel;
      if (tun) {
        const state = tun.ready ? "✅ siap" : "⏳ menunggu";
        await std.print(
          `   Tunnel:      → ${tun.peer} [${tun.mode}] ${state}` +
            `${tun.encrypted ? " 🔒" : " ⚠️  tanpa enkripsi"}\n`,
        );
        if (tun.fingerprint) {
          await std.print(`   Fingerprint: ${tun.fingerprint}\n`);
        }
        await std.print(
          `   Tunnel pkt:  keluar ${tun.tunneled} | masuk ${tun.rx} | ` +
            `diteruskan ${tun.delivered} | antri ${tun.queued}\n`,
        );
        await std.print(
          `   Dibuang:     ${tun.dropped} (hop ${tun.droppedHops}, nack ${tun.nack}) | ` +
            `lokal ${tun.loopback} | langsung ${tun.direct}\n`,
        );
        if (tun.hsRequests > 0) {
          await std.print(
            `   Handshake:   ${tun.hsRequests} permintaan, ${tun.hsOk} ok, ${tun.hsFail} gagal\n`,
          );
        }
      }
    }

    await std.print(`\n   Default Interface : ${data.defaultDevice}\n`);
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
  }

  private formatTime(ms: number): string {
    if (!ms) return "unknown";
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const hours = Math.floor(minutes / 60);

    if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds}s`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }
}
