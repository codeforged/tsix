import { describe, it, expect, vi } from "vitest";
import { main as Tsh } from "./tsh";

/** `/etc/profile` dan `~/.tsixrc` diperlakukan sebagai skrip shell biasa. */
function makeShell(files: Record<string, string>) {
    const env: Record<string, string> = { HOME: "/root", PATH: "/bin" };
    const printed: string[] = [];
    const sh = new Tsh() as any;
    sh.std = { print: vi.fn(async (t: string) => void printed.push(t)) };
    sh.fs = {
        readFile: vi.fn(async (p: string) => files[p] ?? null),
        stat: vi.fn(async (p: string) => (p in files ? { type: "FILE", mode: 0o644 } : null)),
    };
    sh.shell = {
        getenv: vi.fn(async (k: string) => env[k] ?? null),
        setenv: vi.fn(async (k: string, v: string) => void (env[k] = v)),
        exit: vi.fn(async () => undefined),
    };
    return { sh, env, output: () => printed.join("") };
}

describe("tsh: profile dan source", () => {
    it("profile meng-expand variabel, membuang kutip, dan menjalankan if", async () => {
        const { sh, env } = makeShell({
            "/etc/profile": [
                "# komentar",
                "export PATH=$PATH:/opt/baru",
                'export EDITOR="/bin/atto"',
                "export OPTS=a=b",
                'if [ "$HOME" = "/root" ]; then',
                "  export WHO=admin",
                "fi",
            ].join("\n"),
            "/root/.tsixrc": "export PATH=$PATH:$HOME/bin",
        });
        await sh.sourceProfile();

        expect(env.PATH).toBe("/bin:/opt/baru:/root/bin");
        expect(env.EDITOR).toBe("/bin/atto");
        expect(env.OPTS).toBe("a=b");
        expect(env.WHO).toBe("admin");
    });

    it("exit di profile menghentikan profile saja, shell tetap hidup", async () => {
        const { sh, env, output } = makeShell({
            "/etc/profile": "echo halo\nexit 3\nexport TIDAK=1",
            "/root/.tsixrc": "export LANJUT=1",
        });
        await sh.sourceProfile();

        expect(output()).toBe("halo\n");
        expect(env.TIDAK).toBeUndefined();
        expect(env.LANJUT).toBe("1");
        expect(sh.isRunning).toBe(true);
        expect(sh.shell.exit).not.toHaveBeenCalled();
    });

    it("source dan . menjalankan berkas tanpa bit x di shell yang sama", async () => {
        const { sh, env } = makeShell({ "/tmp/env": "export NAMA=$1" });
        await sh.handleCommand("source /tmp/env satu");
        expect(env.NAMA).toBe("satu");
        await sh.handleCommand(". /tmp/env dua");
        expect(env.NAMA).toBe("dua");
    });

    it("source berkas yang tidak ada → gagal dengan pesan", async () => {
        const { sh, env, output } = makeShell({});
        await sh.handleCommand("source /tmp/tidak-ada");
        expect(env["?"]).toBe("1");
        expect(output()).toContain("/tmp/tidak-ada");
    });
});

describe("tsh: comments at the prompt", () => {
    it("drops a trailing comment but keeps a quoted or escaped #", async () => {
        const { sh, output } = makeShell({});
        await sh.handleCommand("echo halo   # komentar");
        await sh.handleCommand('echo "a # b"');
        await sh.handleCommand('echo "c \\" # d"');
        await sh.handleCommand("# hanya komentar");

        expect(output()).toBe('halo\na # b\nc " # d\n');
    });
});
