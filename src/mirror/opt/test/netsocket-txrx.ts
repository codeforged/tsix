import { Program, std, NetSocket } from "@tsix/Application";

/**
 * NETSOCKET TXRX — two-way test against `nc -l` on RIX, PLAIN.
 *
 * No `upgradeSecurity()`: RIX does not speak the per-port session encryption.
 * The frames are still encrypted by the MQTNL2 network key.
 *
 *   1. open a socket on a random port
 *   2. send a numbered line every 2 s, `count` times
 *   3. print everything that comes back, and answer it with "diterima: ..."
 *      so that what is typed into `nc -l` visibly arrives here
 *
 * On RIX:   nc -l 9000
 * On TSIX:  netsocket-txrx [address] [port] [count]
 *           (default: rix 9000 5). Ctrl+C to stop.
 */

const green = "\x1b[92m";
const yellow = "\x1b[93m";
const red = "\x1b[91m";
const reset = "\x1b[0m";

export const main = Program(async (args: string[]) => {
  const targetAddr = args[0] || "rix";
  const targetPort = parseInt(args[1] || "9000", 10);
  const count = parseInt(args[2] || "5", 10);

  const sock = new NetSocket({ port: 0, protocol: "JSON" });

  // Set onData BEFORE open(), or the receive loop never starts.
  sock.onData = async (pkt) => {
    const text = String(pkt.data).replace(/\n$/, "");
    await std.println(`${yellow}[RX] ${pkt.src}:${pkt.port} -> ${text}${reset}`);
    // nc never answers by itself, so this cannot ping-pong forever.
    await sock.reply(pkt, `diterima: ${text}`);
  };
  sock.onError = (err) => {
    std.println(`${red}[RX] error: ${err.message}${reset}`);
  };

  await sock.open();
  await std.println(
    `${green}[TXRX] local port ${sock.port}, PLAIN, to ${targetAddr}:${targetPort}${reset}`,
  );

  let seq = 0;
  const timer = setInterval(async () => {
    seq += 1;
    const msg = `halo dari netsocket-txrx #${seq}`;
    const ok = await sock.sendTo(targetAddr, targetPort, msg);
    await std.println(
      `${ok ? green : red}[TX] ${ok ? "OK" : "FAILED"}  ${msg}${reset}`,
    );
    if (seq >= count) {
      clearInterval(timer);
      await std.println(`${green}[TXRX] done sending, still listening (Ctrl+C)${reset}`);
    }
  }, 2000);

  await sock.waitClosed();
  clearInterval(timer);
  await sock.close();
});
