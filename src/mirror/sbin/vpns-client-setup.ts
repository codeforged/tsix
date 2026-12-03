import { randomBytes } from "crypto";
import { UserLib } from "@tsix/UserLib";
import { parseSysConfigIni } from "@common/SysConfigIni";

/**
 * VPNS-CLIENT-SETUP — add the tunnel interface to /etc/sysconfig.conf
 *
 *   sudo vpns-client-setup
 *
 * Asks for the MQTT broker (host:port), the relay peer (address:port) and the
 * PSK, then writes the `[tunnel.smqtnltun0]` section. The interface address is
 * random (16 hex characters). Other lines, including comments, are kept.
 *
 * The new interface becomes active after a reboot.
 */

const CONFIG_PATH = "/etc/sysconfig.conf";
const DEVICE = "smqtnltun0";
const SECTION = `tunnel.${DEVICE}`;
const MAX_ATTEMPTS = 3;

const HELP = `vpns-client-setup — add the tunnel interface (${DEVICE}) to ${CONFIG_PATH}

Usage:
  sudo vpns-client-setup

You will be asked for:
  MQTT broker   host:port, e.g. 192.168.1.204:1883 (mqtt:// or mqtts:// prefix allowed)
  Relay peer    address:port of the node running vpns, e.g. tsixz-vpn:9360
  PSK           64 hex characters, same as 'vpns --psk'. Leave empty for the RSA handshake.

The interface address is generated randomly (16 hex characters).
`;

function isPort(text: string): boolean {
    const port = Number(text);
    return /^\d{1,5}$/.test(text) && port >= 1 && port <= 65535;
}

/** `host:port` → broker URL; null if invalid. */
export function parseBroker(input: string): string | null {
    const match = /^(?:(mqtts?):\/\/)?([A-Za-z0-9._-]+):(\d+)$/.exec(input.trim());
    if (!match || !isPort(match[3])) return null;
    return `${match[1] ?? "mqtt"}://${match[2]}:${match[3]}`;
}

/** Relay `address:port`; null if invalid. */
export function parsePeer(input: string): string | null {
    const match = /^([a-z0-9._-]{1,63}):(\d+)$/.exec(input.trim());
    if (!match || !isPort(match[2])) return null;
    return `${match[1]}:${match[2]}`;
}

/** 64-hex PSK; "" = no PSK (RSA handshake); null if invalid. */
export function parsePsk(input: string): string | null {
    const psk = input.trim();
    return psk === "" || /^[0-9a-fA-F]{64}$/.test(psk) ? psk : null;
}

/**
 * Replace (or append) the tunnel section. Only the header and setting lines of
 * the old section are removed; comments are kept.
 */
export function upsertTunnelSection(
    content: string,
    values: { broker: string; address: string; peer: string; psk: string },
): string {
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const kept: string[] = [];
    let inOld = false;
    for (const line of content.split(/\r?\n/)) {
        const header = /^\s*\[([^\]]+)\]/.exec(line);
        if (header) inOld = header[1].trim() === SECTION;
        if (inOld && (header || !/^\s*([#;]|$)/.test(line))) continue;
        kept.push(line);
    }

    const section = [
        `[${SECTION}]`,
        `broker = ${values.broker}`,
        `address = "${values.address}"`,
        `peer = ${values.peer}`,
        // Quoted: an all-digit value must not be parsed as a number.
        ...(values.psk ? [`psk = "${values.psk}"`] : []),
    ];
    const head = kept.join(eol).trimEnd();
    return (head ? head + eol + eol : "") + section.join(eol) + eol;
}

export default class VpnsClientSetup {
    async execute(lib: UserLib, args: string[]): Promise<number> {
        if (args.includes("--help") || args.includes("-h")) {
            await lib.std.print(HELP);
            return 0;
        }

        const who = await lib.shell.whoami();
        if (who.uid !== 0) return this.fail(lib, "must be run as root (sudo vpns-client-setup).");

        const content = await lib.fs.readFile(CONFIG_PATH);
        if (!content) return this.fail(lib, `${CONFIG_PATH} cannot be read or is empty.`);

        const exists = (parseSysConfigIni(content).config.network.tunnels ?? []).some((t) => t.deviceName === DEVICE);
        if (exists) {
            const answer = await lib.std.read(`[${SECTION}] already exists. Replace it? [y/N] `);
            if (answer.trim().toLowerCase() !== "y") {
                await lib.std.print("Cancelled, nothing was changed.\n");
                return 0;
            }
        }

        const broker = await this.ask(lib, () => lib.std.read("MQTT broker (host:port): "), parseBroker);
        if (broker === null) return this.fail(lib, "invalid broker.");
        const peer = await this.ask(lib, () => lib.std.read("Relay peer (address:port): "), parsePeer);
        if (peer === null) return this.fail(lib, "invalid peer.");
        const psk = await this.ask(
            lib,
            () => lib.std.readPassword("PSK (64 hex, empty = RSA handshake): "),
            parsePsk,
        );
        if (psk === null) return this.fail(lib, "the PSK must be 64 hex characters.");

        const address = randomBytes(8).toString("hex");
        const next = upsertTunnelSection(content, { broker, address, peer, psk });
        if (!(await lib.fs.writeFile(CONFIG_PATH, next))) return this.fail(lib, `failed to write ${CONFIG_PATH}.`);
        // The file may hold a PSK: readable by root only.
        await lib.fs.chmod(CONFIG_PATH, 0o600);

        await lib.std.print(
            `\n✅ [${SECTION}] written to ${CONFIG_PATH}\n` +
                `   broker  : ${broker}\n` +
                `   address : ${address}\n` +
                `   peer    : ${peer}\n` +
                `   security: ${psk ? "PSK" : "RSA handshake"}\n\n` +
                `Next steps:\n` +
                `  1. Make sure this node has the same MQTNL2 network code as the relay ('sudo tsix-net').\n` +
                `  2. Reboot.\n` +
                `  3. Route traffic through the tunnel: 'ifconfig ${DEVICE}'.\n`,
        );
        return 0;
    }

    /** Repeat the question until the answer is valid; null after several failures. */
    private async ask(
        lib: UserLib,
        prompt: () => Promise<string>,
        parse: (input: string) => string | null,
    ): Promise<string | null> {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const value = parse(await prompt());
            if (value !== null) return value;
            await lib.std.print("Invalid format.\n");
        }
        return null;
    }

    private async fail(lib: UserLib, message: string): Promise<number> {
        await lib.std.print(`vpns-client-setup: ${message}\n`);
        return 1;
    }
}
