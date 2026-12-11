#!/bin/bash
# Jalankan di VPS setelah build: bukti isolasi dengan flag yang SAMA dengan gateway.
set -u
cd "$(dirname "$0")"
NAME=tsix-playground-check
mapfile -t ARGS < <(node gateway.js --print-run-args)
docker rm -f $NAME >/dev/null 2>&1
docker "${ARGS[@]}" >/dev/null || exit 1
trap 'docker rm -f $NAME >/dev/null 2>&1' EXIT
fail=0
check() { if docker exec $NAME sh -c "$2" >/dev/null 2>&1; then echo "OK    $1"; else echo "GAGAL $1"; fail=1; fi; }

ok=0
for _ in $(seq 60); do
    docker exec $NAME socat -u OPEN:/dev/null TCP:127.0.0.1:8080 2>/dev/null && ok=1 && break
    sleep 1
done
[ $ok = 1 ] && echo "OK    DOME menjawab di dalam container" || { echo "GAGAL DOME tidak menyala"; fail=1; }

check "bukan root"                        '[ "$(id -u)" != 0 ]'
check "tanpa capability"                  'grep -q "^CapEff:[[:space:]]*0000000000000000" /proc/self/status'
check "no-new-privileges"                 'grep -q "^NoNewPrivs:[[:space:]]*1" /proc/self/status'
check "hanya interface loopback"          '[ "$(ls /sys/class/net)" = lo ]'
check "tidak bisa keluar ke internet"     '! timeout 5 socat -u OPEN:/dev/null TCP:1.1.1.1:443'
check "filesystem root read-only"         '! touch /app/x && ! touch /x'
check "tidak ada docker socket"           '[ ! -e /var/run/docker.sock ] && [ ! -e /run/docker.sock ]'
mounts=$(docker inspect -f '{{range .Mounts}}{{if ne .Type "tmpfs"}}{{.Source}} {{end}}{{end}}' $NAME)
[ -z "$mounts" ] && echo "OK    tidak ada folder host yang di-mount" || { echo "GAGAL mount host: $mounts"; fail=1; }
exit $fail
