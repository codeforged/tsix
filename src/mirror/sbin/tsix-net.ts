import { IProgram, OSContext } from "../lib/IProgram";
import { NetworkLib } from "../lib/NetworkLib";
import { runTsixNet, NetIface } from "../lib/tsix-net";

/**
 * TSIX-NET — manage this node's MQTNL2 network membership (SEC-21c).
 *
 *   sudo tsix-net                  status
 *   sudo tsix-net create           new network (prints the join code)
 *   sudo tsix-net join <code>      join an existing network
 *   sudo tsix-net show | rotate | leave
 *
 * The join code lives in /etc/mqtnl2/<iface>.code (root:root 0600) and is read
 * by the kernel at boot. See src/mirror/lib/tsix-net.ts.
 */
export class main implements IProgram {
    async execute(os: OSContext, args: string[]): Promise<string | void> {
        const { std, fs, shell } = os;
        const who = await shell.whoami();

        let interfaces: NetIface[] = [];
        try {
            const data = await new NetworkLib(os).netstat();
            interfaces = (data?.interfaces ?? []).map((i: any) => ({
                deviceName: i.deviceName,
                address: i.address,
                networkId: i.mqtnl2?.networkId,
                tunnel: !!i.params?.tunnel,
            }));
        } catch (_) {
            /* tanpa jaringan: perintah dengan [iface] eksplisit tetap ditolak dengan jelas */
        }

        const code = await runTsixNet(args, {
            isRoot: who.uid === 0,
            interfaces,
            print: (s) => std.print(s),
            fs: {
                stat: (p) => fs.stat(p),
                read: (p) => fs.readFile(p),
                mkdir: async (p, mode) => {
                    await fs.mkdir(p);
                    await fs.chmod(p, mode);
                },
                chmod: (p, mode) => fs.chmod(p, mode),
                chown: (p, uid, gid) => fs.chown(p, uid, gid),
                write: async (p, content) => {
                    if (!(await fs.writeFile(p, content))) throw new Error(`cannot write ${p}`);
                },
                unlink: (p) => fs.unlink(p),
                list: async (d) => ((await fs.ls(d)) || []).map((e: any) => e.name),
            },
        });
        if (code !== 0) await shell.exit(code);
    }
}
