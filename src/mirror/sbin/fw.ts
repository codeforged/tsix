import { IProgram, OSContext } from "../lib/IProgram";
import { loadNodeFirewall, nodeFirewallBlocks, NodeFirewallRules, NODE_FIREWALL_PATH } from "@common/NodeFirewall";

/**
 * FW — periksa dan muat ulang firewall paket masuk (/etc/firewall.conf).
 *
 *   sudo fw                          tampilkan aturan di berkas
 *   sudo fw check <alamat> <port>    uji satu paket masuk
 *   sudo fw reload                   terapkan berkas tanpa reboot
 */
export class main implements IProgram {
    async execute(os: OSContext, args: string[]): Promise<string | void> {
        const { std, fs, shell } = os;
        const fail = async (msg: string) => {
            await std.print(`fw: ${msg}\n`);
            await shell.exit(1);
        };
        if ((await shell.whoami()).uid !== 0) return fail("must be root (sudo fw)");

        const [cmd = "show", address, port] = args;

        if (cmd === "reload") {
            const fd = await fs.open("/dev/smqtnl0", "r");
            const result: any = await fs.ioctl(fd, 0x1003, null);
            await fs.close(fd);
            for (const e of result?.errors ?? []) await std.print(`  ${e}\n`);
            if (!result?.ok) return fail("rules NOT applied; the previous rules stay in effect");
            await std.print(`fw: reloaded, firewall ${result.active ? "active" : "off"}\n`);
            return;
        }

        if (cmd !== "show" && cmd !== "check") {
            await std.print("usage: fw [show] | fw check <address> <port> | fw reload\n");
            return;
        }

        const loaded = await loadNodeFirewall({ stat: (p) => fs.stat(p), read: (p) => fs.readFile(p) });
        if (loaded.status === "error") return fail(loaded.reason);
        const rules = loaded.status === "ok" ? loaded.rules : null;
        if (loaded.status === "ok") {
            for (const e of loaded.errors) await std.print(`error: ${e}\n`);
        }

        if (cmd === "check") {
            const dstPort = Number(port);
            if (!address || !Number.isInteger(dstPort)) return fail("usage: fw check <address> <port>");
            const reason = rules ? nodeFirewallBlocks(rules, address, dstPort, false) : null;
            await std.print(`${address} -> port ${dstPort}: ${reason ? `BLOCKED (${reason})` : "ALLOWED"}\n`);
            return;
        }

        await std.print(describe(rules));
    }
}

function describe(rules: NodeFirewallRules | null): string {
    if (!rules) return `${NODE_FIREWALL_PATH}: no rules, firewall off\n`;
    const list = (set: Set<string> | null) => (set === null ? "(any)" : [...set].join(", ") || "(none)");
    return [
        `${NODE_FIREWALL_PATH} (input)`,
        `  deny-address  : ${[...rules.denyAddress].join(", ") || "-"}`,
        `  allow-address : ${list(rules.allowAddress)}`,
        `  deny-port     : ${[...rules.denyPort].join(", ") || "-"}`,
        `  allow-port    : ${list(rules.allowPort)}`,
        "",
    ].join("\n");
}
