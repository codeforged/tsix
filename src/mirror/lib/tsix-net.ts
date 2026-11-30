import {
    CodeFs,
    MQTNL2_DIR,
    isValidDeviceName,
    loadNetworkCode,
    mqtnl2AddressProblem,
    networkCodePath,
    removeNetworkCode,
    saveNetworkCode,
} from "@common/mqtnl2/NetworkCodeFile";
import { decodeJoinCode, deriveNetwork, encodeJoinCode, generateNetworkSecret } from "@common/mqtnl2/Mqtnl2Keys";
import { encodeQr, qrToTerminal } from "@common/QrCode";

/**
 * tsix-net — kelola keanggotaan jaringan MQTNL2 node ini (SEC-21c).
 *
 * Kode bergabung per interface disimpan di VFS `/etc/mqtnl2/<iface>.code`
 * (root 0600) dan dibaca kernel saat boot. Perubahan berlaku setelah reboot.
 * Logika ada di sini supaya bisa diuji tanpa kernel; `/sbin/tsix-net` hanya
 * menyambungkannya ke syscall.
 */

export interface NetIface {
    deviceName: string;
    address: string;
    /** networkId MQTNL2 yang SEDANG berjalan (dari netstat); kosong = 1.x. */
    networkId?: string;
    tunnel?: boolean;
}

export interface TsixNetContext {
    fs: CodeFs & { list?(dir: string): Promise<string[]> | string[] };
    interfaces: NetIface[];
    isRoot: boolean;
    print(text: string): Promise<void> | void;
}

const USAGE = `Usage: tsix-net [command] [options]

Manage this node's MQTNL2 network membership (encrypted, authenticated
network layer). The join code is stored in ${MQTNL2_DIR}/<iface>.code
(root only) and applied at the next reboot.

  tsix-net                     Show status (default)
  tsix-net create [iface]      Create a NEW network and join it
  tsix-net join <code> [iface] Join an existing network (code from 'show' on another node)
  tsix-net show [iface] [--qr] Print the join code (share it like a password);
                               --qr also draws it as a QR code for the app
  tsix-net rotate [iface]      Replace the code with a new one
  tsix-net leave [iface]       Leave the network (interface back to MQTNL 1.x)

Without [iface] the command applies to every MQTNL interface. Tunnel interfaces
share the node's network unless you name one to give it its own.
Options: --force (create/join: replace an existing code)

Every node, ESP device and app on the same network must use the same code.
`;

type Target = NetIface;

function targetsOf(ctx: TsixNetContext, deviceName: string | undefined): Target[] | string {
    const all = ctx.interfaces.filter((i) => !i.tunnel);
    if (!deviceName) {
        if (all.length === 0) return "no MQTNL interface is running; name one explicitly: tsix-net <command> <iface>";
        return all;
    }
    if (!isValidDeviceName(deviceName)) return `invalid interface name '${deviceName}'`;
    const found = ctx.interfaces.find((i) => i.deviceName === deviceName);
    if (!found) {
        const names = all.map((i) => i.deviceName).join(", ") || "(none)";
        return `interface '${deviceName}' is not running (interfaces: ${names})`;
    }
    return [found];
}

async function applyCode(ctx: TsixNetContext, targets: Target[], code: string, force: boolean): Promise<string | null> {
    for (const t of targets) {
        const problem = mqtnl2AddressProblem(t.address);
        if (problem) return `${t.deviceName}: ${problem} (change [shell] defaultHostname and the interface address in /etc/sysconfig.conf)`;
        if (!force) {
            const cur = await loadNetworkCode(ctx.fs, t.deviceName);
            if (cur.status === "ok" && encodeJoinCode(cur.secret) !== code) {
                return `${t.deviceName} already belongs to network ${deriveNetwork(cur.secret).networkIdText}; use --force to replace it`;
            }
        }
    }
    for (const t of targets) await saveNetworkCode(ctx.fs, t.deviceName, code);
    return null;
}

async function listCodeFiles(ctx: TsixNetContext): Promise<string[]> {
    if (!ctx.fs.list) return [];
    try {
        const names = await ctx.fs.list(MQTNL2_DIR);
        return (names || [])
            .filter((n) => n.endsWith(".code"))
            .map((n) => n.slice(0, -".code".length))
            .filter(isValidDeviceName);
    } catch (_) {
        return [];
    }
}

export async function runTsixNet(args: string[], ctx: TsixNetContext): Promise<number> {
    const out = async (s: string) => void (await ctx.print(s));
    const fail = async (msg: string) => {
        await out(`tsix-net: ${msg}\n`);
        return 1;
    };

    if (args.includes("--help") || args.includes("-h")) {
        await out(USAGE);
        return 0;
    }
    const force = args.includes("--force");
    const pos = args.filter((a) => !a.startsWith("--"));
    const cmd = pos[0] ?? "status";

    if (!ctx.isRoot) return fail("permission denied (must be root: sudo tsix-net ...)");

    try {
        switch (cmd) {
            case "status": {
                const names = new Set(ctx.interfaces.map((i) => i.deviceName));
                for (const n of await listCodeFiles(ctx)) names.add(n);
                if (names.size === 0) {
                    await out("No MQTNL interfaces.\n");
                    return 0;
                }
                for (const name of [...names].sort()) {
                    const iface = ctx.interfaces.find((i) => i.deviceName === name);
                    const file = await loadNetworkCode(ctx.fs, name);
                    const running = iface?.networkId ? `MQTNL2 ${iface.networkId}` : iface ? "MQTNL 1.x" : "not running";
                    let line = `${name.padEnd(10)} ${(iface?.address ?? "-").padEnd(16)} running: ${running}`;
                    if (file.status === "error") {
                        line += `\n           ✗ ${file.reason} — the interface stays OFF until this is fixed`;
                    } else {
                        const configured = file.status === "ok" ? deriveNetwork(file.secret).networkIdText : undefined;
                        if (iface?.tunnel && !configured) {
                            line += " (tunnel: shares the node's network)";
                        } else if (configured !== iface?.networkId) {
                            line += configured
                                ? `\n           → configured: MQTNL2 ${configured} (reboot to apply)`
                                : `\n           → configured: MQTNL 1.x (reboot to apply)`;
                        }
                    }
                    await out(line + "\n");
                }
                return 0;
            }

            case "create":
            case "rotate": {
                const targets = targetsOf(ctx, pos[1]);
                if (typeof targets === "string") return fail(targets);
                const secret = generateNetworkSecret();
                const code = encodeJoinCode(secret);
                const err = await applyCode(ctx, targets, code, force || cmd === "rotate");
                if (err) return fail(err);
                await out(`Network ${deriveNetwork(secret).networkIdText} ${cmd === "rotate" ? "rotated" : "created"} on ${targets.map((t) => t.deviceName).join(", ")}.\n\n`);
                await out(`  Join code: ${code}\n\n`);
                await out("Treat the join code like a password. Give it to the other nodes ('sudo tsix-net join <code>'),\n");
                await out("ESP devices (TSIX_NETWORK_CODE in secrets.h) and the dashboard app.\n");
                if (cmd === "rotate") {
                    await out("⚠️  The old code stops working: every node, device and app must get the new code.\n");
                }
                await out("Reboot TSIX to apply.\n");
                return 0;
            }

            case "join": {
                const code = pos[1];
                if (!code) return fail("missing join code: tsix-net join <code> [iface]");
                const decoded = decodeJoinCode(code);
                if ("error" in decoded) return fail(`invalid join code: ${decoded.error}`);
                const targets = targetsOf(ctx, pos[2]);
                if (typeof targets === "string") return fail(targets);
                const canonical = encodeJoinCode(decoded.secret);
                const err = await applyCode(ctx, targets, canonical, force);
                if (err) return fail(err);
                await out(
                    `Joined network ${deriveNetwork(decoded.secret).networkIdText} on ${targets.map((t) => t.deviceName).join(", ")}. Reboot TSIX to apply.\n`,
                );
                return 0;
            }

            case "show": {
                const targets = pos[1] ? targetsOf(ctx, pos[1]) : null;
                if (typeof targets === "string") return fail(targets);
                const names = targets ? targets.map((t) => t.deviceName) : [...new Set([
                    ...ctx.interfaces.filter((i) => !i.tunnel).map((i) => i.deviceName),
                    ...(await listCodeFiles(ctx)),
                ])].sort();
                let shown = 0;
                for (const name of names) {
                    const file = await loadNetworkCode(ctx.fs, name);
                    if (file.status === "none") continue;
                    if (file.status === "error") {
                        await out(`${name}: ✗ ${file.reason}\n`);
                        continue;
                    }
                    const code = encodeJoinCode(file.secret);
                    await out(`${name}: network ${deriveNetwork(file.secret).networkIdText}\n  Join code: ${code}\n`);
                    if (args.includes("--qr")) await out("\n" + qrToTerminal(encodeQr(code)) + "\n");
                    shown++;
                }
                if (shown === 0) await out("No MQTNL2 network configured (create one: sudo tsix-net create).\n");
                else await out("Treat the join code like a password.\n");
                return 0;
            }

            case "leave": {
                const targets = targetsOf(ctx, pos[1]);
                if (typeof targets === "string") return fail(targets);
                const left: string[] = [];
                for (const t of targets) if (await removeNetworkCode(ctx.fs, t.deviceName)) left.push(t.deviceName);
                if (left.length === 0) {
                    await out("No MQTNL2 network configured on those interfaces.\n");
                    return 0;
                }
                const tunnels = left.filter((n) => targets.some((t) => t.deviceName === n && t.tunnel));
                const others = left.filter((n) => !tunnels.includes(n));
                if (tunnels.length) await out(`${tunnels.join(", ")}: own network removed; uses the node's network again after reboot.\n`);
                if (others.length) await out(`${others.join(", ")}: left the network; back to MQTNL 1.x (no network encryption) after reboot.\n`);
                return 0;
            }

            default:
                await out(USAGE);
                return fail(`unknown command '${cmd}'`);
        }
    } catch (e: any) {
        return fail(String(e?.message ?? e));
    }
}

export { networkCodePath };
