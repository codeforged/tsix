# TSIX Playground

Desktop TSIX publik: tiap pengunjung mendapat container sekali pakai.

```
browser ── HTTPS ──> nginx ──> gateway.js (127.0.0.1:7000) ── docker exec ──> container (tanpa jaringan)
```

**Anggap pengunjung menguasai seluruh isi container.** Batasnya container, bukan sandbox TSIX:
tanpa jaringan, root filesystem read-only, tanpa capability, bukan root, RAM/CPU/proses dibatasi,
tanpa mount host, dihapus setelah 15 menit atau 3 menit ditinggal.

Image dibangun dari recipe `scripts/twrapper/playground.json` (`--no-mirror`). Tidak ada node,
join code, atau database sungguhan di dalamnya. Menambah aplikasi: edit recipe lalu build ulang
(`tpkg install` di dalam sesi tidak bisa, karena tidak ada jaringan).

## Pasang di VPS

Butuh Docker, Node >= 22.15 (untuk gateway), nginx, dan sertifikat HTTPS.

```bash
sudo git clone https://github.com/codeforged/tsix.git /opt/tsix && cd /opt/tsix
sudo docker build -f playground/Dockerfile -t tsix-playground .
sudo ./playground/check-isolation.sh          # semua baris harus OK, kalau tidak JANGAN dibuka

sudo useradd --system --shell /usr/sbin/nologin tsixplay
sudo usermod -aG docker tsixplay
sudo cp playground/tsix-playground.service /etc/systemd/system/   # sesuaikan PLAY_ORIGIN
sudo systemctl daemon-reload && sudo systemctl enable --now tsix-playground
```

Lalu pasang `playground/nginx.conf.example`, dan di portal:

```html
<iframe src="https://play.iot-hub.site" width="100%" height="640" title="TSIX Playground"></iframe>
```

`PLAY_ORIGIN` harus sama persis dengan alamat yang dibuka browser. Iframe dari `iot-hub.site` ke
`play.iot-hub.site` masih satu situs, jadi cookie sesi tetap terkirim.

## Setelan gateway (environment)

| Variabel | Default | Arti |
| --- | --- | --- |
| `PLAY_MAX_SESSIONS` | 3 | Sesi bersamaan. Siapkan ±512 MB RAM per sesi |
| `PLAY_TTL_MINUTES` | 15 | Umur maksimal sesi |
| `PLAY_IDLE_MINUTES` | 3 | Dihapus kalau tidak ada koneksi |
| `PLAY_MEMORY`, `PLAY_CPUS` | 512m, 0.5 | Batas per container |
| `PLAY_RUNTIME` | | `runsc` untuk gVisor |

## Batas yang perlu diketahui

- Container berbagi kernel dengan VPS. Celah kernel Linux bisa menembusnya. Rajin update VPS;
  gVisor (`PLAY_RUNTIME=runsc`) atau VPS terpisah memberi lapisan tambahan.
- Gateway bisa memerintah Docker (setara root). Ia hanya listen di 127.0.0.1 dan tidak memasukkan
  input pengunjung ke argumen docker.
- Pembatasan satu sesi per IP bisa diakali dengan banyak IP; efeknya playground penuh, bukan jebol.
