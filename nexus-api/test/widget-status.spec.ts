import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

// Synthetic credentials only. Never use local or deployed secrets in these tests.
const token = "widget-test-" + "a".repeat(43);
const origin = "https://nexus.example";
const namespace = (env as unknown as {
    PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue>;
}).PS5_COMMANDS;
const settings = {
    PS5_COMMANDS: namespace,
    ESP32_TOKEN: "device-test-" + "b".repeat(43),
    SESSION_SECRET: "session-test-" + "c".repeat(43),
    PASSWORD_SALT: "00",
    PASSWORD_HASH: "00",
    WIDGET_STATUS_TOKEN: token
};
const request = (authorization: string | null = `Bearer ${token}`, path = "/api/widget/status", method = "GET") =>
    new Request(origin + path, {
        method,
        headers: { Origin: origin, ...(authorization === null ? {} : { Authorization: authorization }) }
    });

type Power = { on: boolean | null; updatedAt: number | null };
function readOnlyFixture(ps5: Power, govee: Power) {
    const getPs5Status = vi.fn(async () => ps5);
    const getGoveeStatus = vi.fn(async () => govee);
    // Any attempt to enqueue, refresh, upgrade a socket, or call another method fails the test.
    const queue = new Proxy({ getPs5Status, getGoveeStatus }, {
        get(target, property) {
            if (property === "getPs5Status" || property === "getGoveeStatus") return target[property];
            throw new Error("Widget attempted a non-read operation");
        }
    });
    const getByName = vi.fn(() => queue);
    return {
        configuration: { ...settings, PS5_COMMANDS: { getByName } as unknown as typeof namespace },
        getByName, getPs5Status, getGoveeStatus
    };
}

afterEach(() => vi.restoreAllMocks());

describe("read-only widget status", () => {
    it.each([
        null, "", "Bearer", "Basic invalid", "Bearer short",
        `Bearer ${"z".repeat(token.length)}`, `Bearer ${token} extra`,
        `Bearer ${"a".repeat(257)}`, `Bearer ${settings.ESP32_TOKEN}`, `Bearer ${settings.SESSION_SECRET}`
    ])("rejects missing, malformed or incorrect authorization (case %#)", async authorization => {
        const fixture = readOnlyFixture({ on: true, updatedAt: Date.now() }, { on: true, updatedAt: Date.now() });
        const response = await worker.fetch(request(authorization), fixture.configuration);
        expect(response.status).toBe(401);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({ error: "Unauthorized" });
        expect(fixture.getByName).not.toHaveBeenCalled();
    });

    it.each([undefined, "", "short", " ".repeat(43), "a".repeat(257), "a".repeat(32) + "!"])(
        "fails closed for absent or malformed configuration (case %#)", async configured => {
            const fixture = readOnlyFixture({ on: true, updatedAt: Date.now() }, { on: true, updatedAt: Date.now() });
            const response = await worker.fetch(request(), { ...fixture.configuration, WIDGET_STATUS_TOKEN: configured });
            expect(response.status).toBe(401);
            expect(fixture.getByName).not.toHaveBeenCalled();
        }
    );

    for (const ps5On of [true, false, null]) {
        for (const goveeOn of [true, false, null]) {
            it(`returns measured status for PS5=${ps5On}, Govee=${goveeOn}`, async () => {
                const now = Date.now();
                const ps5 = { on: ps5On, updatedAt: now - 1000 };
                const govee = { on: goveeOn, updatedAt: now - 2000 };
                const fixture = readOnlyFixture(ps5, govee);
                const response = await worker.fetch(request(), fixture.configuration);
                const active = ps5On === null || goveeOn === null ? null : ps5On && goveeOn;
                expect(response.status).toBe(200);
                expect(response.headers.get("Cache-Control")).toBe("no-store");
                expect(response.headers.has("Set-Cookie")).toBe(false);
                expect(await response.json()).toEqual({
                    ps5, govee, gamingActive: active,
                    buttonText: active === null ? "Status okänd" : active ? "Stäng av Gaming Mode" : "Aktivera Gaming Mode",
                    serverNow: expect.any(Number),
                    validUntil: active === null ? null : now + 14_000
                });
                expect(fixture.getByName).toHaveBeenCalledExactlyOnceWith("my-ps5");
                expect(fixture.getPs5Status).toHaveBeenCalledTimes(1);
                expect(fixture.getGoveeStatus).toHaveBeenCalledTimes(1);
            });
        }
    }

    it.each([
        [15_000, 30_000, true], [15_001, 1000, false], [1000, 30_001, false],
        [-1, 1000, false], [1000, -1, false], [1000, 29_000, true]
    ])("applies existing freshness boundaries (case %#)", async (ps5Age, goveeAge, known) => {
        const now = 1_800_000_000_000;
        vi.spyOn(Date, "now").mockReturnValue(now);
        const ps5Time = now - Number(ps5Age), goveeTime = now - Number(goveeAge);
        const fixture = readOnlyFixture({ on: true, updatedAt: ps5Time }, { on: true, updatedAt: goveeTime });
        const response = await worker.fetch(request(), fixture.configuration);
        expect(await response.json()).toEqual({
            ps5: { on: Number(ps5Age) < 0 || Number(ps5Age) > 15_000 ? null : true, updatedAt: ps5Time },
            govee: { on: Number(goveeAge) < 0 || Number(goveeAge) > 30_000 ? null : true, updatedAt: goveeTime },
            gamingActive: known ? true : null,
            buttonText: known ? "Stäng av Gaming Mode" : "Status okänd",
            serverNow: now,
            validUntil: known ? Math.min(ps5Time + 15_000, goveeTime + 30_000) : null
        });
    });

    it("treats a missing report timestamp as unknown", async () => {
        const fixture = readOnlyFixture({ on: true, updatedAt: null }, { on: false, updatedAt: Date.now() });
        const response = await worker.fetch(request(`bearer ${token}`), fixture.configuration);
        expect(await response.json()).toMatchObject({
            ps5: { on: null, updatedAt: null }, gamingActive: null, buttonText: "Status okänd", validUntil: null
        });
    });

    it("rechecks freshness after both asynchronous status reads finish", async () => {
        const now = 1_800_000_000_000;
        let current = now;
        vi.spyOn(Date, "now").mockImplementation(() => current);
        const fixture = readOnlyFixture({ on: true, updatedAt: now - 14_999 }, { on: true, updatedAt: now });
        fixture.getGoveeStatus.mockImplementation(async () => {
            current += 2;
            return { on: true, updatedAt: now };
        });
        const response = await worker.fetch(request(), fixture.configuration);
        expect(await response.json()).toMatchObject({ ps5: { on: null }, gamingActive: null, validUntil: null });
    });

    it("reads actual Durable Object telemetry without changing stored state or alarms", async () => {
        const stub = namespace.getByName("my-ps5");
        const updatedAt = Date.now();
        await runInDurableObject(stub, async (_instance, state) => {
            await state.storage.put("ps5Status", { on: true, updatedAt });
            await state.storage.put("goveeStatus", { on: false, updatedAt });
            await state.storage.put("pending", { id: "existing-ps5", type: "START_PS5", expiresAt: updatedAt + 60_000 });
            await state.storage.put("govee:existing", { id: "existing", type: "GOVEE_OFF", expiresAt: updatedAt + 60_000 });
            await state.storage.setAlarm(updatedAt + 60_000);
        });
        const before = await runInDurableObject(stub, async (_instance, state) => ({
            entries: [...await state.storage.list()], alarm: await state.storage.getAlarm()
        }));
        const response = await worker.fetch(request(), settings);
        expect(await response.json()).toMatchObject({
            ps5: { on: true, updatedAt }, govee: { on: false, updatedAt }, gamingActive: false
        });
        const after = await runInDurableObject(stub, async (_instance, state) => ({
            entries: [...await state.storage.list()], alarm: await state.storage.getAlarm()
        }));
        expect(after).toEqual(before);
        // Real getters turn expired reports into UNKNOWN, preserving original report times.
        await runInDurableObject(stub, async (_instance, state) => {
            await state.storage.put("ps5Status", { on: true, updatedAt: updatedAt - 15_001 });
            await state.storage.put("goveeStatus", { on: true, updatedAt: updatedAt - 30_001 });
        });
        const expired = await worker.fetch(request(), settings);
        expect(await expired.json()).toMatchObject({
            ps5: { on: null, updatedAt: updatedAt - 15_001 },
            govee: { on: null, updatedAt: updatedAt - 30_001 },
            gamingActive: null, buttonText: "Status okänd", validUntil: null
        });
    });

    it("returns unknown when actual Durable Object reports are absent", async () => {
        await runInDurableObject(namespace.getByName("my-ps5"), async (_instance, state) => {
            await state.storage.delete(["ps5Status", "goveeStatus"]);
        });
        const response = await worker.fetch(request(), settings);
        expect(await response.json()).toMatchObject({
            ps5: { on: null, updatedAt: null }, govee: { on: null, updatedAt: null },
            gamingActive: null, buttonText: "Status okänd", validUntil: null
        });
    });

    it("does not authorize browser endpoints, device connections or non-GET widget requests", async () => {
        for (const path of ["/api/ps5/start", "/api/ps5/rest", "/api/govee/on", "/api/govee/off", "/api/govee/refresh"]) {
            expect((await worker.fetch(request(undefined, path, "POST"), settings)).status).toBe(401);
        }
        for (const path of ["/api/ps5/status", "/api/govee/status"]) {
            expect((await worker.fetch(request(undefined, path), settings)).status).toBe(401);
        }
        expect(await (await worker.fetch(request(undefined, "/api/auth/me"), settings)).json()).toEqual({ authenticated: false });
        const login = await worker.fetch(new Request(origin + "/api/auth/login", {
            method: "POST", headers: { Origin: origin, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({})
        }), settings);
        expect(login.status).toBe(401);
        const connection = await worker.fetch(new Request(origin + "/api/esp32/connect", {
            headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` }
        }), settings);
        expect(connection.status).toBe(401);
        expect((await worker.fetch(request(undefined, "/api/widget/status", "POST"), settings)).status).toBe(404);
        expect((await worker.fetch(new Request(origin + "/api/ps5/start", {
            method: "POST", headers: { Authorization: `Bearer ${token}` }
        }), settings)).status).toBe(403);
    });

    it("does not accept a valid browser session instead of widget authorization", async () => {
        const payload = `${Math.floor(Date.now() / 1000) + 60}.${crypto.randomUUID()}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey("raw", encoder.encode(settings.SESSION_SECRET),
            { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
        const encoded = btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const headers = { Cookie: `nexus_session=${payload}.${encoded}` };
        expect(await (await worker.fetch(new Request(origin + "/api/auth/me", { headers }), settings)).json())
            .toEqual({ authenticated: true });
        const response = await worker.fetch(new Request(origin + "/api/widget/status", { headers }), settings);
        expect(response.status).toBe(401);
    });
});
