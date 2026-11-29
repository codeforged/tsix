import { describe, it, expect } from "vitest";
import { formatCredentials, parseBrokerUrl, type ClientCredentials } from "./lantana-credentials";

describe("lantana-credentials — kredensial client dashboard", () => {
    it("parseBrokerUrl: host, port default per skema, login tersamar, loopback", () => {
        expect(parseBrokerUrl("mqtt://broker.example.com")).toMatchObject({ host: "broker.example.com", port: 1883, needsLogin: false, local: false });
        expect(parseBrokerUrl("mqtts://b.example.com")).toMatchObject({ port: 8883 });
        expect(parseBrokerUrl("mqtt://***@10.0.0.5:1884")).toMatchObject({ host: "10.0.0.5", port: 1884, needsLogin: true });
        expect(parseBrokerUrl("mqtt://localhost")).toMatchObject({ local: true });
        expect(parseBrokerUrl("mqtt://127.0.0.1:1883")).toMatchObject({ local: true });
        expect(parseBrokerUrl("")).toBeNull();
        expect(parseBrokerUrl("bukan url")).toBeNull();
    });

    const base: ClientCredentials = {
        accountId: "juragan",
        dashboardId: 1001,
        title: "Sensor Workshop",
        dashboardCode: "ldash2:wintsix:1001:abcd:12345678",
        broker: parseBrokerUrl("mqtt://broker.example.com:1883"),
        network: { iface: "smqtnl0", networkId: "n1", joinCode: "tsixnet2-xyz" },
        hasPin: true,
    };

    it("teks memuat broker, kode jaringan, kode dashboard; PIN tidak pernah ada", () => {
        const t = formatCredentials(base);
        expect(t).toContain("broker.example.com");
        expect(t).toContain("1883");
        expect(t).toContain("tsixnet2-xyz");
        expect(t).toContain("ldash2:wintsix:1001:abcd:12345678");
        expect(t).toMatch(/PIN\s+: diberikan terpisah/);
        expect(t).toMatch(/setara password/);
    });

    it("tanpa jaringan MQTNL2 / broker lokal / broker berlogin → catatan yang sesuai", () => {
        const t = formatCredentials({ ...base, network: null, broker: parseBrokerUrl("mqtt://***@localhost"), hasPin: false });
        expect(t).toMatch(/MQTNL 1\.x/);
        expect(t).toMatch(/username\/password broker/);
        expect(t).toMatch(/hanya terjangkau dari node ini/);
        expect(t).toMatch(/belum diterbitkan/);
        const e = formatCredentials({ ...base, network: null, networkProblem: "/etc/mqtnl2/smqtnl0.code must be owned by root" });
        expect(e).toContain("must be owned by root");
    });
});
