import { BOOT_SECTIONS, stripSecretLines } from "../../src/common/SysConfigIni";
import { Config } from "../../src/common/Config";

/**
 * bootloaderForDistro(): bangun `src/bootloader.conf` untuk paket distro dari
 * konfigurasi mesin builder (`bootloader.conf`, atau `sysconfig.conf` lama).
 *
 * Paket distro hanya membawa bagian BOOT (`[kernel]` `[logger]` `[scheduler]`,
 * SEC-35). Shell, jaringan, tunnel, dan device milik node builder tidak pernah
 * ikut: installer node baru menulis `/etc/sysconfig.conf` sendiri di VFS. Baris
 * rahasia dibuang juga, untuk berjaga-jaga. Komentar di luar section, urutan,
 * dan akhir baris dipertahankan.
 */
export function bootloaderForDistro(text: string): string {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    // Header builder dibuang (bisa menyebut berkas/migrasi lama); diganti header bootloader.conf.
    const out: string[] = [...Config.bootHeader().split("\n").map((l) => `# ${l}`), ""];
    let keep = false;
    for (const line of text.split(/\r?\n/)) {
        const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
        if (sec) keep = BOOT_SECTIONS.has(sec[1].trim().toLowerCase());
        if (keep) out.push(line);
    }
    return stripSecretLines(out.join(eol));
}
