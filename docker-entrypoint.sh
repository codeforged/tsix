#!/bin/sh
# Start pertama: buat database + konfigurasi default (non-interaktif).
# Start berikutnya: pakai yang ada di volume /app/data.
set -e

mkdir -p /app/data

# src/bootloader.conf bersifat per-host dan di-gitignore; simpan di volume
# supaya ikut bertahan bersama database saat container dibuat ulang.
ln -sf /app/data/bootloader.conf /app/src/bootloader.conf

if [ ! -f /app/data/tsix.db ]; then
    echo "[docker] Database belum ada, membuat image TSIX baru (--defaults)..."
    npm run tsix:install -- --defaults --path data/tsix.db
    echo "[docker] Selesai. Akun root memakai password bawaan 'root' (login remote ditolak)."
    echo "[docker] Jalankan 'passwd' di konsol TSIX untuk menggantinya."
fi

exec "$@"
