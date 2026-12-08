# Spesifikasi MQTNL2 (draf untuk review)

> Status: **v0.1 (2026-11-28)**. Sudah diimplementasikan di node TSIX (kernel 0.4.0) dan
> firmware `tsixlib`; app Flutter menyusul. Dokumen ini adalah
> kontrak bersama untuk tiga implementasi: TSIX (driver `SimpleMQTNLDriver`),
> firmware `tsixlib` (ESP8266/ESP32), dan app dashboard Flutter. Semua angka byte
> di bawah **little-endian**, sama seperti format MQTNL 1.x.

## 1. Tujuan

| Tujuan | Lapisan |
|---|---|
| Node MQTNL milik jaringan berbeda di broker yang sama tidak saling bertemu (tidak ada tabrakan nama) | Namespace (§3) |
| Orang di broker yang tidak memegang kode bergabung tidak bisa membaca, menyuntik, mengubah, atau memutar ulang frame | AEAD jaringan + counter (§4–§6) |
| Dua node bernama sama di **dalam** satu jaringan terdeteksi saat boot | `ADDR_PROBE` (§7) |
| Paket sesi yang direkam tidak bisa diputar ulang oleh sesama anggota jaringan | Anti-replay sesi, SEC-09 (§8) |
| PIN dashboard tidak bisa ditebak offline dari transkrip | Handshake dashboard v2, SEC-04 (§9) |

**Bukan tujuan versi ini**: alamat kriptografis (SEC-21d). Format alamatnya sudah
dicadangkan (§3.2) supaya bisa ditambahkan tanpa mengubah frame.

## 2. Istilah

- **Node TSIX**: satu instalasi platform TSIX. Berjalan di atas Windows, Linux, atau macOS,
  di PC, laptop, server, sampai STB bekas berbasis Linux. Satu node TSIX bisa punya
  beberapa interface MQTNL (`smqtnl0`, `smqtnl1`, …), dan tiap interface adalah satu node
  MQTNL dengan alamatnya sendiri.
- **Node MQTNL**: satu individu jaringan yang berbicara protokol MQTNL (1.x atau 2) dan punya
  satu alamat. Contoh: interface sebuah node TSIX, device ESP32/ESP8266 (firmware `tsixlib`),
  atau app Android (dashboard Flutter). Di dokumen ini "pengirim" dan "penerima" selalu
  berarti node MQTNL.
- **Jaringan**: sekumpulan node MQTNL yang memegang `networkSecret` yang sama. Node MQTNL
  di broker yang sama tetapi berbeda jaringan tidak saling melihat.
- **Kode bergabung**: `networkSecret` dalam bentuk teks/QR (§3.3). Setara password jaringan.
- **Instance**: satu "kehidupan" pengirim. ID acak 32-bit (`instanceId`) dibuat sekali dan
  disimpan permanen (node: file; ESP: NVS/EEPROM). Mirip MAC address, tapi acak.
- **Counter**: 64-bit, naik terus per `(alamat, instanceId)`, tidak pernah mundur.

## 3. Jaringan, alamat, dan topik

### 3.1 Turunan kunci

```
networkSecret : 32 byte acak (CSPRNG)
networkId     = HKDF-SHA256(ikm = networkSecret, salt = "", info = "mqtnl2/network-id",   L = 16)
networkKey    = HKDF-SHA256(ikm = networkSecret, salt = "", info = "mqtnl2/network-aead", L = 32)
senderKey(src)= HKDF-SHA256(ikm = networkKey,    salt = "", info = "mqtnl2/sender/" || src, L = 32)
```

`networkId` ditulis base32 huruf kecil tanpa padding (26 karakter). Ia **bukan rahasia**.
`senderKey` per alamat pengirim membuat nonce dua pengirim berbeda tidak pernah bertabrakan
walaupun counter mereka sama.

### 3.2 Alamat

- Karakter: `[a-z0-9._-]` (huruf kecil, angka, `.`, `_`, `-`), panjang 1–63 (muat UUID
  `deviceId` Lantana, 36 karakter; buffer firmware `char[64]`). Huruf besar ditolak supaya `Rumah` dan `rumah` tidak
  menjadi dua node berbeda yang tampak sama.
  Tidak boleh mengandung `+`, `#`, `/` (karakter topik MQTT).
- `*` = broadcast. `localhost` = alias lokal, tidak pernah keluar ke broker.
- **Dicadangkan untuk SEC-21d**: alamat 27 karakter yang diawali huruf tipe kunci
  (`r`/`e`) + 26 karakter base32 = alamat kriptografis. Implementasi versi ini
  memperlakukannya sebagai nama biasa.

### 3.3 Kode bergabung

```
tsixnet2-<base32(networkSecret || SHA-256(networkSecret)[0:4])>
```

Empat byte terakhir = checksum untuk menangkap salah ketik. App menerima bentuk yang
sama lewat QR: `sudo tsix-net show --qr` menggambar QR berisi teks kode persis ini
(byte mode, `src/common/QrCode.ts`), dan app memverifikasi checksum sebelum mengisi
kolom. QR kode jaringan setara password: tampilkan hanya di layar yang tidak terlihat
orang lain, jangan difoto atau dicetak. Kode bergabung disimpan:

- **Node**: di VFS, `/etc/mqtnl2/<iface>.code` (root:root 0600, direktori 0700). Root
  dipasang sebelum interface dibuat, jadi kernel membacanya saat boot. Izin TSIX yang
  menjaganya (juga di host Windows yang tidak mengenal mode Unix). Dikelola dengan
  `sudo tsix-net create|join|show|rotate|leave` atau installer
  (`--new-network`, `--network-code <kode>`). Berkas yang bukan milik root, terbaca
  group/other, atau isinya rusak membuat interface **tidak dinyalakan**. Tidak ada
  berkas = MQTNL 1.x. Image distro produksi dilarang membawa `/etc/mqtnl2`. Baris lama
  `networkCode` di `sysconfig.conf` tidak dibaca (diberi peringatan).
- **ESP**: `secrets.h` (`TSIX_NETWORK_CODE`).
- **App**: secure storage.

State pengirim node TSIX (`instanceId` + blok counter per interface, §5.1): `.mqtnl2-state/<iface>.json` di
direktori kerja TSIX (host, 0600, di-ignore git), **sengaja di luar image**: memulihkan
`system.db` dari backup tidak boleh memundurkan counter (nonce terulang membongkar AEAD).
Menghapus berkas ini aman (instanceId baru).

### 3.4 Topik

```
unicast   : mqtnl2/<networkId>/<alamat>
broadcast : mqtnl2/<networkId>/*
```

Setiap interface subscribe **tepat dua** topik itu. Satu interface = satu jaringan.

## 4. Format frame

```
offset  ukuran  field
0       1       ver          = 0x02
1       1       type         jenis frame (§4.1)
2       1       fmt          0x00 = teks UTF-8, 0x01 = byte
3       1       flags        bit0 = payload dienkripsi sesi (§4.2), bit1 = forwarded (tidak dipakai, lihat §4.3),
                             bit lain = 0 (penerima menolak bit tak dikenal)
4       4       instanceId   pengirim
8       8       counter      pengirim
16      1       srcLen       1..63
17      n       src
.       1       dstLen       1..63
.       m       dst
.       2       srcPort
.       2       dstPort
.       2       fragCount    >= 1
.       2       fragIndex    < fragCount
.       4       totalSize    ukuran payload utuh (sebelum fragmentasi)
.       ...     ciphertext   payload fragmen ini, dienkripsi senderKey(src) (§5)
akhir   16      tag          Poly1305
```

Overhead tetap: 16 + 1 + 1 + 4 + 2 + 2 + 4 + 16 = **46 byte + panjang dua alamat**.

### 4.1 `type`

`type` = nilai `PacketFlags` 1.x apa adanya (0–255), karena aplikasi memakai flag sendiri
(transfer file 10–14, handshake 20–22). Driver hanya menafsirkan nilai di bawah; nilai lain
diteruskan ke aplikasi tanpa diubah.

| Nilai | Nama | Arti |
|---|---|---|
| 0x00 | DATA | data aplikasi (`FLAG_DATA`). Firmware lama memakai 0x0A; di MQTNL2 firmware memakai 0x00 |
| 0x01 / 0x02 | PING_REQUEST / PING_REPLY | sama dengan 1.x |
| 0x03 / 0x04 | BROADCAST_PING / BROADCAST_REPLY | sama dengan 1.x |
| 0x20 / 0x21 | ADDR_PROBE / ADDR_CONFLICT | §7 (nilai yang belum dipakai `PacketFlags`) |

### 4.2 `fmt` menggantikan prefix topik 1.x

Di 1.x, JSON / Binary / Binfeo dibedakan lewat prefix topik dan magic byte. Di MQTNL2
semuanya satu topik; `fmt` hanya memberi tahu penerima apakah payload diserahkan ke
aplikasi sebagai string atau Buffer. Pin protokol per port (`ioctl 0x1002`) tetap ada
di API, tapi hanya memilih `fmt` dan apakah driver mengenkripsi sesi.

Pemetaan kanal 1.x di firmware (`tsixlib`):

| 1.x | MQTNL2 `fmt` | bit0 `flags` | callback device |
|---|---|---|---|
| 1.0 JSON plaintext (`sendPlain`) | TEXT | 0 | `onPlainMessage` (bukan hex) |
| 1.0 JSON terenkripsi (`sendEncrypted`) | TEXT | 1 | `onEncryptedMessage` (hex nonce‖tag‖cipher) |
| 1.1 Binary/OTA (`sendRaw`) | BYTES | 0 | `onRawMessage` |
| 1.2 Binfeo (`sendBinfeo`) | BYTES | 1 | `onBinfeoMessage` |

Untuk TEXT, device tetap memakai deteksi hex seperti 1.x (aplikasi di node TSIX bisa mengenkripsi
sendiri tanpa memasang kunci di driver). Untuk BYTES, bit0 memilih Binfeo atau Raw, jadi
pengirim **wajib** menyetelnya dengan benar. Driver node menyetelnya bila lapisan sesi
diterapkan. Device tidak merakit fragmen: payload ke device maksimal 5120 byte per frame.

### 4.3 Bridge antar-broker (`forward`)

Bridge tidak memegang kunci jaringan, padahal seluruh header masuk AAD (§5). Karena itu bridge:

- subscribe hanya `mqtnl2/<networkId>/#` untuk jaringan yang disebutkan, tidak pernah `mqtnl2/#`;
- meneruskan frame **byte per byte** ke topik yang sama (bit `forwarded` tidak bisa disetel);
- mencegah echo dan loop dengan jejak hash frame yang sudah diteruskan;
- boleh menyaring alamat dan port, karena header tidak dienkripsi.

## 5. Enkripsi frame (lapisan jaringan)

- Algoritma: **ChaCha20-Poly1305** (RFC 8439), kunci `senderKey(src)`.
- **Nonce (12 byte)** = `instanceId (4) || counter (8)`.
- **AAD** = topik MQTT (UTF-8) `|| 0x00 ||` seluruh header dari offset 0 sampai
  sebelum ciphertext. Memindah frame ke topik lain, atau mengubah satu byte header,
  membuat tag gagal.
- Plaintext = payload fragmen apa adanya. Termasuk OTA: overhead ada di frame,
  bukan di payload, jadi panjang payload OTA tetap persis.

### 5.1 Counter dan persistensi

- Counter naik 1 untuk **setiap frame** (termasuk tiap fragmen) dan tidak pernah dipakai dua kali.
- Disimpan per blok: saat boot, pengirim membaca `counterBlock`, menulis `counterBlock + 1`
  ke penyimpanan, dan memakai rentang `[counterBlock * 1024, (counterBlock + 1) * 1024)`.
  Saat rentang habis, blok berikutnya ditulis dulu sebelum dipakai. Counter tidak pernah
  mundur setelah reboot.
- Ukuran blok hanya urusan pengirim (penerima tidak bergantung padanya). Node memakai 1024.
  Firmware memakai **16384** supaya flash ESP jarang ditulis: device yang mengirim tiap 5 detik
  menulis flash sekitar sekali sehari, bukan tiap 85 menit. Harga yang dibayar: setiap reboot
  melompati sisa blok, yang tidak berarti untuk counter 64-bit.
- Bila penyimpanan hilang (flash dihapus), device membuat **`instanceId` baru**; counter
  mulai dari 0 lagi dengan aman, karena nonce memuat `instanceId`.

### 5.2 Sumber acak

`networkSecret`, `instanceId`, nonce sesi, dan kunci sesi **wajib** dari CSPRNG:
Node `crypto.randomBytes`; ESP32 `esp_random()`; ESP8266 register RNG hardware
(`RANDOM_REG32` / `os_random`) secara langsung, **bukan** `random()` Arduino (yang
diam-diam pindah ke PRNG software begitu ada kode memanggil `randomSeed()`).

## 6. Urutan pemrosesan frame masuk

1. Panjang minimum, `ver == 0x02`, `type` dikenal, panjang alamat valid → kalau gagal: buang.
2. Topik yang diterima harus `mqtnl2/<networkId-sendiri>/<dst>` dan cocok dengan field `dst`.
3. Dekripsi + verifikasi tag dengan `senderKey(src)`. Gagal → buang, catat statistik
   `dropAead`, kirim event sniffer `DROP` (§10).
4. **Anti-replay jaringan**: jendela per `(src, instanceId)`: counter tertinggi + bitmap 64 frame
   terakhir. Sudah terlihat atau lebih tua dari jendela → buang (`dropReplay`). Simpan jendela
   untuk maksimal 4 `instanceId` terakhir per `src`, dan maksimal 1024 `src` (LRU).
5. Filter alamat (unicast ke diri sendiri atau broadcast), lalu reassembly per
   `(src, instanceId, srcPort, dstPort)`; fragmen kedaluwarsa setelah 30 detik.
6. Lapisan sesi per port (SecurityAgent, §8) bila port punya kunci sesi.
7. Ping / probe / dispatch ke aplikasi seperti 1.x.

Frame yang gagal di langkah 1–4 tidak pernah menyentuh `protocolRegistry`, filter, atau
aplikasi.

## 7. Deteksi alamat ganda (`ADDR_PROBE`)

- Saat interface naik, node mengirim `ADDR_PROBE` (broadcast, payload = alamat yang ingin
  dipakai) 3 kali berjarak 1 detik.
- Anggota yang **sudah** memakai alamat itu dengan `instanceId` berbeda membalas
  `ADDR_CONFLICT` (unicast ke alamat itu, payload = `instanceId` pemilik).
- Node yang menerima `ADDR_CONFLICT` tidak memakai alamat itu: interface tetap turun,
  dan log/boot menampilkan peringatan dengan saran nama lain.
- Device ESP melakukan hal yang sama sebelum mengirim data pertama.

Karena semua frame diautentikasi `networkKey`, hanya anggota jaringan yang bisa memicu
konflik. Ini mencegah tabrakan **tidak sengaja**; penyamaran **sengaja** oleh anggota
jaringan baru tertutup oleh SEC-21d.

## 8. Lapisan sesi v2 (SecurityAgent, SEC-09)

Format wire **tidak berubah ukurannya**: `IV (12) || tag (16) || ciphertext`. Yang berubah:

- IV tidak lagi acak penuh, melainkan `instance (8, acak per objek agent) || counter (4, LE)`.
  Counter naik per pesan; bila habis (2^32), agent memilih instance baru. Kunci sesi baru
  (`setSessionKey`) juga mengganti instance dan mengosongkan jendela penerima.
- **Kenapa instance 64-bit, bukan 32-bit**: kunci statis (`TSIX_API_KEY` di ESP, `netfsd --key`,
  PSK tunnel) dipakai ulang lintas restart, dan setiap restart membuat agent baru dengan counter
  dari 0. Dengan instance 32-bit acak, ribuan restart sepanjang umur kunci memberi peluang
  tabrakan sekitar 1 %, yaitu nonce terulang pada ChaCha20-Poly1305. Dengan 64-bit, peluangnya
  bisa diabaikan.
- Penerima menyimpan jendela anti-replay per instance pengirim (counter tertinggi + bitmap 64,
  maksimal 256 instance, LRU) dan menolak paket yang sudah pernah diterima atau lebih tua dari
  jendela. Jendela hanya digeser SETELAH tag terverifikasi.
- `securePacketIn*()` mengembalikan kegagalan (string kosong / `null`) untuk replay, sama seperti
  dekripsi gagal. Alasannya ada di `agent.lastInFailure`: `"auth"`, `"replay"`, atau
  `"malformed"`. Pemanggil yang membalas kegagalan dengan NACK (listener Lantana) membuang
  replay diam-diam, supaya penyadap tidak bisa memaksa device handshake ulang terus-menerus.
- Pengirim lama dengan IV acak penuh (firmware dan app sebelum versi ini) tetap diterima:
  setiap paketnya menjadi "instance" sendiri, sehingga duplikat persisnya tetap ditolak selama
  masih di dalam 256 instance terakhir.
- Kunci sesi yang diturunkan per sesi (tssh, scp, tpkg, Lantana, dashboard) membuat rekaman
  sesi lama tidak berlaku di sesi baru. Untuk kunci statis yang dipakai ulang lintas restart,
  replay **lintas restart oleh anggota jaringan** masih mungkin; replay oleh orang luar sudah
  ditolak lapisan jaringan (§6 langkah 4). Ini batasan yang diterima.
- API `SecurityAgent` tidak berubah; aplikasi tidak perlu diubah.

## 9. Handshake dashboard v2 (SEC-04)

Paket konfigurasi client berisi kode jaringan dan **kode dashboard**, ditambah PIN yang
diberikan terpisah. Kode dashboard diterbitkan `lantana-ctl dashboard key-issue|key-rotate|code`
atau Lantana CP, dan bukan rahasia. QR-nya ditampilkan di dialog Lantana CP dan oleh
`lantana-ctl dashboard … --qr`; QR hanya memuat kode dashboard, PIN tidak pernah masuk QR:

```
ldash2:<alamat server>:<dashboardId>:<base32(SHA-256(kunci publik X25519 server))>:<checksum 8>
```

`dashboardId` acak (bukan turunan PIN). Kunci server X25519 statis disimpan di
`/etc/lantana/keys/dashboard-x25519.json` (root 0600) dan harus stabil, karena semua kode
dashboard yang sudah dibagikan memin fingerprint-nya.

```
C → S  LANTANA_DASH2_HELLO      { dashboardId, clientNonce(16) }
S → C  LANTANA_DASH2_CHALLENGE  { serverNonce(16), serverPublicKey }
C      SHA-256(serverPublicKey) == fingerprint di kode dashboard? (kalau tidak: berhenti)
C → S  LANTANA_DASH2_AUTH       { ephemeralKey, sealed }
S      batas percobaan per dashboardId; buka sealed; scrypt(pinHash) == verifier?
S → C  LANTANA_DASH_AUTH_OK     dienkripsi sessionKey (SecurityAgent)

ss         = X25519(ephemeral client, kunci server)
salt       = utf8(clientNonce + "|" + serverNonce)
authKey    = HKDF-SHA256(ss, salt, "LANTANA-DASH2-AUTH|<dashboardId>|<ephemeralKey>", 32)
sessionKey = HKDF-SHA256(ss, salt, "LANTANA-DASH2-SESSION|<dashboardId>|<ephemeralKey>", 32)
sealed     = ChaCha20-Poly1305(authKey, nonce 0^12,
               aad = "LANTANA-DASH2|<dashboardId>|<clientNonce>|<serverNonce>|<ephemeralKey>",
               {"pinHash": SHA-256(PIN) hex})
```

- Transkrip yang disadap tidak bisa dipakai menguji tebakan PIN: `pinHash` hanya ada di dalam
  AEAD yang kuncinya butuh kunci privat server.
- Anggota jaringan yang menyamar sebagai alamat server (MITM) gagal: kunci publiknya tidak cocok
  dengan fingerprint yang dipin, dan tanpa kunci privat ia tidak bisa membuat `AUTH_OK`.
- Server menyimpan `scrypt(SHA-256(PIN))` (N=16384, r=8, p=1, salt 16 byte), bukan
  `SHA-256(PIN)`. `accessKeyHash` lama dimigrasi otomatis tanpa menerbitkan ulang PIN.
- Batas: 5 kegagalan per `dashboardId` per 15 menit, lalu diblokir 15 menit; tidak bergantung
  pada alamat pengirim.
- Handshake v1 (keyTag + HMAC dari PIN) dihapus; client lama mendapat NACK yang jelas.
- Keputusan pemilik (2026-11-29): **X25519** untuk kunci server dashboard (tanpa dependensi baru
  di app; menyimpang dari §14 butir 2 khusus untuk dashboard), satu kode dashboard, v1 langsung
  dihapus.
- Vektor uji: `scripts/fixtures/dash2-test-vectors.json` (node), salinannya di app Flutter.

## 10. Sniffer (bitshark)

Event `NET_SNIFF` mendapat field: `networkId`, `instanceId`, `counter`, `fmt`, `layer`
(`wire` = ciphertext jaringan, `net` = setelah lapisan jaringan, `plain` = setelah sesi), dan
event baru `NET_DROP` `{ reason: "aead" | "replay" | "foreign-network" | "malformed", src?, topic }`.
Hak akses sniffer (SEC-34): `NET_SNIFFER_REGISTER` hanya untuk root atau anggota grup
`netsniff` (`groupadd netsniff`, lalu `usermod -aG netsniff <user>`; berlaku setelah login ulang).
Plaintext (`--decrypt`) tetap khusus root.

## 11. Batasan ukuran (ESP)

- Buffer MQTT `tsixlib`: 6144 byte. Node TSIX memecah payload ke fragmen 5120 byte, jadi
  frame terbesar = 5120 + 46 + dua alamat (≤ 126) ≈ 5292 byte, ditambah topik → muat.
- Chunk OTA (4096 byte) selalu satu frame.
- Device ESP tidak merakit fragmen (§4.2): pesan ke device harus ≤ 5120 byte. Fragmen
  ke device dibuang dan dihitung (`dropFragmented`).

## 12. Migrasi

- MQTNL 1.x (`mqtnl@1.0/1.1/1.2`) **tidak kompatibel** dua arah. Selama transisi, driver yang
  menerima frame 1.x (bila masih subscribe untuk diagnosis) mencatat sekali per pengirim:
  "frame MQTNL 1.x dari <alamat> diabaikan; perbarui ke mqtnl2".
- Setelah TSIX, firmware, dan app semua pindah, kode 1.x dihapus (tidak ada jalur downgrade).

## 13. Uji (vektor)

Implementasi wajib lulus vektor uji yang sama (dibangkitkan oleh skrip referensi Node saat
implementasi): turunan HKDF dari `networkSecret` tetap, encode/decode kode bergabung, satu
frame DATA teks dan satu frame byte (hex lengkap), frame dengan tag dirusak, frame replay,
dan transkrip handshake dashboard v2 dengan kunci uji.

## 14. Keputusan pemilik (2026-11-28)

1. Source app Flutter dashboard: `flutter/` di repo ini.
2. Kunci server/node tetap **RSA-2048** di versi ini; Ed25519 bersama SEC-21d.
3. Format kode bergabung `tsixnet2-…` dan `TSIX_NETWORK_CODE` di `secrets.h`: **disetujui**.
4. Kode jaringan node TSIX disimpan di VFS (`/etc/mqtnl2/<iface>.code`), bukan di `sysconfig.conf`.
5. Node MQTNL = interface@node TSIX (atau satu device / app).
6. MQTNL 1.x **dihapus sepenuhnya** setelah MQTNL2 stabil. Belum ada perangkat 1.x di tempat client;
   satu-satunya pemakai adalah smarthome milik pemilik, yang akan di-upgrade. Sampai saat itu,
   interface tanpa kode tetap 1.x untuk masa transisi.
7. (2026-11-30) MQTNL2 dipakai seterusnya: pekerjaan baru hanya untuk MQTNL2. Interface tunnel
   hanya MQTNL2, dengan kode node sebagai default (`/etc/mqtnl2/<tunnel>.code` menimpanya).
