/**
 * Menulis src/bootloader.conf default untuk CI / clone baru.
 *
 * bootloader.conf di-gitignore (khusus host), padahal banyak test memuat Config
 * lewat Scheduler → Config.get(). `tsix:install` bersifat interaktif dan menyentuh
 * database, jadi untuk CI cukup tulis bagian boot dari konfigurasi default.
 * Tidak menimpa berkas yang sudah ada.
 */
import * as fs from "fs";
import * as path from "path";
import { createDefaultSysConfig } from "../src/common/SysConfigIni";
import { writeBootloader } from "./lib/sysconfig-file";

const target = path.resolve(__dirname, "../src/bootloader.conf");
if (fs.existsSync(target)) {
  console.log(`[ci-bootstrap] ${target} sudah ada, dilewati.`);
} else {
  writeBootloader(target, createDefaultSysConfig());
  console.log(`[ci-bootstrap] menulis ${target}`);
}
