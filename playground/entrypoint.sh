#!/bin/sh
# Root filesystem container read-only: database disalin ke tmpfs, hilang bersama sesi.
set -e
cp /app/system.db /run/tsix/system.db
cd /app
# Batas umur cadangan kalau gateway mati. `sleep` juga menahan stdin konsol tetap terbuka.
LIFE="${PLAY_MAX_SECONDS:-1800}"
sleep "$LIFE" | exec timeout "$LIFE" node -r esbuild-register -r tsconfig-paths/register \
    --max-old-space-size=256 src/main.ts > /dev/null 2>&1
