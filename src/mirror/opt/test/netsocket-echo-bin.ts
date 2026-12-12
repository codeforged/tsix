import { Program, std, NetSocket } from "@tsix/Application";
import * as crypto from "crypto";

/**
 * NETSOCKET ECHO BIN — send every datagram back unchanged, as bytes, PLAIN.
 *
 * To test bytes and fragmentation against RIX (more than 5120 bytes is more
 * than one fragment). The size and SHA-256 of each datagram are printed, so two
 * rounds with the same hash mean that nothing changed on the way.
 *
 * On TSIX:  netsocket-echo-bin [port]                       (default 2600)
 * On RIX:   nc -a -w 3 mactsix 2600 < /bin/netconf > one
 *           nc -a -w 3 mactsix 2600 < one > two
 */

export const main = Program(async (args: string[]) => {
  const port = parseInt(args[0] || "2600", 10);

  const sock = new NetSocket({ port, protocol: "Binary" });

  sock.onData = async (pkt) => {
    const data = Buffer.isBuffer(pkt.data) ? pkt.data : Buffer.from(pkt.data);
    const hash = crypto.createHash("sha256").update(data).digest("hex");
    await std.println(
      `[RX] ${pkt.src}:${pkt.port} ${data.length} bytes, sha256 ${hash.slice(0, 16)}`,
    );
    const ok = await sock.reply(pkt, data);
    await std.println(`[TX] echo ${ok ? "OK" : "FAILED"}`);
  };
  sock.onError = (err) => {
    std.println(`[RX] error: ${err.message}`);
  };

  await sock.open();
  await std.println(`[ECHO] binary echo on port ${sock.port} (Ctrl+C to stop)`);
  await sock.waitClosed();
  await sock.close();
});
