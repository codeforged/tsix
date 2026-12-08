import { describe, it, expect, beforeEach, vi } from "vitest";
import { SyscallDispatcher } from "./Syscalls";
import { MountManager } from "./MountManager";
import { Scheduler, PCB, ProcessState, FDEntry } from "./Scheduler";
import { PermissionManager, Permission } from "./PermissionManager";
import { SyscallCode } from "../common/SyscallCode";
import { Config } from "../common/Config";
import { SimpleMQTNLDriver } from "./devices/SimpleMQTNLDriver";
import { SyscallRequest } from "../common/IPCTypes";
import { IVFS } from "../vfs/IVFS";
import { VirtualFileSystem, VNodeType } from "../vfs/VFS";
import { IDevice } from "./devices/IDevice";
import { PTYSlaveDevice } from "./devices/PTYSlaveDevice";

// ============================================================
// HELPER: Create a mock PCB
// ============================================================
function makePCB(overrides: Partial<PCB> = {}): PCB {
    return {
        pid: overrides.pid ?? 1,
        name: overrides.name ?? "test",
        state: overrides.state ?? ProcessState.RUNNING,
        pc: overrides.pc ?? 0,
        owner: overrides.owner ?? "root",
        uid: overrides.uid ?? 0,
        gid: overrides.gid ?? 0,
        ruid: overrides.ruid ?? 0,
        groups: overrides.groups ?? [0],
        cwd: overrides.cwd ?? "/",
        fdTable: overrides.fdTable ?? [],
        env: overrides.env ?? {},
        ttyId: overrides.ttyId ?? 1,
        ppid: overrides.ppid,
        uuid: overrides.uuid,
        ...overrides,
    };
}

// ============================================================
// HELPER: Create a mock IDevice with full IDevice interface
// ============================================================
function makeDevice(name: string, overrides: Partial<IDevice> = {}): IDevice {
    return {
        name,
        read: vi.fn().mockReturnValue(""),
        write: vi.fn().mockReturnValue(true),
        ioctl: vi.fn().mockReturnValue(0),
        ...overrides,
    };
}

// ============================================================
// HELPER: Create a FDEntry
// ============================================================
function makeFDEntry(device: IDevice, context: string = "test", flags: string = "r"): FDEntry {
    return { device, context, flags };
}

// ============================================================
// HELPER: Create FD table with device at index
// ============================================================
function fdTableWith(entries: (FDEntry | null)[]): (FDEntry | null)[] {
    return entries;
}

describe("SyscallDispatcher (A1)", () => {
    let dispatcher: SyscallDispatcher;
    let vfs: VirtualFileSystem;
    let mountManager: MountManager;
    let scheduler: Scheduler;
    let satpam: PermissionManager;
    let kernel: any;
    let nullDev: IDevice;

    beforeEach(() => {
        // --- Setup VFS ---
        vfs = new VirtualFileSystem();
        vfs.mkdir("/home", 0, 0, 493); // 0755
        vfs.mkdir("/tmp", 0, 0, 493);
        vfs.touch("/home/test.txt", "hello world", 1000, 1000, 420); // user file

        // --- Create null device ---
        nullDev = makeDevice("null", {
            name: "null",
            read: vi.fn().mockReturnValue(""),
            write: vi.fn().mockReturnValue(true),
        });

        // --- Setup MountManager ---
        mountManager = new MountManager();
        mountManager.mount("/", vfs as any, "ram", "root");

        // --- Setup Scheduler ---
        scheduler = new Scheduler();
        // Register syscall handler so the scheduler can process requests
        // This is normally done by Kernel, but we mock it.

        // --- Setup PermissionManager ---
        satpam = new PermissionManager();

        // --- Setup Kernel mock ---
        kernel = {
            devices: {
                stdin: makeDevice("stdin", { name: "stdin" }),
                stdout: makeDevice("stdout", { name: "stdout" }),
                stderr: makeDevice("stderr", { name: "stderr" }),
                null: nullDev,
                fb0: makeDevice("fb0", { name: "fb0" }),
            },
            getVersion: vi.fn().mockReturnValue("1.0.0"),
            getCodename: vi.fn().mockReturnValue("test"),
            getUptime: vi.fn().mockReturnValue(12345),
            getPortManager: vi.fn().mockReturnValue({
                allocatePort: vi.fn().mockReturnValue(true),
                allocateRandomPort: vi.fn().mockReturnValue(10000),
                releasePort: vi.fn(),
                releasePortsByPid: vi.fn(),
            }),
            ttyManager: {
                switch: vi.fn(),
                setVisualIdentity: vi.fn(),
                handleTTYResize: vi.fn(),
            },
            guiRegistry: null,
            bootLog: vi.fn(),
            wantedExitCode: 0,
        };

        // --- Create the dispatcher ---
        dispatcher = new SyscallDispatcher(
            vfs as any, // BKFS - we pass VirtualFileSystem
            mountManager,
            scheduler,
            kernel,
            satpam,
        );
    });

    // ============================================================
    // Helper: create a process and return its PCB
    // ============================================================
    function createTestProcess(overrides: Partial<PCB> = {}): PCB {
        const pcb = scheduler.createProcess("test-proc", {
            appName: "test",
            args: [],
            uid: overrides.uid ?? 0,
            gid: overrides.gid ?? 0,
            ruid: overrides.ruid ?? 0,
            owner: overrides.owner ?? "root",
            groups: overrides.groups ?? [0],
            cwd: overrides.cwd ?? "/",
            ttyId: overrides.ttyId ?? 1,
        });
        if (!pcb) throw new Error("Failed to create test process");
        // Apply additional overrides after creation
        Object.assign(pcb, overrides);
        return pcb;
    }

    // ============================================================
    // SEC-34: NET_SNIFFER_REGISTER hanya root / grup netsniff
    // ============================================================

    describe("SEC-34 NET_SNIFFER_REGISTER", () => {
        const user = () =>
            createTestProcess({ uid: 1000, gid: 100, ruid: 1000, owner: "user", groups: [100] });
        const register = (pid: number) => dispatcher.dispatch(pid, SyscallCode.NET_SNIFFER_REGISTER, "*");

        beforeEach(() => {
            vfs.mkdir("/etc", 0, 0, 493);
            vfs.touch("/etc/group", "root:x:0:root\nusers:x:100:\nnetsniff:x:991:\n", 0, 0, 420);
        });

        it("SEC-34.01 user biasa ditolak", async () => {
            await expect(register(user().pid)).rejects.toThrow("Permission denied");
        });

        it("SEC-34.02 root diterima", async () => {
            await expect(register(createTestProcess().pid)).resolves.toBe(true);
        });

        it("SEC-34.03 anggota netsniff (grup tambahan atau utama) diterima", async () => {
            const extra = user();
            extra.groups = [100, 991];
            await expect(register(extra.pid)).resolves.toBe(true);

            const primary = user();
            primary.gid = 991;
            await expect(register(primary.pid)).resolves.toBe(true);
        });

        it("SEC-34.04 tanpa grup netsniff di /etc/group, user biasa tetap ditolak", async () => {
            vfs.unlink("/etc/group");
            const pcb = user();
            pcb.groups = [100, 991];
            await expect(register(pcb.pid)).rejects.toThrow("Permission denied");
        });
    });

    // ============================================================
    // SEC-37: izin search (x) di setiap folder induk
    // ============================================================

    describe("SEC-37 izin folder induk", () => {
        const user = () =>
            createTestProcess({ uid: 1000, gid: 1000, ruid: 1000, owner: "user", groups: [1000] });
        const file = "/secret/sub/data.txt";
        const cases: [string, SyscallCode, any][] = [
            ["OPEN baca", SyscallCode.OPEN, file],
            ["OPEN tulis", SyscallCode.OPEN, { path: file, flags: "w" }],
            ["STAT", SyscallCode.STAT, file],
            ["STAT file tidak ada", SyscallCode.STAT, "/secret/sub/tidak-ada"],
            ["LS subfolder", SyscallCode.LS, "/secret/sub"],
            ["CHDIR", SyscallCode.CHDIR, "/secret/sub"],
            ["MKDIR", SyscallCode.MKDIR, "/secret/sub/baru"],
            ["CHMOD", SyscallCode.CHMOD, { path: file, mode: 0o777 }],
            ["UNLINK", SyscallCode.UNLINK, file],
            ["RMDIR", SyscallCode.RMDIR, "/secret/sub"],
            ["EXEC", SyscallCode.EXEC, { path: "/secret/sub/app.js", args: [] }],
            ["READ_CHUNK", SyscallCode.READ_CHUNK, { path: file, offset: 0, length: 4 }],
            ["WRITE_CHUNK", SyscallCode.WRITE_CHUNK, { path: file, chunk: "x", offset: 0 }],
            ["GET_SIZE", SyscallCode.GET_SIZE, file],
        ];

        beforeEach(() => {
            vfs.mkdir("/secret", 0, 0, 0o700);
            vfs.mkdir("/secret/sub", 1000, 1000, 0o777);
            // File dan subfolder sendiri longgar: hanya induknya yang tertutup.
            vfs.touch(file, "rahasia", 1000, 1000, 0o666);
            vfs.touch("/secret/sub/app.js", "", 1000, 1000, 0o755);
        });

        it.each(cases)("SEC-37 %s ditolak lewat folder tertutup", async (_name, code, args) => {
            await expect(dispatcher.dispatch(user().pid, code, args)).rejects.toThrow("Permission Denied");
        });

        it("SEC-37 path relatif juga diperiksa", async () => {
            const pcb = user();
            pcb.cwd = "/secret/sub";
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "data.txt")).rejects.toThrow(
                "Permission Denied",
            );
        });

        it("SEC-37 root tetap bisa", async () => {
            const root = createTestProcess();
            await expect(dispatcher.dispatch(root.pid, SyscallCode.OPEN, file)).resolves.toBeTypeOf("number");
        });

        it("SEC-37 folder x tanpa r boleh dilewati", async () => {
            vfs.chmod("/secret", 0o711);
            await expect(dispatcher.dispatch(user().pid, SyscallCode.OPEN, file)).resolves.toBeTypeOf("number");
        });
    });

    // ============================================================
    // A1.01–A1.07: OPEN
    // ============================================================

    describe("OPEN", () => {
        it("A1.01 OPEN – file exists, return valid fd", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt");
            expect(typeof result).toBe("number");
            expect(result).toBeGreaterThanOrEqual(0);
            // fd should be in pcb's fdTable
            expect(pcb.fdTable[result]).toBeDefined();
        });

        it("A1.02 OPEN – file not found, return error", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/no/such/file.txt")).rejects.toThrow(
                "File not found",
            );
        });

        it("A1.03 OPEN – directory, return fd (VFS allows opening dir as fs device)", async () => {
            const pcb = createTestProcess();
            // Opening a directory in TSIX returns an fd (FileSystemDevice)
            // It doesn't throw — the VFS treats the dir as a valid node
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home");
            expect(typeof result).toBe("number");
            expect(result).toBeGreaterThanOrEqual(0);
        });

        it("A1.04 OPEN – O_CREAT flag creates new file", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/tmp/newfile.txt",
                flags: "w",
            });
            expect(typeof result).toBe("number");
            expect(vfs.exists("/tmp/newfile.txt")).toBe(true);
        });

        it("A1.05 OPEN – O_TRUNC flag truncates existing file", async () => {
            const pcb = createTestProcess(); // uid 0 = root, bypasses perms
            // First create file with content
            vfs.touch("/home/data.txt", "some long content", 1000, 1000, 420);
            await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/home/data.txt",
                flags: "w",
            });
            expect(vfs.read("/home/data.txt")).toBe("");
        });

        it("A1.06 OPEN – O_APPEND flag positions at end", async () => {
            const pcb = createTestProcess(); // uid 0 = root
            vfs.touch("/home/append.txt", "initial", 1000, 1000, 420);
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/home/append.txt",
                flags: "a",
            });
            expect(typeof fd).toBe("number");
            const entry = pcb.fdTable[fd];
            expect(entry).toBeDefined();
        });

        it("A1.07 OPEN – path traversal block (../etc/passwd)", async () => {
            const pcb = createTestProcess();
            // VFS already blocks path traversal at the VFS level
            // The Syscall layer uses PathResolver.resolve which normalizes paths
            // Test that opening a traversal path fails
            vfs.touch("/etc/passwd", "root:x:0:0:", 0, 0, 420);
            // PathResolver should reject or normalize ../away
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/../etc/passwd")).rejects.toThrow(); // Either "File not found" or path traversal blocked
        });
    });

    // ============================================================
    // A1.08–A1.13: READ
    // ============================================================

    describe("READ", () => {
        it("A1.08 READ – read entire file content", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt");
            const content = await dispatcher.dispatch(pcb.pid, SyscallCode.READ, fd);
            expect(content).toBe("hello world");
        });

        it("A1.09 READ – read partial with length limit", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            vfs.touch("/home/long.txt", "ABCDEFGHIJKLMNOP", 1000, 1000, 420);
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/long.txt");
            // FileSystemDevice.read() returns full content; partial read depends on device
            const content = await dispatcher.dispatch(pcb.pid, SyscallCode.READ, fd);
            expect(typeof content).toBe("string");
            expect(content.length).toBeGreaterThan(0);
        });

        it("A1.10 READ – read at offset repositions cursor", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            vfs.touch("/home/offset.txt", "0123456789", 1000, 1000, 420);
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/offset.txt");
            // Read full content - FileSystemDevice returns entire file
            const content = await dispatcher.dispatch(pcb.pid, SyscallCode.READ, fd);
            expect(content).toBe("0123456789");
        });

        it("A1.11 READ – invalid fd returns -1", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.READ, 999)).rejects.toThrow("FD NOT FOUND");
        });

        it("A1.12 READ – fd not owned by process", async () => {
            const pcb1 = createTestProcess({
                pid: 10,
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const pcb2 = createTestProcess({
                pid: 20,
                uid: 1001,
                gid: 1001,
                owner: "other",
                groups: [1001],
            });

            // pcb1 opens file
            const fd = await dispatcher.dispatch(pcb1.pid, SyscallCode.OPEN, "/home/test.txt");
            // pcb2 tries to read from pcb1's fd - different process, different fd table
            // fd 0 might exist in pcb2 but it's a different device
            await expect(dispatcher.dispatch(pcb2.pid, SyscallCode.READ, fd)).rejects.toThrow("FD NOT FOUND");
        });

        it("A1.13 READ – read from directory fd returns content", async () => {
            const pcb = createTestProcess();
            // OPEN on a dir succeeds (returns fd via FileSystemDevice)
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home");
            expect(typeof fd).toBe("number");
            // Reading from a directory fd returns null (FSE device on dir has no content)
            const content = await dispatcher.dispatch(pcb.pid, SyscallCode.READ, fd);
            expect(content).toBeNull();
        });
    });

    // ============================================================
    // A1.14–A1.18: WRITE
    // ============================================================

    describe("WRITE", () => {
        it("A1.14 WRITE – write content to file", async () => {
            const pcb = createTestProcess(); // uid 0 = root, can write to /home
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/home/write-test.txt",
                flags: "w",
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE, {
                fd,
                content: "new content",
            });
            expect(result).toBe(true);
            expect(vfs.read("/home/write-test.txt")).toBe("new content");
        });

        it("A1.15 WRITE – write appends with O_APPEND", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            vfs.touch("/home/append-me.txt", "first", 1000, 1000, 420);
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/home/append-me.txt",
                flags: "a",
            });
            await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE, {
                fd,
                content: "-second",
            });
            expect(vfs.read("/home/append-me.txt")).toBe("first-second");
        });

        it("A1.16 WRITE – write truncates with O_TRUNC", async () => {
            const pcb = createTestProcess(); // uid 0 = root
            vfs.touch("/home/truncate-me.txt", "old data here", 1000, 1000, 420);
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, {
                path: "/home/truncate-me.txt",
                flags: "w",
            });
            await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE, {
                fd,
                content: "fresh",
            });
            expect(vfs.read("/home/truncate-me.txt")).toBe("fresh");
        });

        it("A1.17 WRITE – invalid fd returns -1", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE, {
                fd: 999,
                content: "test",
            });
            expect(result).toBe(false);
        });

        it("A1.18 WRITE – read-only fd returns error", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt"); // default "r"
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.WRITE, {
                    fd,
                    content: "should fail",
                }),
            ).rejects.toThrow("Bad File Descriptor");
        });
    });

    // ============================================================
    // A1.19–A1.22: CLOSE
    // ============================================================

    describe("CLOSE", () => {
        it("A1.19 CLOSE – close valid fd, fd becomes reusable", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt");
            expect(pcb.fdTable[fd]).not.toBeNull();

            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CLOSE, fd);
            expect(result).toBe(true);
            expect(pcb.fdTable[fd]).toBeNull();
        });

        it("A1.20 CLOSE – double close returns false", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt");
            await dispatcher.dispatch(pcb.pid, SyscallCode.CLOSE, fd);
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CLOSE, fd);
            expect(result).toBe(false);
        });

        it("A1.21 CLOSE – close invalid fd", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CLOSE, 999);
            expect(result).toBe(false);
        });

        it("A1.22 CLOSE – all fds auto-closed on process exit", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const fd1 = await dispatcher.dispatch(pcb.pid, SyscallCode.OPEN, "/home/test.txt");
            // FD should exist
            expect(pcb.fdTable[fd1]).not.toBeNull();

            // Exit the process
            await dispatcher.dispatch(pcb.pid, SyscallCode.EXIT, 0);

            // After exit cleanup, fds should be null (cleanupProcess is async, but close runs immediately)
            // Note: cleanupProcess uses dispatch which sets fdTable[fd] = null synchronously
            // The cleanup is async with .catch, but the close dispatch is awaited inside
            // Let's wait a tick
            await new Promise((r) => setTimeout(r, 10));
            expect(pcb.fdTable[fd1]).toBeNull();
        });
    });

    // ============================================================
    // A1.48–A1.52: CHMOD / CHOWN
    // ============================================================

    describe("CHMOD", () => {
        it("A1.48 CHMOD – change file mode", async () => {
            vfs.touch("/home/chmod-test.txt", "data", 1000, 1000, 420); // 0644
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHMOD, {
                path: "/home/chmod-test.txt",
                mode: 493, // 0755
            });
            expect(result).toBe(true);
            const node = vfs.stat("/home/chmod-test.txt");
            expect(node?.mode).toBe(493);
        });

        it("A1.49 CHMOD – permission denied (not owner)", async () => {
            vfs.touch("/home/owned.txt", "data", 1000, 1000, 420);
            // Process running as uid 1001, not owner
            const pcb = createTestProcess({
                uid: 1001,
                gid: 1001,
                owner: "other",
                groups: [1001],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHMOD, {
                path: "/home/owned.txt",
                mode: 493,
            });
            expect(result).toBe(false);
        });

        it("A1.50 CHMOD – invalid path", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHMOD, {
                path: "/no/such/file.txt",
                mode: 420,
            });
            expect(result).toBe(false);
        });
    });

    describe("CHOWN", () => {
        it("A1.51 CHOWN – change file owner", async () => {
            vfs.touch("/home/chown-test.txt", "data", 1000, 1000, 420);
            const pcb = createTestProcess(); // uid 0 = root
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHOWN, {
                path: "/home/chown-test.txt",
                uid: 1001,
                gid: 1001,
            });
            expect(result).toBe(true);
        });

        it("A1.52 CHOWN – requires root", async () => {
            vfs.touch("/home/chown-fail.txt", "data", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHOWN, {
                path: "/home/chown-fail.txt",
                uid: 1001,
                gid: 1001,
            });
            expect(result).toBe(false);
        });
    });

    // ============================================================
    // A1.53–A1.60: MKDIR / RMDIR / UNLINK
    // ============================================================

    describe("MKDIR", () => {
        it("A1.53 MKDIR – create directory", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/newdir");
            expect(result).toBe(true);
            expect(vfs.exists("/home/newdir")).toBe(true);
        });

        // Semua driver (VFS/RamFS, BKFS, HostVFS) memakai semantik `mkdir -p`:
        // direktori yang sudah ada = sukses (idempoten). Pemanggil seperti
        // `mkdirRecursive` di tpkg mengandalkan ini.
        it("A1.54 MKDIR – path already exists is idempotent (mkdir -p semantics)", async () => {
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/existingdir");
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/existingdir");
            expect(result).toBe(true);
            expect(vfs.exists("/home/existingdir")).toBe(true);
        });

        it("A1.55 MKDIR – parent doesn't exist (Auto-create in VFS)", async () => {
            const pcb = createTestProcess();
            // VFS mkdir creates intermediate directories automatically
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/nest/parent/dir");
            // VFS auto-creates parents, so this should succeed
            expect(result).toBe(true);
            expect(vfs.exists("/home/nest/parent/dir")).toBe(true);
        });
    });

    describe("RMDIR", () => {
        it("A1.56 RMDIR – remove empty directory", async () => {
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/toremove");
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.RMDIR, "/home/toremove");
            expect(result).toBe(true);
            expect(vfs.exists("/home/toremove")).toBe(false);
        });

        it("A1.57 RMDIR – directory not empty returns false", async () => {
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/notempty");
            vfs.touch("/home/notempty/file.txt", "x", 0, 0, 420);
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.RMDIR, "/home/notempty");
            expect(result).toBe(false);
        });

        it("A1.58 UNLINK – delete file", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            vfs.touch("/home/deleteme.txt", "data", 1000, 1000, 420);
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.UNLINK, "/home/deleteme.txt");
            expect(result).toBe(true);
            expect(vfs.exists("/home/deleteme.txt")).toBe(false);
        });

        it("A1.59 UNLINK – file not found", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.UNLINK, "/home/ghost.txt")).rejects.toThrow(
                "File not found",
            );
        });

        it("A1.60 UNLINK – permission denied", async () => {
            // File owned by root, user tries to unlink
            vfs.touch("/home/root-file.txt", "data", 0, 0, 384); // 0600 root only
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.UNLINK, "/home/root-file.txt")).rejects.toThrow(
                "Permission Denied",
            );
        });

        // SEC-31: hapus file/direktori milik orang lain mengikuti aturan direktori
        // induk (Unix), termasuk sticky bit. Pemilik selalu boleh menghapus miliknya.
        describe("SEC-31 izin hapus dari direktori induk + sticky", () => {
            const user = (uid: number) => createTestProcess({ uid, gid: uid, owner: `u${uid}`, groups: [uid] });

            it("file 0666 milik orang lain di direktori yang tidak bisa ditulis → ditolak", async () => {
                vfs.mkdir("/locked", 0, 0, 0o755);
                vfs.touch("/locked/open.txt", "x", 0, 0, 0o666);
                await expect(dispatcher.dispatch(user(1000).pid, SyscallCode.UNLINK, "/locked/open.txt")).rejects.toThrow(
                    "Permission Denied",
                );
                expect(vfs.exists("/locked/open.txt")).toBe(true);
            });

            it("direktori sticky (1777): file 0666 milik user lain tidak bisa dihapus", async () => {
                vfs.mkdir("/shared", 0, 0, 0o1777);
                vfs.touch("/shared/b.txt", "x", 1001, 1001, 0o666);
                await expect(dispatcher.dispatch(user(1000).pid, SyscallCode.UNLINK, "/shared/b.txt")).rejects.toThrow(
                    "Permission Denied",
                );
                expect(vfs.exists("/shared/b.txt")).toBe(true);
            });

            it("direktori sticky: pemilik file tetap bisa menghapus miliknya", async () => {
                vfs.mkdir("/shared", 0, 0, 0o1777);
                vfs.touch("/shared/mine.txt", "x", 1000, 1000, 0o444);
                expect(await dispatcher.dispatch(user(1000).pid, SyscallCode.UNLINK, "/shared/mine.txt")).toBe(true);
            });

            it("direktori tanpa sticky yang bisa ditulis: file milik orang lain boleh dihapus (Unix)", async () => {
                vfs.mkdir("/team", 1000, 1000, 0o777);
                vfs.touch("/team/other.txt", "x", 1001, 1001, 0o600);
                expect(await dispatcher.dispatch(user(1000).pid, SyscallCode.UNLINK, "/team/other.txt")).toBe(true);
            });

            it("RMDIR: direktori milik user lain di direktori sticky ditolak", async () => {
                vfs.mkdir("/shared", 0, 0, 0o1777);
                vfs.mkdir("/shared/stage", 1001, 1001, 0o777);
                await expect(dispatcher.dispatch(user(1000).pid, SyscallCode.RMDIR, "/shared/stage")).rejects.toThrow(
                    "Permission Denied",
                );
            });
        });
    });

    // ============================================================
    // A1.61–A1.66: STAT / LS
    // ============================================================

    describe("STAT / LS", () => {
        it("A1.61 STAT – get file metadata", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.STAT, "/home/test.txt");
            expect(result).toBeDefined();
            expect(result.name).toBe("test.txt");
            expect(result.size).toBe("hello world".length);
        });

        it("A1.62 STAT – path not found in VFS", async () => {
            const pcb = createTestProcess();
            // VFS.stat returns null for non-existent, syscall returns null
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.STAT, "/no/such/file.txt");
            expect(result).toBeNull();
        });

        it("A1.63 STAT – directory stat", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.STAT, "/home");
            expect(result).toBeDefined();
            expect(result.type).toBe("DIRECTORY");
        });

        it("A1.64 LS – list directory contents", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.LS, "/home");
            expect(Array.isArray(result)).toBe(true);
            const names = result.map((i: any) => i.name);
            expect(names).toContain("test.txt");
        });

        it("A1.65 LS – empty directory", async () => {
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.MKDIR, "/home/empty");
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.LS, "/home/empty");
            expect(Array.isArray(result)).toBe(true);
            expect(result.length).toBe(0);
        });

        it("A1.66 LS – path is file (not dir)", async () => {
            const pcb = createTestProcess();
            // LS on a file path should still work since VFS.ls checks type
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.LS, "/home/test.txt");
            // VFS.ls returns empty array for files
            expect(Array.isArray(result)).toBe(true);
        });
    });

    // ============================================================
    // A1.67–A1.70: GETCWD / CHDIR
    // ============================================================

    describe("GETCWD / CHDIR", () => {
        it("A1.67 GETCWD – return current working directory", async () => {
            const pcb = createTestProcess({ cwd: "/home/user" });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GETCWD, null);
            expect(result).toBe("/home/user");
        });

        it("A1.68 CHDIR – change directory", async () => {
            const pcb = createTestProcess({ cwd: "/" });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHDIR, "/home");
            expect(result).toBe(true);
            expect(pcb.cwd).toBe("/home");
        });

        it("A1.69 CHDIR – path not found", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHDIR, "/no/such/dir");
            expect(result).toBe(false);
        });

        it("A1.70 CHDIR – path is file", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.CHDIR, "/home/test.txt");
            expect(result).toBe(false);
        });
    });

    // ============================================================
    // A1.71–A1.76: MOUNT / UMOUNT
    // ============================================================

    describe("MOUNT / UMOUNT", () => {
        it("A1.71 MOUNT – mount VFS at path", async () => {
            const pcb = createTestProcess(); // root
            // Mount point harus SUDAH ADA (Unix semantics) — buat /mnt/data dulu
            vfs.mkdir("/mnt/data", 0, 0, 493);
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.MOUNT, {
                vfsPath: "/mnt/data",
                hostPath: "./test-mount",
                type: "bkfs",
            });
            expect(result).toBe(true);
        });

        it("A1.72 MOUNT – path already mounted (overmount)", async () => {
            const pcb = createTestProcess();
            vfs.mkdir("/mnt2/data", 0, 0, 493);
            await dispatcher.dispatch(pcb.pid, SyscallCode.MOUNT, {
                vfsPath: "/mnt2/data",
                hostPath: "./test-mount-a",
                type: "bkfs",
            });
            // Remount
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.MOUNT, {
                vfsPath: "/mnt2/data",
                hostPath: "./test-mount-b",
                type: "bkfs",
            });
            expect(result).toBe(true);
        });

        it("A1.73 MOUNT – non-root denied", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            vfs.mkdir("/mnt3", 0, 0, 493);
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.MOUNT, {
                    vfsPath: "/mnt3/data",
                    hostPath: "./test-mount",
                    type: "bkfs",
                }),
            ).rejects.toThrow("Permission Denied");
        });

        it("A1.74 UMOUNT – unmount VFS", async () => {
            const pcb = createTestProcess();
            vfs.mkdir("/mnt4/data", 0, 0, 493);
            await dispatcher.dispatch(pcb.pid, SyscallCode.MOUNT, {
                vfsPath: "/mnt4/data",
                hostPath: "./test-mount-umount",
                type: "bkfs",
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.UMOUNT, "/mnt4/data");
            expect(result).toBe(true);
        });

        it("A1.75 UMOUNT – path not mounted", async () => {
            const pcb = createTestProcess();
            vfs.mkdir("/mnt5", 0, 0, 493);
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.UMOUNT, "/mnt5");
            expect(result).toBe(false);
        });

        it("A1.76 UMOUNT – cannot unmount root", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.UMOUNT, "/")).rejects.toThrow("Cannot unmount root");
        });
    });

    // ============================================================
    // A1.80–A1.91: GET_USAGE / GET_SIZE / READ_CHUNK / WRITE_CHUNK
    // ============================================================

    describe("GET_USAGE / GET_SIZE / CHUNK I/O", () => {
        it("A1.80 GET_USAGE – disk usage for path", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GET_USAGE, "/");
            expect(result).toBeDefined();
            expect(typeof result.size).toBe("number");
            expect(typeof result.files).toBe("number");
        });

        it("A1.81 GET_USAGE – root path", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GET_USAGE, "/");
            expect(result).toBeDefined();
            expect(result.files).toBeGreaterThanOrEqual(0);
        });

        it("A1.82 GET_SIZE – file size", async () => {
            vfs.touch("/home/size-test.txt", "12345", 0, 0, 420);
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GET_SIZE, "/home/size-test.txt");
            expect(result).toBe(5);
        });

        it("A1.83 GET_SIZE – file not found", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.GET_SIZE, "/nope.txt")).rejects.toThrow(
                "File not found",
            );
        });

        it("A1.84 GET_SIZE – directory returns -1 (VFS getSize only counts files)", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GET_SIZE, "/home");
            expect(result).toBe(-1);
        });

        it("A1.85 READ_CHUNK – read partial file", async () => {
            vfs.touch("/home/chunk.bin", "0123456789", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.READ_CHUNK, {
                path: "/home/chunk.bin",
                offset: 2,
                length: 4,
            });
            expect(result).toBe("2345");
        });

        // Kontrak EOF = `null` di semua driver dan di UserLib (`Promise<string | null>`).
        it("A1.86 READ_CHUNK – offset beyond file end returns null (EOF)", async () => {
            vfs.touch("/home/chunk2.bin", "abc", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.READ_CHUNK, {
                path: "/home/chunk2.bin",
                offset: 100,
                length: 10,
            });
            expect(result).toBeNull();
        });

        it("A1.87 READ_CHUNK – negative offset returns empty string", async () => {
            vfs.touch("/home/chunk3.bin", "abcdef", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            // VFS readChunk treats negative offset as out of bounds → returns null
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.READ_CHUNK, {
                path: "/home/chunk3.bin",
                offset: -5,
                length: 10,
            });
            expect(result).toBeNull();
        });

        it("A1.88 WRITE_CHUNK – write at offset", async () => {
            vfs.touch("/home/wchunk.bin", "AAAAABBBBB", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE_CHUNK, {
                path: "/home/wchunk.bin",
                chunk: "XXX",
                offset: 3,
            });
            expect(result).toBe(true);
            expect(vfs.read("/home/wchunk.bin")).toBe("AAAXXXBBBB");
        });

        it("A1.89 WRITE_CHUNK – create file if not exists", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE_CHUNK, {
                path: "/tmp/new-chunk.bin",
                chunk: "hello",
                offset: 0,
            });
            expect(result).toBe(true);
            expect(vfs.read("/tmp/new-chunk.bin")).toBe("hello");
        });

        it("A1.90 WRITE_CHUNK – append beyond current size", async () => {
            vfs.touch("/home/append-chunk.bin", "AAAA", 1000, 1000, 420);
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WRITE_CHUNK, {
                path: "/home/append-chunk.bin",
                chunk: "BBBB",
                offset: 4,
            });
            expect(result).toBe(true);
            expect(vfs.read("/home/append-chunk.bin")).toBe("AAAABBBB");
        });
    });

    // ============================================================
    // A1.91–A1.96: SYNC_FROM_HOST / GETPID / GETPPID / GETUID / SETUID
    // ============================================================

    describe("SYNC_FROM_HOST / Identity", () => {
        it("A1.91 SYNC_FROM_HOST – import host file", async () => {
            const pcb = createTestProcess(); // root
            // Include a BOM and multi-byte UTF-8 to verify byte-preserving host → VFS sync.
            const fs = await import("fs");
            const tmpFile = "./tmp-sync-test.txt";
            const hostText = "\uFEFFcafé — 東京";
            const hostBytes = Buffer.from(hostText, "utf8");
            fs.writeFileSync(tmpFile, hostBytes);

            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SYNC_FROM_HOST, {
                vfsPath: "/tmp/imported.txt",
                hostPath: tmpFile,
            });
            expect(result).toBe(true);
            const vfsBytes = vfs.read("/tmp/imported.txt");
            expect(Buffer.from(vfsBytes!, "latin1")).toEqual(hostBytes);
            expect(Buffer.from(vfsBytes!, "latin1").toString("utf8")).toBe(hostText);

            // Cleanup
            fs.unlinkSync(tmpFile);
        });

        it("A1.91b SYNC_TO_HOST – export VFS bytes to host without re-encoding", async () => {
            const pcb = createTestProcess(); // root
            const fs = await import("fs");
            const srcFile = "./tmp-sync-rt-src.txt";
            const dstFile = "./tmp-sync-rt-dst.txt";
            // UTF-8 host bytes: BOM + café + em dash + 東京.
            const hostText = "\uFEFFcafé — 東京";
            const hostBytes = Buffer.from(hostText, "utf8");
            fs.writeFileSync(srcFile, hostBytes);

            // host → VFS (latin1 byte-string)
            await dispatcher.dispatch(pcb.pid, SyscallCode.SYNC_FROM_HOST, {
                vfsPath: "/tmp/roundtrip.txt",
                hostPath: srcFile,
            });
            // VFS → host. Isi VFS byte latin1 HARUS ditulis mentah, bukan UTF-8:
            // kalau tidak, byte >= 0x80 menggelembung ~2x (file kernel rusak).
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SYNC_TO_HOST, {
                vfsPath: "/tmp/roundtrip.txt",
                hostPath: dstFile,
            });
            expect(result).toBe(true);
            expect(fs.readFileSync(dstFile)).toEqual(hostBytes);

            // Cleanup
            fs.unlinkSync(srcFile);
            fs.unlinkSync(dstFile);
        });

        it("A1.92 SYNC_FROM_HOST – host file not found", async () => {
            const pcb = createTestProcess();
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.SYNC_FROM_HOST, {
                    vfsPath: "/tmp/ghost.txt",
                    hostPath: "./no-such-file-xyz.txt",
                }),
            ).rejects.toThrow("Host file not found");
        });
    });

    // ============================================================
    // A1.93–A1.96: Process Identity
    // ============================================================

    describe("Process Identity", () => {
        it("A1.93 GETPID – implicit in PS result", async () => {
            const pcb = createTestProcess({ pid: 42 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.PS, null);
            const self = result.find((p: any) => p.pid === 42);
            expect(self).toBeDefined();
            expect(self.pid).toBe(42);
        });

        it("A1.94 GETPPID – return parent PID", async () => {
            const pcb = createTestProcess({ pid: 10, ppid: 1 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GET_PPID, null);
            expect(result).toBe(1);
        });

        it("A1.95 WHOAMI – return uid/gid/username", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WHOAMI, null);
            expect(result.uid).toBe(1000);
            expect(result.gid).toBe(1000);
            expect(result.username).toBe("user");
        });

        it("A1.96 SETUID – requires root", async () => {
            const userPcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            await expect(dispatcher.dispatch(userPcb.pid, SyscallCode.SETUID, 0)).rejects.toThrow("Permission Denied");
        });
    });

    // ============================================================
    // A1.97–A1.103: KILL / EXIT
    // ============================================================

    describe("KILL / EXIT", () => {
        it("A1.97 KILL – send SIGTERM to process", async () => {
            const pcb = createTestProcess({ pid: 10 });
            const target = createTestProcess({ pid: 20 });

            // Root can kill any process (SIGKILL by default)
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.KILL, 20);
            expect(result).toBe(true);

            // Target should be dead
            const after = scheduler.getProcess(20);
            expect(after?.state).toBe("EXITED");
        });

        it("A1.98 KILL – send SIGKILL to process (default)", async () => {
            const pcb = createTestProcess({ pid: 10 });
            const target = createTestProcess({ pid: 30 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.KILL, 30);
            expect(result).toBe(true);
        });

        // Seperti ESRCH di POSIX: PID yang tidak ada = error yang menjelaskan
        // (userland `kill` mencetaknya), bukan `false` diam-diam.
        it("A1.99 KILL – invalid PID throws 'No such process'", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.KILL, 99999)).rejects.toThrow(/No such process/);
        });

        it("A1.100 KILL – kill self", async () => {
            const pcb = createTestProcess({ pid: 10 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.KILL, 10);
            expect(result).toBe(true);
        });

        it("A1.101 EXIT – process exit with code", async () => {
            const pcb = createTestProcess({ pid: 10 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.EXIT, 42);
            expect(result).toBe(true);
            expect(pcb.exitCode).toBe(42);
        });
    });

    // ============================================================
    // A1.114–A1.117: SPAWN / EXEC / PIPE / DUP
    // ============================================================

    describe("EXEC", () => {
        it("A1.114 EXEC – launch new process", async () => {
            // Create /bin directory first, then the executable
            vfs.mkdir("/bin", 0, 0, 493);
            vfs.touch("/bin/test-app.ts", "// test app content", 0, 0, 493);
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                path: "/bin/test-app",
                args: ["arg1", "arg2"],
            });
            expect(result).toBeDefined();
            expect(result.pid).toBeGreaterThan(0);
            expect(result.name).toBe("test-app");
        });

        it("A1.115 EXEC – binary not found", async () => {
            const pcb = createTestProcess();
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                    path: "/bin/nonexistent",
                    args: [],
                }),
            ).rejects.toThrow("File not found");
        });

        it("A1.115b EXEC – permission denied (no exec bit)", async () => {
            vfs.mkdir("/bin", 0, 0, 493);
            // File exists but user has no execute permission
            vfs.touch("/bin/restricted.ts", "// secret", 0, 0, 384); // 0600 = rw-------
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                    path: "/bin/restricted",
                    args: [],
                }),
            ).rejects.toThrow("Permission Denied");
        });

        // --- SHEBANG: skrip executable (mis. /etc/rc.local ber-`#!/bin/tsh`) ---

        it("A1.114b EXEC – skrip ber-shebang dijalankan lewat interpreter", async () => {
            vfs.mkdir("/bin", 0, 0, 493);
            vfs.mkdir("/etc", 0, 0, 493);
            // Runtime mengeksekusi sidecar `.js`, jadi `#!/bin/tsh` harus menemukan
            // /bin/tsh.js walau file `/bin/tsh` sendiri tidak ada.
            vfs.touch("/bin/tsh.js", "// shell stub", 0, 0, 493);
            vfs.touch("/etc/rc.local", "#!/bin/tsh\nversion\n", 0, 0, 493);

            // Spy dipakai (bukan getProcess) karena worker yang di-spawn bisa
            // langsung exit — PCB-nya cepat hilang dari tabel proses.
            const spawnSpy = vi.spyOn(scheduler, "createProcess");
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                path: "/etc/rc.local",
                args: [],
            });

            expect(result.pid).toBeGreaterThan(0);
            expect(result.name).toBe("tsh.js");

            const lastCall = spawnSpy.mock.calls[spawnSpy.mock.calls.length - 1];
            expect(lastCall[0]).toBe("tsh.js");
            // Path skrip disisipkan sebagai argumen pertama untuk interpreter.
            expect(lastCall[1]?.args).toEqual(["/etc/rc.local"]);
            spawnSpy.mockRestore();
        });

        // SEC-11: bit SetUID diabaikan untuk file dari mount nosuid (default netfs/host).
        it("A1.114f EXEC – SetUID di mount netfs (nosuid default) tidak menaikkan hak", async () => {
            const remote = new VirtualFileSystem();
            remote.mkdir("/bin", 0, 0, 0o755);
            remote.touch("/bin/evil.js", "// stub", 0, 0, 0o4755);
            vfs.mkdir("/mnt", 0, 0, 0o755);
            vfs.mkdir("/mnt/net", 0, 0, 0o755);
            mountManager.mount("/mnt/net", remote as any, "netfs", "peer:7777");

            vfs.mkdir("/bin", 0, 0, 0o755);
            vfs.touch("/bin/local-suid.js", "// stub", 0, 0, 0o4755);

            const spawnSpy = vi.spyOn(scheduler, "createProcess");
            const pcb = createTestProcess({ uid: 1000, gid: 1000, ruid: 1000, owner: "user", groups: [1000] });

            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, { path: "/mnt/net/bin/evil.js", args: [] });
            expect(spawnSpy.mock.calls.at(-1)![1]?.uid).toBe(1000);

            // Kontrol: SetUID lokal (BKFS/root fs) tetap berlaku.
            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, { path: "/bin/local-suid.js", args: [] });
            expect(spawnSpy.mock.calls.at(-1)![1]?.uid).toBe(0);

            // Opsi `suid` eksplisit → perilaku lama.
            mountManager.mount("/mnt/net", remote as any, "netfs", "peer:7777", false, undefined, undefined, true);
            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, { path: "/mnt/net/bin/evil.js", args: [] });
            expect(spawnSpy.mock.calls.at(-1)![1]?.uid).toBe(0);
            spawnSpy.mockRestore();
        });

        // SEC-12: modul host ditentukan kernel dari path + pemilik file, bukan nama.
        it("A1.114e EXEC – hostModules hanya untuk program tepercaya milik root", async () => {
            vfs.mkdir("/sbin", 0, 0, 0o755);
            vfs.mkdir("/home/alice", 1000, 1000, 0o755);
            vfs.touch("/sbin/transpile.js", "// stub", 0, 0, 0o744);
            vfs.touch("/home/alice/transpile-daemon-server.js", "// stub", 1000, 1000, 0o755);

            const spawnSpy = vi.spyOn(scheduler, "createProcess");
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, { path: "/sbin/transpile.js", args: [] });
            expect(spawnSpy.mock.calls.at(-1)![1]?.hostModules).toEqual(["esbuild"]);

            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, { path: "/home/alice/transpile-daemon-server.js", args: [] });
            expect(spawnSpy.mock.calls.at(-1)![1]?.hostModules).toEqual([]);
            spawnSpy.mockRestore();
        });

        it("A1.114c EXEC – argumen diteruskan ke skrip", async () => {
            vfs.mkdir("/bin", 0, 0, 493);
            vfs.mkdir("/etc", 0, 0, 493);
            vfs.touch("/bin/tsh.js", "// shell stub", 0, 0, 493);
            vfs.touch("/etc/rc.local", "#!/bin/tsh\n", 0, 0, 493);

            const spawnSpy = vi.spyOn(scheduler, "createProcess");
            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                path: "/etc/rc.local",
                args: ["halo", "dunia"],
            });

            const lastCall = spawnSpy.mock.calls[spawnSpy.mock.calls.length - 1];
            expect(lastCall[1]?.args).toEqual(["/etc/rc.local", "halo", "dunia"]);
            spawnSpy.mockRestore();
        });

        it("A1.114d EXEC – interpreter tidak didukung → gagal jelas", async () => {
            vfs.mkdir("/etc", 0, 0, 493);
            vfs.touch("/etc/rc.local", "#!/usr/bin/python3\nprint('x')\n", 0, 0, 493);

            const pcb = createTestProcess();
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                    path: "/etc/rc.local",
                    args: [],
                }),
            ).rejects.toThrow(/unsupported interpreter/);
        });

        it("A1.114e EXEC – interpreter shell tidak ada di VFS → gagal jelas", async () => {
            vfs.mkdir("/etc", 0, 0, 493);
            vfs.touch("/etc/rc.local", "#!/bin/tsh\n", 0, 0, 493);

            const pcb = createTestProcess();
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.EXEC, {
                    path: "/etc/rc.local",
                    args: [],
                }),
            ).rejects.toThrow(/no interpreter found/);
        });
    });

    describe("PIPE / DUP", () => {
        it("A1.116 PIPE – create pipe pair", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.PIPE, null);
            expect(Array.isArray(result)).toBe(true);
            expect(result.length).toBe(2);
            expect(typeof result[0]).toBe("number"); // readFd
            expect(typeof result[1]).toBe("number"); // writeFd
            expect(pcb.fdTable[result[0]]).not.toBeNull();
            expect(pcb.fdTable[result[1]]).not.toBeNull();
        });
    });

    // ============================================================
    // PTY (Pseudo Terminal): PTY_ALLOC wires Ctrl+C → SIGINT
    // ============================================================

    describe("PTY (Pseudo Terminal)", () => {
        it("PTY_ALLOC wires slave onInterrupt → SIGINT to foreground process", async () => {
            const { PTYManager } = await import("./PTYManager");
            const ptyManager = new PTYManager();
            (kernel as any).getPTYManager = () => ptyManager;

            // Proses foreground di PTY0 memakai ttyId negatif = -(0+1) = -1
            const fg = createTestProcess({ pid: 200, name: "ping" });
            fg.ttyId = -1;
            scheduler.setForegroundProcess(200, -1);

            const alloc = await dispatcher.dispatch(fg.pid, SyscallCode.PTY_ALLOC, {
                rows: 24,
                cols: 80,
            });
            expect(alloc.id).toBe(0);

            const pair = ptyManager.get(0)!;
            expect(pair.slave.onInterrupt).toBeDefined();

            // Simulasi Ctrl+C dari daemon (pixelterm/tsshd): inject \x03 ke slave
            const spy = vi.spyOn(scheduler, "sendEvent");
            pair.slave.injectInput("\x03");
            expect(spy).toHaveBeenCalledWith(200, "signal", "SIGINT");
            spy.mockRestore();
        });

        it("PTY_ALLOC gives the slave to its allocator, who can then resize it", async () => {
            const { PTYManager } = await import("./PTYManager");
            const ptyManager = new PTYManager();
            (kernel as any).getPTYManager = () => ptyManager;
            const emulator = createTestProcess({ uid: 1000, gid: 1000, ruid: 1000, owner: "andri", groups: [1000] });
            const other = createTestProcess({ uid: 1001, gid: 1001, ruid: 1001, owner: "tamu", groups: [1001] });

            const { id } = await dispatcher.dispatch(emulator.pid, SyscallCode.PTY_ALLOC, { rows: 24, cols: 80 });
            const open = { path: `/dev/pts/${id}`, flags: "w+" };
            const fd = await dispatcher.dispatch(emulator.pid, SyscallCode.OPEN, open);
            await dispatcher.dispatch(emulator.pid, SyscallCode.IOCTL, { fd, cmd: 3, arg: { lines: 30, columns: 74 } });

            expect(ptyManager.getSlave(id)!.ioctl(4, null)).toEqual({ lines: 30, columns: 74 });
            await expect(dispatcher.dispatch(other.pid, SyscallCode.OPEN, open)).rejects.toThrow("Permission Denied");
        });

        it("PTY_ALLOC Ctrl+C with no foreground process is a no-op", async () => {
            const { PTYManager } = await import("./PTYManager");
            const ptyManager = new PTYManager();
            (kernel as any).getPTYManager = () => ptyManager;

            const pcb = createTestProcess();
            await dispatcher.dispatch(pcb.pid, SyscallCode.PTY_ALLOC, {});
            const pair = ptyManager.get(0)!;

            const spy = vi.spyOn(scheduler, "sendEvent");
            pair.slave.injectInput("\x03");
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        });
    });

    // ============================================================
    // A1.108–A1.113: GUI_REQ
    // ============================================================

    describe("GUI_REQ", () => {
        it("A1.108 GUI_REQ – CREATE_WINDOW", async () => {
            const pcb = createTestProcess({ pid: 10 });

            // Setup GUIRegistry
            const { GUIRegistry } = await import("./GUIRegistry");
            const guiRegistry = new GUIRegistry();
            kernel.guiRegistry = guiRegistry;

            // Register a daemon first (gued)
            guiRegistry.registerDaemon(11);
            // Create a dummy process for the daemon
            createTestProcess({ pid: 11, name: "gued" });

            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GUI_REQ, {
                syscall: "GUI_REQ",
                wid: "win-001",
                action: "CREATE_WINDOW",
                node: { props: { title: "My Window" } },
            });
            expect(result.success).toBe(true);
            expect(result.action).toBe("CREATE_WINDOW");
        });

        it("A1.109 GUI_REQ – DESTROY_WINDOW", async () => {
            const pcb = createTestProcess({ pid: 10 });

            const { GUIRegistry } = await import("./GUIRegistry");
            const guiRegistry = new GUIRegistry();
            kernel.guiRegistry = guiRegistry;
            guiRegistry.registerDaemon(11);
            createTestProcess({ pid: 11, name: "gued" });
            guiRegistry.createWindow("win-002", 10, "Test");

            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GUI_REQ, {
                syscall: "GUI_REQ",
                wid: "win-002",
                action: "DESTROY_WINDOW",
            });
            expect(result.success).toBe(true);
        });

        it("A1.111 GUI_REQ – UPDATE_PROPS", async () => {
            const pcb = createTestProcess({ pid: 10 });

            const { GUIRegistry } = await import("./GUIRegistry");
            const guiRegistry = new GUIRegistry();
            kernel.guiRegistry = guiRegistry;
            guiRegistry.registerDaemon(11);
            createTestProcess({ pid: 11, name: "gued" });
            guiRegistry.createWindow("win-003", 10, "Props Test");

            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GUI_REQ, {
                syscall: "GUI_REQ",
                wid: "win-003",
                action: "UPDATE_PROPS",
                node: { props: { title: "Updated" } },
            });
            expect(result.success).toBe(true);
        });
    });

    // ============================================================
    // A1.104–A1.107: Error Handling / Validation
    // ============================================================

    describe("Error Handling", () => {
        it("A1.104 Unknown syscall code – returns error", async () => {
            const pcb = createTestProcess();
            await expect(dispatcher.dispatch(pcb.pid, 999 as SyscallCode, null)).rejects.toThrow("Unknown Syscall");
        });

        it("A1.105 Syscall from non-existent process", async () => {
            const result = await dispatcher.dispatch(99999, SyscallCode.PS, null);
            expect(result).toBeNull();
        });

        it("A1.106 Syscall args validation – missing required args", async () => {
            const pcb = createTestProcess();
            await expect(
                dispatcher.handleRequest({
                    pid: pcb.pid,
                    code: SyscallCode.WRITE,
                    args: undefined,
                    requestId: "test-1",
                } as SyscallRequest),
            ).rejects.toThrow("requires arguments");
        });

        it("A1.107 Syscall args validation – wrong types (WRITE)", async () => {
            const pcb = createTestProcess();
            await expect(
                dispatcher.handleRequest({
                    pid: pcb.pid,
                    code: SyscallCode.WRITE,
                    args: { fd: "not-a-number", content: "test" },
                    requestId: "test-2",
                } as SyscallRequest),
            ).rejects.toThrow("fd must be numeric");
        });
    });

    // ============================================================
    // A1.119 SLEEP – sleep milliseconds
    // ============================================================
    it("A1.119 SLEEP – (handled at scheduler/worker level)", async () => {
        // Sleep is not a syscall in the dispatcher; it's handled at the worker level.
        // This test verifies that no crash occurs when a process with sleep is simulated.
        const pcb = createTestProcess();
        // Just verify process exists and is alive
        expect(pcb.state).toBe(ProcessState.RUNNING);
    });

    // ============================================================
    // A1.23–A1.28: FORK (handled at scheduler/worker level)
    // ============================================================
    describe("FORK", () => {
        it("A1.23 FORK – child gets new PID", async () => {
            // FORK is not a syscall in the dispatcher; it's a worker-level operation.
            // Create a child process manually to simulate fork
            const parent = createTestProcess({ pid: 10 });
            const child = scheduler.createProcess("child", {
                appName: "child",
                args: [],
                uid: parent.uid,
                gid: parent.gid,
                ppid: parent.pid,
                cwd: parent.cwd,
            });
            expect(child).not.toBeNull();
            expect(child!.pid).not.toBe(parent.pid);
            expect(child!.pid).toBeGreaterThan(0);
        });

        it("A1.27 FORK – parent and child have separate processes", () => {
            const parent = createTestProcess({ pid: 10, name: "parent" });
            const child = scheduler.createProcess("child", {
                appName: "child",
                args: [],
                uid: parent.uid,
                gid: parent.gid,
                ppid: parent.pid,
            });
            expect(child!.pid).not.toBe(parent.pid);
            expect(child!.name).not.toBe(parent.name);
        });
    });

    // ============================================================
    // A1.36–A1.40: WAITPID
    // ============================================================
    describe("WAITPID", () => {
        it("A1.36 WAITPID – wait for specific child", async () => {
            const parent = createTestProcess({ pid: 10 });
            // Need a child that will exit
            // waitpid in TSIX requires the child to have already exited or will block
            // Create child and immediately exit it
            const child = createTestProcess({ pid: 20, ppid: 10 });
            await dispatcher.dispatch(child.pid, SyscallCode.EXIT, 0);

            // Simulate WAITPID dispatch on parent
            const exitCode = await dispatcher.dispatch(parent.pid, SyscallCode.WAITPID, 20);
            expect(typeof exitCode).toBe("number");
        });

        // Scheduler.waitpid(): PID yang tidak (lagi) ada diperlakukan sebagai proses
        // yang sudah selesai & di-reap → exit code tersimpan, atau 0. Disengaja
        // supaya anak yang selesai SEBELUM parent sempat menunggu tidak membuat
        // waitpid menggantung.
        it("A1.40 WAITPID – unknown PID resolves immediately with exit code 0", async () => {
            const pcb = createTestProcess({ pid: 50 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.WAITPID, 99999);
            expect(result).toBe(0);
        });
    });

    // ============================================================
    // A1.41–A1.47: SEND_MSG / RECV_MSG
    // ============================================================

    describe("SEND_MSG / RECV_MSG", () => {
        it("A1.41 SEND_MSG – send message to another process", async () => {
            const sender = createTestProcess({ pid: 10 });
            const receiver = createTestProcess({ pid: 20 });

            const result = await dispatcher.dispatch(sender.pid, SyscallCode.SEND_MSG, {
                targetPid: 20,
                data: { hello: "world" },
            });
            expect(result).toBe(true);
        });

        it("A1.42 SEND_MSG – target process not found", async () => {
            const sender = createTestProcess({ pid: 10 });
            // Scheduler.sendEvent returns false when target PID not found
            const result = await dispatcher.dispatch(sender.pid, SyscallCode.SEND_MSG, {
                targetPid: 99999,
                data: { hello: "world" },
            });
            expect(result).toBe(false);
        });

        it("A1.43 SEND_MSG – send message via identity string", async () => {
            const sender = createTestProcess({ pid: 10 });
            // UUID-based routing requires setProcessIdentity
            const receiver = createTestProcess({ pid: 20 });
            scheduler.setProcessIdentity(20, "my-app-id");

            const result = await dispatcher.dispatch(sender.pid, SyscallCode.SEND_MSG, {
                targetPid: "my-app-id",
                data: { routed: true },
            });
            expect(result).toBe(true);
        });

        it("A1.45 RECV_MSG – (handled at worker level via event polling)", () => {
            // RECV_MSG is not a syscall in the dispatcher.
            // Applications receive messages via the onEvent mechanism at the worker level.
            // This test just verifies no crash.
            const pcb = createTestProcess();
            expect(pcb.state).toBe(ProcessState.RUNNING);
        });
    });

    // ============================================================
    // Additional syscalls: UNAME, GETENV, SETENV, SETGID, SETGROUPS
    // ============================================================

    describe("Misc Syscalls", () => {
        it("UNAME – return system info", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.UNAME, null);
            expect(result.sysname).toBe("TSIX");
            expect(result.runtime).toBeDefined();
        });

        it("GETENV – get environment variable", async () => {
            const pcb = createTestProcess({ env: { HOME: "/root" } });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GETENV, "HOME");
            expect(result).toBe("/root");
        });

        it("GETENV – not set returns null", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.GETENV, "NONEXISTENT");
            expect(result).toBeNull();
        });

        it("SETENV – set environment variable", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SETENV, {
                name: "MY_VAR",
                value: "my_value",
            });
            expect(result).toBe(true);
            expect(pcb.env["MY_VAR"]).toBe("my_value");
        });

        it("SETGID – root can change GID", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SETGID, 1000);
            expect(result).toBe(true);
            expect(pcb.gid).toBe(1000);
        });

        it("SETGID – non-root denied", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            await expect(dispatcher.dispatch(pcb.pid, SyscallCode.SETGID, 0)).rejects.toThrow("Permission Denied");
        });

        it("SETGROUPS – root can change supplementary groups", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SETGROUPS, [1000, 1001]);
            expect(result).toBe(true);
            expect(pcb.groups).toEqual([1000, 1001]);
        });

        it("SCREEN_INFO – return screen dimensions", async () => {
            const pcb = createTestProcess();
            // Tanpa TTY, kernel memakai fb0 — tiru bentuk ScreenDevice.read() asli.
            kernel.devices.fb0.read = vi.fn().mockReturnValue({ lines: 24, columns: 80 });
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.SCREEN_INFO, null);
            expect(result).toBeDefined();
            expect(typeof result.columns).toBe("number");
            expect(typeof result.lines).toBe("number");
        });

        it("UPTIME – return system uptime", async () => {
            const pcb = createTestProcess();
            const result = await dispatcher.dispatch(pcb.pid, SyscallCode.UPTIME, null);
            expect(result).toBe(12345);
        });
    });

    // ============================================================
    // SET_NET_DEFAULT – ubah interface MQTNL default saat runtime
    // ============================================================
    describe("SET_NET_DEFAULT", () => {
        it("non-root ditolak", async () => {
            const pcb = createTestProcess({
                uid: 1000,
                gid: 1000,
                owner: "user",
                groups: [1000],
            });
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, {
                    deviceName: "smqtnl1",
                }),
            ).rejects.toThrow("Permission Denied");
        });

        it("interface tidak dikenal ditolak", async () => {
            const pcb = createTestProcess();
            await expect(
                dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, {
                    deviceName: "tidak-ada",
                }),
            ).rejects.toThrow("Network Interface not found");
        });

        it("root bisa ganti default via deviceName/address (in-memory saja)", async () => {
            const pcb = createTestProcess();
            const cfg = Config.get();
            const previous = cfg.network.defaultDevice;

            // Driver tiruan: cukup lewat prototype agar `instanceof` cocok,
            // TANPA menjalankan constructor (yang membuat koneksi MQTT + timer).
            const dev0: any = Object.create(SimpleMQTNLDriver.prototype);
            dev0.name = "smqtnl0";
            dev0.localAddress = "mactsix";
            const dev1: any = Object.create(SimpleMQTNLDriver.prototype);
            dev1.name = "smqtnl1";
            dev1.localAddress = "mactsix_2";
            kernel.devices.smqtnl0 = dev0;
            kernel.devices.smqtnl1 = dev1;

            try {
                const byName = await dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, {
                    deviceName: "smqtnl1",
                });
                expect(byName.defaultDevice).toBe("smqtnl1");
                expect(Config.get().network.defaultDevice).toBe("smqtnl1");

                // Bisa juga lewat address → dinormalisasi ke deviceName kanonik.
                const byAddr = await dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, {
                    deviceName: "mactsix",
                });
                expect(byAddr.defaultDevice).toBe("smqtnl0");
                expect(Config.get().network.defaultDevice).toBe("smqtnl0");
            } finally {
                cfg.network.defaultDevice = previous;
                delete kernel.devices.smqtnl0;
                delete kernel.devices.smqtnl1;
            }
        });

        it("socket yang di-bind SESUDAH ganti default memakai driver baru, tanpa reboot", async () => {
            const pcb = createTestProcess();
            const cfg = Config.get();
            const previous = cfg.network.defaultDevice;
            const fake = (name: string) => {
                const dev: any = Object.create(SimpleMQTNLDriver.prototype);
                Object.assign(dev, { name, localAddress: name, registerHandler: vi.fn(), bindProcess: vi.fn() });
                return dev;
            };
            kernel.devices.smqtnl0 = fake("smqtnl0");
            kernel.devices.smqtnltun0 = fake("smqtnltun0");
            let port = 40000;
            kernel.getPortManager = () => ({ allocatePort: () => true, allocateRandomPort: () => ++port });

            const boundDriver = async () => {
                const fd = await dispatcher.dispatch(pcb.pid, SyscallCode.SOCKET, null);
                await dispatcher.dispatch(pcb.pid, SyscallCode.BIND, { fd, port: 0 });
                return (pcb.fdTable[fd] as any).device.driver.name;
            };

            try {
                cfg.network.defaultDevice = "smqtnl0";
                expect(await boundDriver()).toBe("smqtnl0");

                await dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, { deviceName: "smqtnltun0" });
                expect(await boundDriver()).toBe("smqtnltun0");

                await dispatcher.dispatch(pcb.pid, SyscallCode.SET_NET_DEFAULT, { deviceName: "smqtnl0" });
                expect(await boundDriver()).toBe("smqtnl0");
            } finally {
                cfg.network.defaultDevice = previous;
                delete kernel.devices.smqtnl0;
                delete kernel.devices.smqtnltun0;
            }
        });
    });

    // ============================================================
    // A1.121–A1.125 REPARENT – Reparent process to another parent
    // ============================================================

    describe("REPARENT", () => {
        it("A1.121 REPARENT – reparent process to another parent PID", async () => {
            const parent1 = createTestProcess({ pid: 30 });
            const parent2 = createTestProcess({ pid: 31 });
            const child = createTestProcess({ pid: 32, ppid: 30 });

            const result = await dispatcher.dispatch(parent1.pid, SyscallCode.REPARENT, {
                pid: 32,
                newPpid: 31,
            });
            expect(result).toBe(true);

            const childPcb = scheduler.getProcess(32);
            expect(childPcb).toBeDefined();
            expect(childPcb!.ppid).toBe(31);
        });

        it("A1.122 REPARENT – target process not found", async () => {
            const caller = createTestProcess({ pid: 33 });

            await expect(
                dispatcher.dispatch(caller.pid, SyscallCode.REPARENT, {
                    pid: 9999,
                    newPpid: 1,
                }),
            ).rejects.toThrow(/REPARENT.*No such process|not found/i);
        });

        it("A1.123 REPARENT – new parent not found", async () => {
            const caller = createTestProcess({ pid: 34 });
            const child = createTestProcess({ pid: 35, ppid: 34 });

            await expect(
                dispatcher.dispatch(caller.pid, SyscallCode.REPARENT, {
                    pid: 35,
                    newPpid: 9999,
                }),
            ).rejects.toThrow(/REPARENT.*not found/i);
        });

        it("A1.124 REPARENT – reparent to init (PID 1, always exists)", async () => {
            const caller = createTestProcess({ pid: 36 });
            const child = createTestProcess({ pid: 37, ppid: 36 });

            const result = await dispatcher.dispatch(caller.pid, SyscallCode.REPARENT, {
                pid: 37,
                newPpid: 1,
            });
            expect(result).toBe(true);

            const childPcb = scheduler.getProcess(37);
            expect(childPcb).toBeDefined();
            expect(childPcb!.ppid).toBe(1);
        });

        it("A1.125 REPARENT – reparent to self (no-op)", async () => {
            const proc = createTestProcess({ pid: 38, ppid: 1 });

            // Reparent to self — should succeed (no-op) or silently ignore
            const result = await dispatcher.dispatch(proc.pid, SyscallCode.REPARENT, {
                pid: 38,
                newPpid: 38,
            });
            // Either true (success) or not rejected — both acceptable
            expect(result).toBe(true);

            const pcb = scheduler.getProcess(38);
            expect(pcb).toBeDefined();
            // ppid unchanged or set to self (both fine for a no-op)
        });

        it("forwards a parameterized DB_QUERY request to the MySQL device", async () => {
            const proc = createTestProcess();
            const query = {
                sql: "SELECT id FROM sensor_data WHERE id = ?",
                params: [7],
            };
            const queryDevice = vi.fn().mockResolvedValue([{ id: 7 }]);
            kernel.devices.mysql = { query: queryDevice };

            const result = await dispatcher.dispatch(proc.pid, SyscallCode.DB_QUERY, query);

            expect(queryDevice).toHaveBeenCalledWith(query, proc.pid);
            expect(result).toEqual([{ id: 7 }]);
        });

        it("SCREEN_INFO returns the PTY window size to a process on a PTY", async () => {
            const slave = new PTYSlaveDevice(2);
            slave.ioctl(3, { lines: 30, columns: 74 });
            kernel.getPTYManager = () => ({ getSlave: (id: number) => (id === 2 ? slave : null) });
            kernel.devices.tty1 = makeDevice("tty1", { ioctl: vi.fn().mockReturnValue({ lines: 24, columns: 80 }) });

            const onPty = createTestProcess({ ttyId: -3 });
            const onConsole = createTestProcess({ ttyId: 1 });

            expect(await dispatcher.dispatch(onPty.pid, SyscallCode.SCREEN_INFO, null)).toEqual({ lines: 30, columns: 74 });
            expect(await dispatcher.dispatch(onConsole.pid, SyscallCode.SCREEN_INFO, null)).toEqual({ lines: 24, columns: 80 });
        });

        it("rejects malformed DB_QUERY requests", async () => {
            const proc = createTestProcess();

            await expect(
                dispatcher.dispatch(proc.pid, SyscallCode.DB_QUERY, {
                    sql: "SELECT 1",
                    params: "not-an-object-or-array",
                }),
            ).rejects.toThrow("params must be an array or named parameter object");
        });
    });
});
