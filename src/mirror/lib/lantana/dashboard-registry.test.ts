/**
 * dashboard-registry.test.ts — Portable dashboard di dashboard.json.
 */

import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import { DashboardRegistry } from "./dashboard-registry";

/** SHA-256(PIN) hex — yang dikirim client di dalam AUTH v2 (SEC-04). */
function pinHash(pin: string): string {
    return crypto.createHash("sha256").update(pin, "utf8").digest("hex");
}

describe("key dashboard", () => {
    it("menerbitkan PIN dan hanya menyimpan verifier scrypt (bukan SHA-256(PIN))", () => {
        const dashboards = new DashboardRegistry();

        const issued = dashboards.issueAccessKey("root");
        const saved = JSON.stringify(dashboards.toJSON());

        expect(issued.dashboardId).toBeGreaterThanOrEqual(1000);
        expect(dashboards.get("root", issued.dashboardId)?.title).toBe(
            `Dashboard ${issued.dashboardId}`,
        );
        expect(issued.accessKey).toMatch(/^\d{6}$/);
        expect(dashboards.verifyPin(issued.dashboardId, pinHash(issued.accessKey))?.accountId).toBe("root");
        expect(dashboards.verifyPin(issued.dashboardId, pinHash("000000"))).toBeNull();
        expect(saved).not.toContain(issued.accessKey);
        expect(saved).not.toContain(pinHash(issued.accessKey));
        expect(saved).toContain("accessKeyVerifier");
        expect(saved).not.toContain("accessKeyHash");
        expect(dashboards.toJSON()[0].accountId).toBe("root");
    });

    it("memakai dashboardId yang ditentukan pemanggil", () => {
        const dashboards = new DashboardRegistry();

        const issued = dashboards.issueAccessKey("root", 4242);

        expect(issued.dashboardId).toBe(4242);
        expect(dashboards.get("root", 4242)?.title).toBe("Dashboard 4242");
    });

    it("PIN diverifikasi per dashboardId; dashboardId lain / tidak ada → null", () => {
        const dashboards = new DashboardRegistry();
        const a = dashboards.issueAccessKey("root", 4242);
        dashboards.issueAccessKey("root", 4343);

        expect(dashboards.verifyPin(4242, pinHash(a.accessKey))?.dashboard.dashboardId).toBe(4242);
        expect(dashboards.verifyPin("4242", pinHash(a.accessKey))?.accountId).toBe("root");
        expect(dashboards.verifyPin(9999, pinHash(a.accessKey))).toBeNull();
        expect(dashboards.verifyPin(4242, "zz")).toBeNull();
    });

    it("rotasi PIN: PIN lama tidak berlaku, PIN baru berlaku; revoke mencabut", () => {
        const dashboards = new DashboardRegistry();
        const first = dashboards.issueAccessKey("root");

        const rotated = dashboards.rotateAccessKey("root", first.dashboardId);

        expect(rotated.dashboardId).toBe(first.dashboardId);
        if (rotated.accessKey !== first.accessKey) {
            expect(dashboards.verifyPin(first.dashboardId, pinHash(first.accessKey))).toBeNull();
        }
        expect(dashboards.verifyPin(first.dashboardId, pinHash(rotated.accessKey))?.accountId).toBe("root");
        dashboards.revokeAccessKey("root", first.dashboardId);
        expect(dashboards.verifyPin(first.dashboardId, pinHash(rotated.accessKey))).toBeNull();
    });

    it("menolak dashboardId duplikat atau tidak valid", () => {
        const dashboards = new DashboardRegistry();
        dashboards.issueAccessKey("root", 4242);

        expect(() => dashboards.issueAccessKey("anak", "4242")).toThrow(/sudah dipakai/);
        expect(() => dashboards.issueAccessKey("root", 0)).toThrow(/integer positif/);
        expect(() => dashboards.issueAccessKey("root", -1)).toThrow(/integer positif/);
        expect(() => dashboards.issueAccessKey("root", 1.5)).toThrow(/integer positif/);
        expect(() => dashboards.issueAccessKey("root", "abc")).toThrow(/integer positif/);
    });

    it("menambahkan beberapa dashboard dan mengelola key secara terpisah", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("root");
        const second = dashboards.issueAccessKey("root");
        expect(second.dashboardId).not.toBe(issued.dashboardId);

        const firstDashboard = dashboards.get("root", issued.dashboardId)!;
        firstDashboard.title = "Sensor Rumah";
        firstDashboard.dashboardItems.push({
            id: "temp",
            type: "text",
            title: "Suhu",
            icon: "thermostat",
            updateInterval: 60,
            deviceId: "device-1",
            schemeId: 101,
        });

        const rotated = dashboards.rotateAccessKey("root", issued.dashboardId);
        expect(rotated.dashboardId).toBe(issued.dashboardId);
        if (rotated.accessKey !== issued.accessKey) {
            expect(dashboards.verifyPin(issued.dashboardId, pinHash(issued.accessKey))).toBeNull();
        }
        expect(dashboards.verifyPin(rotated.dashboardId, pinHash(rotated.accessKey))?.accountId).toBe("root");

        dashboards.revokeAccessKey("root", second.dashboardId);
        expect(dashboards.verifyPin(second.dashboardId, pinHash(second.accessKey))).toBeNull();
        expect(dashboards.verifyPin(rotated.dashboardId, pinHash(rotated.accessKey))?.accountId).toBe("root");
        expect(firstDashboard.dashboardItems).toHaveLength(1);
        expect(dashboards.listByAccount("root")).toHaveLength(2);
        expect(firstDashboard.title).toBe("Sensor Rumah");

        const restored = DashboardRegistry.fromJSON(
            JSON.parse(JSON.stringify(dashboards.toJSON())),
        );
        expect(restored.get("root", issued.dashboardId)?.title).toBe("Sensor Rumah");
    });

    it("mencari dashboard lintas akun", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("anak");
        expect(dashboards.find(issued.dashboardId)?.accountId).toBe("anak");
        expect(dashboards.find(999999)).toBeUndefined();
    });

    it("memperbarui dashboard dengan validasi dan menghapusnya", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("root");

        dashboards.update("root", issued.dashboardId, {
            title: "Sensor Rumah",
            dashboardItems: [
                {
                    type: "text",
                    title: "Suhu",
                    icon: "thermostat",
                    updateInterval: 5,
                    deviceId: "device-1",
                    schemeId: 101,
                },
            ],
        });

        expect(dashboards.get("root", issued.dashboardId)).toMatchObject({
            title: "Sensor Rumah",
            dashboardItems: [{ title: "Suhu" }],
        });
        expect(() =>
            dashboards.update("root", issued.dashboardId, {
                dashboardItems: [{ type: "unknown" } as any],
            }),
        ).toThrow(/type tidak dikenal/);

        dashboards.remove("root", issued.dashboardId);
        expect(dashboards.listByAccount("root")).toEqual([]);
        expect(dashboards.find(issued.dashboardId)).toBeUndefined();
    });

    it("menerima switch dengan prefix command dan menolak prefix yang tidak aman", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("root");
        const switchItem = {
            type: "switch" as const,
            title: "Lampu",
            icon: "lightbulb",
            updateInterval: 5,
            deviceId: "device-1",
            schemeId: 101,
            commandPrefix: "RELAY_1",
        };

        dashboards.update("root", issued.dashboardId, {
            dashboardItems: [switchItem],
        });
        expect(
            dashboards.get("root", issued.dashboardId)?.dashboardItems[0],
        ).toMatchObject({ type: "switch", commandPrefix: "RELAY_1" });

        dashboards.update("root", issued.dashboardId, {
            dashboardItems: [
                {
                    type: "switch",
                    title: "Lampu",
                    icon: "lightbulb",
                    updateInterval: 5,
                    deviceId: "device-1",
                    commandPrefix: "RELAY_1",
                },
            ],
        });
        expect(
            dashboards.get("root", issued.dashboardId)?.dashboardItems[0],
        ).not.toHaveProperty("schemeId");

        expect(() =>
            dashboards.update("root", issued.dashboardId, {
                dashboardItems: [
                    {
                        type: "text",
                        title: "Suhu",
                        icon: "thermostat",
                        updateInterval: 5,
                        deviceId: "device-1",
                    } as any,
                ],
            }),
        ).toThrow(/schemeId wajib/);
        expect(() =>
            dashboards.update("root", issued.dashboardId, {
                dashboardItems: [{ ...switchItem, commandPrefix: "RELAY_1:OFF" }],
            }),
        ).toThrow(/commandPrefix/);
        expect(() =>
            dashboards.update("root", issued.dashboardId, {
                dashboardItems: [{ ...switchItem, commandPrefix: "" }],
            }),
        ).toThrow(/commandPrefix/);
    });
});

describe("serialisasi", () => {
    it("round-trip mempertahankan dashboard, item, dan createdAt", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("root");
        dashboards.get("root", issued.dashboardId)!.dashboardItems.push({
            id: 1,
            type: "radialGauge",
            title: "Kelembapan",
            icon: "water_drop",
            updateInterval: 30,
            deviceId: "device-1",
            schemeId: 102,
        });
        const record = dashboards.toJSON()[0];
        record.createdAt = 1700000000000;

        const restored = DashboardRegistry.fromJSON(
            JSON.parse(JSON.stringify(dashboards.toJSON())),
        );
        expect(restored.get("root", issued.dashboardId)?.dashboardItems).toHaveLength(1);
        expect(restored.toJSON()[0].createdAt).toBe(1700000000000);
        expect(restored.verifyPin(issued.dashboardId, pinHash(issued.accessKey))?.accountId).toBe("root");
        expect(restored.migratedLegacyPins).toBe(false);
    });

    it("memigrasikan format object lama menjadi array dan menolak accessKey mentah", () => {
        const legacyRecords = [
            {
                accountId: "root",
                portableDashboard: {
                    dashboardId: 1000,
                    title: "Rumah",
                    accessKeyHash: "a".repeat(64),
                    dashboardItems: [],
                },
                createdAt: 1,
            },
        ] as any;
        const restored = DashboardRegistry.fromJSON(legacyRecords);

        expect(restored.listByAccount("root")).toHaveLength(1);
        // accessKeyHash lama (SHA-256(PIN)) → verifier scrypt; PIN lama tetap berlaku (SEC-04).
        expect((restored.get("root", 1000) as any)?.accessKeyHash).toBeUndefined();
        expect(restored.get("root", 1000)?.accessKeyVerifier).toMatch(/^scrypt\$/);
        expect(restored.verifyPin(1000, "a".repeat(64))?.accountId).toBe("root");
        expect(restored.migratedLegacyPins).toBe(true);
        expect(JSON.stringify(restored.toJSON())).not.toContain("a".repeat(64));
        expect(Array.isArray(restored.toJSON()[0].portableDashboard)).toBe(true);
        expect(() =>
            DashboardRegistry.fromJSON([
                {
                    ...legacyRecords[0],
                    portableDashboard: [
                        { dashboardId: 1000, accessKey: "raw", dashboardItems: [] },
                    ],
                },
            ]),
        ).toThrow(/accessKey mentah/);
        expect(() =>
            DashboardRegistry.fromJSON([
                legacyRecords[0],
                { ...legacyRecords[0], accountId: "other" },
            ]),
        ).toThrow(/dashboardId duplikat/);
    });

    it("impor legacy tidak menggandakan dashboardId yang sudah ada", () => {
        const dashboards = new DashboardRegistry();
        const issued = dashboards.issueAccessKey("root");

        dashboards.importLegacy("root", {
            dashboardId: issued.dashboardId,
            title: "Duplikat",
            dashboardItems: [],
        });
        dashboards.importLegacy("root", {
            dashboardId: 2000,
            title: "Tambahan",
            dashboardItems: [],
        });

        expect(dashboards.listByAccount("root")).toHaveLength(2);
        expect(dashboards.get("root", issued.dashboardId)?.title).toBe(
            `Dashboard ${issued.dashboardId}`,
        );
        expect(dashboards.get("root", 2000)?.title).toBe("Tambahan");
    });
});
