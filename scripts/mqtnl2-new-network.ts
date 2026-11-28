/**
 * mqtnl2-new-network — buat jaringan MQTNL2 baru dan cetak kode bergabungnya.
 *
 *   node -r esbuild-register scripts/mqtnl2-new-network.ts
 *
 * Salin baris `networkCode = …` ke `[iface.<nama>]` di src/sysconfig.conf pada
 * SEMUA node yang ingin satu jaringan (kode yang sama), lalu restart TSIX.
 * Kode bergabung setara password: jangan dibagikan di tempat umum.
 * (Sementara, sebelum CLI `tsix-net` dan installer di langkah 3.)
 */
import { deriveNetwork, encodeJoinCode, generateNetworkSecret } from "../src/common/mqtnl2/Mqtnl2Keys";

const secret = generateNetworkSecret();
const code = encodeJoinCode(secret);
console.log(`networkId   : ${deriveNetwork(secret).networkIdText}`);
console.log(`networkCode = ${code}`);
