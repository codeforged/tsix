import { describe, it, expect } from "vitest";
import { createDefaultSysConfig } from "../../src/common/SysConfigIni";
import {
    applyInstallDefaults,
    formatInstallDefaults,
    parseInstallDefaults,
    validateInstallDefaults,
} from "./install-defaults";

describe("installDefaults recipe twrapper → default prompt installer", () => {
    it("valid: broker mqtt/mqtts/ws/wss + port opsional", () => {
        expect(validateInstallDefaults({ broker: "mqtt://192.168.1.204" })).toEqual({ broker: "mqtt://192.168.1.204" });
        expect(validateInstallDefaults({ broker: "mqtts://broker.example:8883", port: 8883 })).toEqual({
            broker: "mqtts://broker.example:8883",
            port: 8883,
        });
        expect(validateInstallDefaults(undefined)).toEqual({});
    });

    it("ditolak: kredensial di URL, skema lain, port tidak valid, key tak dikenal", () => {
        expect(() => validateInstallDefaults({ broker: "mqtt://user:pass@host" })).toThrow(/credential/i);
        expect(() => validateInstallDefaults({ broker: "http://host" })).toThrow();
        expect(() => validateInstallDefaults({ broker: "mqtt://h", port: 70000 })).toThrow();
        expect(() => validateInstallDefaults({ password: "x" })).toThrow(/password/);
    });

    it("format → parse round-trip", () => {
        const d = { broker: "mqtt://192.168.1.204", port: 1883 };
        expect(parseInstallDefaults(formatInstallDefaults(d))).toEqual(d);
        expect(parseInstallDefaults("")).toEqual({});
    });

    it("apply: hanya menggantikan nilai default pabrik (localhost), tidak menimpa konfigurasi yang ada", () => {
        const fresh = createDefaultSysConfig();
        applyInstallDefaults(fresh, { broker: "mqtt://192.168.1.204", port: 1884 });
        expect(fresh.network.interfaces.every((i) => i.broker === "mqtt://192.168.1.204")).toBe(true);
        expect(fresh.network.interfaces.every((i) => i.defaultPort === 1884)).toBe(true);

        const existing = createDefaultSysConfig();
        existing.network.interfaces[0].broker = "mqtt://broker-saya";
        applyInstallDefaults(existing, { broker: "mqtt://192.168.1.204" });
        expect(existing.network.interfaces[0].broker).toBe("mqtt://broker-saya");
    });
});
