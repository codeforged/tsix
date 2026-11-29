/**
 * Utf8ByteDecoder — decode BYTE UTF-8 yang tercampur di dalam string output.
 *
 * VFS menyimpan isi berkas sebagai string byte (1 char = 1 byte, lihat
 * VfsText.ts). Program seperti `cat`, `head`, atau login (motd) mencetak byte
 * itu apa adanya, jadi `—` (E2 80 94) sampai ke terminal sebagai tiga char
 * U+00E2 U+0080 U+0094 dan tampil sebagai `â` + dua kontrol tak terlihat.
 * Terminal sungguhan menerima byte dan men-decode UTF-8 di ujungnya; TTY TSIX
 * melakukan hal yang sama lewat kelas ini.
 *
 * Aturan:
 *   - Hanya rangkaian char ≤ U+00FF yang membentuk UTF-8 VALID dan LENGKAP yang
 *     diganti (bukan overlong, bukan surrogate, ≤ U+10FFFF).
 *   - Char Unicode sungguhan (> U+00FF) dan byte yang tidak membentuk UTF-8
 *     valid dibiarkan.
 *   - Rangkaian yang terpotong di AKHIR potongan ditahan sampai push berikutnya
 *     (atau `flush()`), karena output sering datang per potongan.
 */
export class Utf8ByteDecoder {
    private pending = "";

    /** Proses satu potongan output; kembalikan teks yang siap ditampilkan. */
    push(chunk: string): string {
        const data = this.pending + chunk;
        this.pending = "";
        let out = "";
        let i = 0;
        while (i < data.length) {
            const c = data.charCodeAt(i);
            const need = c >= 0xc2 && c <= 0xdf ? 1 : c >= 0xe0 && c <= 0xef ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : 0;
            if (need === 0) {
                out += data[i++];
                continue;
            }
            // Kumpulkan byte lanjutan (0x80-0xBF) yang tersedia.
            let k = 1;
            while (k <= need && i + k < data.length) {
                const cc = data.charCodeAt(i + k);
                if (cc < 0x80 || cc > 0xbf) break;
                k++;
            }
            if (k <= need && i + k === data.length) {
                // Terpotong di akhir potongan: tahan, mungkin disambung push berikutnya.
                this.pending = data.slice(i);
                break;
            }
            if (k <= need) {
                out += data[i++]; // lanjutan kurang: bukan UTF-8, biarkan
                continue;
            }
            const seq = data.slice(i, i + need + 1);
            const decoded = decodeStrict(seq);
            if (decoded === null) {
                out += data[i++];
                continue;
            }
            out += decoded;
            i += need + 1;
        }
        return out;
    }

    /** Keluarkan sisa yang tertahan apa adanya. */
    flush(): string {
        const rest = this.pending;
        this.pending = "";
        return rest;
    }

    get hasPending(): boolean {
        return this.pending.length > 0;
    }
}

function decodeStrict(seq: string): string | null {
    const b = Buffer.from(seq, "latin1");
    let cp: number;
    if (b.length === 2) cp = ((b[0] & 0x1f) << 6) | (b[1] & 0x3f);
    else if (b.length === 3) cp = ((b[0] & 0x0f) << 12) | ((b[1] & 0x3f) << 6) | (b[2] & 0x3f);
    else cp = ((b[0] & 0x07) << 18) | ((b[1] & 0x3f) << 12) | ((b[2] & 0x3f) << 6) | (b[3] & 0x3f);
    const min = b.length === 2 ? 0x80 : b.length === 3 ? 0x800 : 0x10000;
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    return String.fromCodePoint(cp);
}
