/**
 * Import PERTAMA di src/main.ts: berhenti sebelum kernel dimuat bila Node.js
 * terlalu lama. Lihat NodeVersion.ts untuk alasannya.
 */
import { assertSupportedNode } from "./NodeVersion";

try {
    assertSupportedNode();
} catch (e: any) {
    console.error(`[FATAL] ${e.message}`);
    process.exit(1);
}
