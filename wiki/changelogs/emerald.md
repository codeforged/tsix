# Changelog Emerald Widget Toolkit

> Format: `YYYY-MM-DD | Perubahan | Oleh`

---

## 2026-11-29

### Gambar di dialog `alert()` (emerald 1.0.1 - 1.0.2)

- **File:** `src/mirror/lib/emerald.ts`.
- **Perubahan:** `TAlertOptions.images`: SVG buatan program, dirender sebagai `<img>` data URI,
  caption di-escape, berjajar dan turun baris bila sempit. Kotak dialog dibatasi 90vh dan bisa
  digulir. Dipakai untuk QR di Lantana CP.
- **Oleh:** Claude

## 2026-11-19

### Opsi label sumbu dan padding `lineChart`

- **File:** `src/mirror/lib/emerald.ts`.
- **Perubahan:** `lineChart()` menerima `showXAxisLabels` dan
  `showYAxisLabels` (keduanya aktif secara default). Saat label disembunyikan,
  padding plot menyesuaikan agar ruang grafik tidak terbuang.
- **Dampak:** chart ringkas seperti Azalea dapat menyembunyikan angka sumbu
  tanpa membuat area garis terlalu sempit; chart lain tetap memakai tampilan
  default.
- **Oleh:** Copilot

## 2026-09-16

### ⚠️ Update batched (`updateProps` → `flushNow`) bisa HILANG di ekor rentetan panjang — status: **belum diperbaiki**

- **File:** `src/mirror/lib/emerald.ts` (class `Window`: `updateProps`, `scheduleFlush`, `flushNow`)
- **Temuan dari:** `wiki/changelogs/craving-tracker.md` (2026-09-16). Workaround dipasang di app tersebut; library belum disentuh.
- **Gejala:** `label.caption = "..."` / `screen.update(id, { text })` setelah rentetan panjang `await setContent(...)` **tidak sampai** ke browser, sementara node yang di-mount lewat `setContent()` sendiri (sendImmediate) selalu tampil. Label tetap berisi caption awal selamanya.
- **Bukti (bukan dugaan):**
  - Inspeksi DOM live: elemen label **ada** (benar posisi & style-nya) tapi `textContent` kosong / masih caption awal → bukan masalah layout, melainkan update yang tidak pernah terpakai.
  - Perekam WebSocket di browser DOME (`page.addInitScript` + bungkus `window.WebSocket`, lalu reload → menerima replay state): 8.245 `UPDATE_PROPS` diterima (termasuk payload 240 KB `img-child`), jadi jalur Kernel→DOME→browser **tidak** membatasi ukuran dan tidak memblokir; yang hilang spesifik update yang di-set di ekor rentetan.
  - Update batched **tunggal** (dipicu aksi user, mis. ganti skala → foto berubah) terbukti aman — jadi bukan "batched selalu gagal".
- **Analisis:** dua mekanisme di `flushNow()` yang bisa membuang update:
  1. `flushNow()` mengambil snapshot `entries` lalu di akhir memanggil `this.dirtyProps.clear()`. Update yang masuk **saat flush sedang berjalan** (menunggu `await sendImmediate`) ikut terhapus, padahal belum terkirim. Sementara `scheduleFlush()` menolak menjadwalkan flush baru karena `this.batchPromise` masih hidup → update itu tidak punya kesempatan terkirim.
  2. `flushNow()` `return` lebih awal ketika `dirtyProps.size === 0` **tanpa** mereset `batchPromise`/`batchTimer`. Bila kondisi itu terjadi, semua `scheduleFlush()` berikutnya hanya `return` (selamanya tidak ada flush) — update batched hilang diam-diam. Hal serupa terjadi bila ada `sendImmediate` yang melempar di tengah loop (promise tidak pernah di-resolve & state batch tidak direset).
- **Saran patch (belum diterapkan, perlu diuji di app lain: asteracea/krisan/file-cruiser):**
  ```ts
  private async flushNow(): Promise<void> {
    if (this.dirtyProps.size === 0) {
      this.batchPromise = null; this.batchTimer = null;   // WAJIB: jangan tinggalkan batch terkunci
      return;
    }
    for (const [targetId, props] of Array.from(this.dirtyProps.entries())) {
      this.dirtyProps.delete(targetId);                   // hapus HANYA yang sudah diambil
      try { await this.sendImmediate(GUIAction.UPDATE_PROPS, targetId, undefined, props); }
      catch (e) { /* jangan tinggalkan batch terkunci */ }
    }
    this.batchPromise = null; this.batchTimer = null;
  }
  ```
- **Workaround yang dipakai app:** tulis teks lewat jalur immediate `screen.setContent(hostId, { tag: "span", props: { text } })` (helper `writeText()`/`writeStatus()` di app craving-tracker), dan isi teks awal **sebelum mount** supaya ikut payload `MOUNT_NODE` pertama.
- **Dampak:** Perilaku saat ini: app yang mengandalkan `screen.update()` untuk teks bisa menampilkan nilai basi setelah rentetan render panjang. Belum ada perubahan perilaku di library.
- **Oleh:** Copilot · **Laporan/reproduksi:** kakang

## 2026-09-04

### `image()` siap diklik — `onClickId` + cursor pointer untuk `<img>`

- **File:** `src/mirror/lib/emerald.ts`
- **Perubahan:** helper `image()` (pembuat `<img>` virtual) kini memberi **cursor `pointer` + `userSelect: none`** otomatis bila `onClickId` diset. DOME client sudah memasang listener klik untuk `onClickId` di `<img>` juga.
- **Contoh:** `image({ src, onClickId: "x" })` lalu bind `app.on("x", "click", cb)`.
- **Oleh:** Copilot

## 2026-08-30

### Widget menerima prop `style`; radial gauge unit terpisah (`rg-unit`) + update runtime

- **File:** `src/mirror/lib/emerald.ts`
- **Perubahan:**
  - Semua fungsi widget (`sensorCard`, `relayCard`, `lineChart`, `radialGauge`, `sevenSegment`, `indicatorLamp`, `toggleSwitch`, `verticalGauge`, `slider`) kini menerima prop **`style`** dan meng-merge-nya **di atas** style default kartu (`{ ...default, ...props.style }`). Blok `Props:` di-dokumentasikan.
  - **radialGauge:** teks nilai sekarang number-only & tebal (`rg-val`, `font-weight: 700`, format `v % 1 === 0 ? round : toFixed(1)`), sedangkan unit dipisah ke elemen sendiri (`rg-unit-${id}`) di bawah nilai (ukuran kecil, warna `#888`) — bukan lagi "value unit" satu baris.
  - `setValue()` meng-update `rg-arc`, `rg-needle-group`, dan `rg-val`; `setUnit()` meng-update `_gaugeProps.unit` + teks `rg-unit` secara runtime.
- **Dampak:** Styling widget IoT bisa dikustomisasi dari opsi objek literal; unit radial gauge bisa diubah runtime.
- **Oleh:** Copilot

### Helper query `dom()` / `$` — navigasi & mutasi DOM app-side ala jQuery (lazy mode)

- **File:** `src/mirror/lib/emerald.ts`
- **Perubahan:**
  - Class baru **`DomQuery`** — hasil pencarian `dom()`: getter `length`, `ids`; traversal sinkron `next()`, `prev()`, `parent()`, `children()`, `first()`, `eq(i)` (semua resolve ke id); mutasi async `html(v)`, `text(v)`, `val(v)`, `style(obj)`, `update(props)`, `attr(k, v)` (mengirim batch `updateProps` via `window.updateProps`).
  - **`Window`** mendapat traversal: `siblingIdsOf(id)`, `parentIdOf(id)`, `childIdsOf(id)` (scan vdom).
  - Ekspor **`dom(target, ...ids)`** dan alias **`$`** — `target` boleh `Window` atau `Screen` (di-resolve ke `.win`). Mode **lazy**: pencarian di-resolve saat pemanggilan (app-side, tanpa query ke browser).
- **Contoh:**
  ```ts
  const $ = dom(win); // alias $ = dom
  $.eq(0).text("halo").style({ color: "red" });
  dom(win, "btn-1").next().html("<b>x</b>");
  ```
- **Dampak:** Pola navigasi DOM ala jQuery tanpa round-trip IPC — nyaman untuk manipulasi window berantai.
- **Oleh:** Copilot

## 2026-08-18

### Penambahan paramater left, top dan desktopCentered untuk positioning window dan screen

## 2026-08-15

### ConnectedTabulator — DataGrid baru berbasis Tabulator v6 (browser-side, theme-aware)

- **File:**
  - `src/mirror/lib/emerald.ts` — class `ConnectedTabulator` (API identik `ConnectedDataGrid`)
  - `src/mirror/lib/cashew.ts` — class `TTabulatorGrid` (API identik `TDataGrid`)
  - `src/mirror/opt/dome/dome-client-tabulator.js` **(baru)** — widget browser-side Tabulator
  - `src/mirror/opt/dome/dome-client.html` — CDN Tabulator 6.3.0 (JS + CSS `midnight`)
  - `src/mirror/opt/dome/dome-client-dom.js` — special-case tag `tabulator` di `buildDOM()`
  - `src/mirror/opt/dome/dome.ts` — relay `TB_*` (8 pesan) + static asset `dome-client-tabulator.js`
  - `src/mirror/opt/file-cruiser/file-cruiser.ts` — migrasi daftar file ke `ConnectedTabulator`
  - `src/mirror/opt/taskmgr/taskmgr.ts` — migrasi ke `ConnectedTabulator`
  - `src/mirror/usr/bin/bitshark.ts` — migrasi ke `TTabulatorGrid`
  - `src/mirror/opt/test/tab-demo.ts`, `tab-demo-csh.ts` **(baru)** — demo emerald & cashew
- **Latar belakang:** `ConnectedDataGrid` (render virtual-DOM app-side) sudah lama buggy (race `setContent`/mount, scroll reset saat seleksi, repaint sel di luar viewport, traffic IPC per-cell) dan sudah beberapa kali diperbaiki namun tidak tuntas. Pilihan: tambahkan grid browser-side yang stabil alih-alih memperbaiki yang lama.
- **Perubahan:**
  - **Widget baru** `ConnectedTabulator` (Emerald) & `TTabulatorGrid` (Cashew) — **ditambahkan, TIDAK menggantikan** `ConnectedDataGrid`/`TDataGrid` yang lama. Semua render (sort, resize kolom, selection, scroll) ditangani **Tabulator v6 di sisi browser** → bebas bug render, traffic IPC jauh lebih kecil (data dikirim sekali, render di browser).
  - **API 100% identik** dengan `ConnectedDataGrid`/`TDataGrid` → aplikasi consumer cukup ganti class, tidak perlu ubah logika. Ditambah `toggleSort()` di `TTabulatorGrid` (superset).
  - Komunikasi app→browser via relay DOME `TB_DATA / TB_APPEND / TB_COLS / TB_SORT / TB_SELECT / TB_CLEAR_SELECT / TB_DESTROY / TB_THEME` (pola `TChart`/uPlot); browser→app via event `tb_sort / tb_rowclick / tb_contextmenu / tb_select` (masuk ke `bindHandler`).
  - **Row-key stabil** via field `_tsixKey` (WeakMap app-side, objek user tidak dimutasi) → `selectedIndex`/`getRecord` tahan sort/refresh; `appendData()` inkremental (hanya baris baru dikirim).
  - **Race safety:** queue app-side `pendingDome` sampai PID DOME ter-resolve (`ensureDomePid`) + retry browser-side `withGrid` menunggu `initTabulator`.
  - **Theme-aware:** CSS Tabulator v6 hasil kompilasi memakai warna hardcoded (bukan CSS vars) → override stylesheet memetakan ke CSS var theme TSIX (`--bg/--surface/--accent/--text/--border/--accent-bg`) + push `TB_THEME` (warna `theme.colors`) saat mount & saat `THEME_CHANGED` → grid ikut dark/light theme secara otomatis.
  - `mount()` mendapat callback opsional ke-5 `onSelectionChange(index, record|null)` — menangani deselect (Tabulator toggle seleksi saat baris terpilih diklik lagi).
  - **Migrasi:** File Cruiser (daftar file + seleksi + double-click, field tersembunyi `_name/_isDir/_mode`, baris virtual `..`), Task Manager (`ConnectedTabulator`), bitshark (`TTabulatorGrid`).
- **Dampak:** Grid baru stabil, ringan, dan theme-aware; bug `ConnectedDataGrid` tidak lagi menghalangi app baru. Deploy: re-sync VFS + **restart DOME** (static asset di-cache saat startup) + hard-refresh browser (sekali).
- **Oleh:** Copilot · **Konsep, migrasi & validasi:** kakang

### Alert / Question / File Dialog tidak bisa diklik (tombol OK "cuek") — overlay layer global `pointer-events: none`

- **File:** `src/mirror/lib/emerald.ts`
- **Masalah:** Layer overlay global (`#__tsix_overlay_layer__`) dipasang `pointer-events: none` (dome-client-core.js) agar tidak memblokir klik ke window di bawahnya. `confirm()` eksplisit set `pointerEvents: "auto"`, tetapi `alert()`, `question()`, dan `_fileDialog()` **tidak** — dialog-dialog itu di-mount ke layer tersebut tanpa re-enable → dialog tampil tapi tidak menerima klik sama sekali (OK/Cancel "cuek"). Terlihat di bitshark: popup detail paket (`TDialogs.alert`) tidak bisa di-OK.
- **Perubahan:** Tambahkan `pointerEvents: "auto"` pada overlay + box di `Window.alert()`, `Window.question()`, dan `Screen._fileDialog()` (style `overlay` + `box` di `getStyle`) — konsisten dengan `confirm()`.
- **Dampak:** Semua dialog modal Emerald (alert, confirm, question, open/save file) kini interaktif. Deploy: sync `emerald.ts` ke VFS → restart app yang bersangkutan.
- **Oleh:** Copilot · **Laporan:** kakang (bitshark)

### Context menu (klik kanan) Task Manager tidak muncul — nama event Tabulator salah (`rowContextMenu` → `rowContext`)

- **File:** `src/mirror/opt/dome/dome-client-tabulator.js`
- **Masalah:** Di Tabulator v6, event klik-kanan baris bernama **`rowContext`** — bukan `rowContextMenu` (itu nama _option_ `contextMenu`, bukan event). Akibatnya listener tidak pernah terpanggil → `tb_contextmenu` tidak terkirim ke app → `showContextMenu()` di taskmgr tidak pernah dieksekusi → klik kanan tidak memunculkan menu.
- **Perubahan:** Ganti `table.on("rowContextMenu", ...)` → `table.on("rowContext", ...)` + `e.preventDefault()` agar menu konteks native browser tidak ikut muncul. Event outbound tetap `tb_contextmenu` (tidak berubah di sisi app).
- **Dampak:** Context menu Task Manager (Close SIGTERM / Kill SIGKILL) kembali berfungsi. Deploy: sync `dome-client-tabulator.js` ke VFS → **restart DOME** + hard-refresh browser.
- **Oleh:** Copilot · **Laporan:** kakang (taskmgr)

### Title bar dengan ikon — opsi `icon` pada Window/Screen (ikon dulu, baru judul)

- **File:** `src/mirror/lib/emerald.ts`, `src/mirror/opt/dome/dome-client-windows.js`, `src/mirror/opt/dome/dome-client-ui.js`, `src/mirror/opt/dome/dome-client.html`
- **Perubahan:**
  - `WindowOptions`/`ScreenOptions` + opsi baru `icon?: string` (emoji/teks). Diteruskan via `CREATE_WINDOW` → title bar.
  - `dome-client-windows.js`: title bar kini membangun dua span terpisah — `.tsix-titlebar-icon` (kiri) + `.tsix-titlebar-title` (judul). `btnContainer` (`margin-left:auto`) tetap menempel kanan.
  - `dome-client-ui.js` `handleWindowTitle`: query diarahkan ke `.tsix-titlebar-title` (fallback `.tsix-titlebar span`) — update judul tidak salah sasaran ke span ikon.
  - `dome-client.html`: CSS `.tsix-titlebar-icon` (margin-right, ukuran 14px).
  - Contoh: File Cruiser → `new Screen({ title: "File Cruiser", icon: "📁", ... })`.
- **Dampak:** Judul window bisa punya ikon di kiri. Tanpa `icon`, tampilan identik seperti sebelumnya (judul di kiri). Deploy: sync `emerald.ts` + modul DOME ke VFS → **restart DOME** + hard-refresh browser.
- **Oleh:** Copilot · **Permintaan:** kakang

### Icon title bar tidak tampak di sebagian app — `icon` tercecer di relay CREATE_WINDOW + auto-icon default

- **File:** `src/mirror/opt/dome/dome.ts`, `src/mirror/lib/emerald.ts`, `src/mirror/lib/cashew.ts`, `src/mirror/opt/eucalyptus/eucalyptus.ts`, `src/mirror/opt/ddc-sample/ddc-sample*.ts`
- **Masalah:** Sebagian window tampak punya ikon (app dengan emoji di string title, mis. taskmgr), tapi app yang pakai opsi `icon` eksplisit (file-cruiser) tidak — karena di `dome.ts` `case CREATE_WINDOW`, broadcast ke browser **tidak menyertakan `icon`** → tercecer di relay. App tanpa `icon` sama sekali (eucalyptus, DDC samples) juga tanpa ikon.
- **Perubahan:**
  - `dome.ts`: broadcast `CREATE_WINDOW` kini menyertakan `icon: node?.props?.icon || "🪟"` (+ field `icon` di `BrowserMessage`).
  - `emerald.ts`: helper `splitTitleIcon()` — `icon` eksplisit menang; kalau tidak, emoji di awal judul dipakai sebagai icon (judul dibersihkan, versi asli tetap untuk taskbar); fallback default `🪟` → **semua window otomatis punya ikon**.
  - `cashew.ts`: `TFormOptions` + `icon` (diteruskan ke `Screen`), jadi app Delphi-style (DDC) bisa kasih ikon.
  - Ikon eksplisit: eucalyptus `✏️`, DDC sample0..6 (`👋🎨🎈🧊🔥🚶🔥`).
- **Dampak:** Semua window menampilkan ikon di title bar (eksplisit, emoji-judul, atau default 🪟). Deploy: sync `emerald.ts`, `cashew.ts`, `dome.ts`, dan app terkait ke VFS → **restart DOME** + hard-refresh browser.
- **Oleh:** Copilot · **Laporan & permintaan:** kakang
