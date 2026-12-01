import { IProgram, OSContext } from "../lib/IProgram";

/**
 * SLEEP Utility
 *
 * Delay for a specified amount of time.
 */
export class main implements IProgram {
    async execute(os: OSContext, args: string[]): Promise<void> {
        const { std, shell } = os;

        if (args.includes("--help") || args.includes("-h")) {
            await std.print("Usage: sleep [-q] <seconds>\n" +
                "Pause for a number of seconds.\n" +
                "  -q, --quiet    No console messages\n");
            return;
        }

        const quiet = args.includes("-q") || args.includes("--quiet");
        const seconds = parseInt(args.find((a) => !a.startsWith("-")) ?? "") || 1;

        let interrupted = false;

        // Handle Ctrl+C gracefully
        shell.onSignal("SIGINT", async () => {
            interrupted = true;
            if (!quiet) await std.print("\n^C\nInterrupted!\n");
            await shell.exit(130); // Standard exit code for SIGINT
        });

        if (!quiet) await std.print(`Sleeping for ${seconds} second(s)...\n`);

        // Sleep in small steps so an interrupt is noticed
        const startTime = Date.now();
        while (Date.now() - startTime < seconds * 1000) {
            if (interrupted) return;
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (!interrupted && !quiet) {
            await std.print("Awake.\n");
        }
    }
}
