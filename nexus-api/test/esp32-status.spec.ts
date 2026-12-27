import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

// Local synthetic fixtures only: no real device, token or socket is involved.
const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;
const origin = "https://nexus.example";
const newStub = () => namespace.getByName(crypto.randomUUID());
type Stub = ReturnType<typeof newStub>;
const settings = (stub: Stub) => ({
    PS5_COMMANDS: { getByName: () => stub } as unknown as typeof namespace,
    ESP32_TOKEN: "test", SESSION_SECRET: "test", PASSWORD_SALT: "00", PASSWORD_HASH: "00"
});
async function sessionCookie() {
    const payload = `${Math.floor(Date.now() / 1000) + 60}.${crypto.randomUUID()}`;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode("test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
    return `nexus_session=${payload}.${btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
const connect = async (stub: Stub) => {
    const client = (await stub.fetch("https://do/connect", { headers: { Upgrade: "websocket" } })).webSocket!;
    const received: string[] = [];
    client.addEventListener("message", event => { received.push(String(event.data)); });
    client.accept();
    return { client, received };
};
const commands = ["/api/ps5/start", "/api/ps5/rest", "/api/govee/on", "/api/govee/off", "/api/govee/refresh"];
const post = async (stub: Stub, path: string) => worker.fetch(new Request(origin + path, {
    method: "POST", headers: { Origin: origin, Cookie: await sessionCookie() }
}), settings(stub));
// Fresh reports: PS5 running, Rest Mode available.
const seed = (stub: Stub, updatedAt: number) => runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put("ps5Status", { on: true, updatedAt });
    await state.storage.put("ps5Capability", { available: true, updatedAt });
});

describe("ESP32 connection status", () => {
    it("is offline and never seen before the first connection", async () => {
        expect(await newStub().getEsp32Status()).toEqual({ connected: false, lastSeenAt: null, serverNow: expect.any(Number) });
    });

    it("is connected at once on connect, and offline with the last seen time after close", async () => {
        const stub = newStub();
        const before = Date.now();
        const { client } = await connect(stub);
        const online = await stub.getEsp32Status();
        expect(online.connected).toBe(true);
        expect(online.lastSeenAt).toBeGreaterThanOrEqual(before);
        client.send(JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
        await expect.poll(async () => (await stub.getPs5Status()).standbyAvailable).toBe(true);
        client.close(1000);
        await expect.poll(async () => (await stub.getEsp32Status()).connected).toBe(false);
        expect((await stub.getEsp32Status()).lastSeenAt).toBeGreaterThanOrEqual(before);
    });

    it("treats a silent open socket as lost and recovers on the next report", async () => {
        await runInDurableObject(newStub(), async (instance, state) => {
            state.acceptWebSocket(new WebSocketPair()[1]);
            const updatedAt = Date.now() - 20_100;
            await state.storage.put("ps5Capability", { available: true, updatedAt });
            await state.storage.put("goveeStatus", { on: true, updatedAt: updatedAt - 5000 });
            expect(await instance.getEsp32Status()).toMatchObject({ connected: false, lastSeenAt: updatedAt });
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_STATUS", on: null }));
            expect((await instance.getEsp32Status()).connected).toBe(true);
        });
    });

    it.each(commands)("refuses %s with ESP32_OFFLINE and queues nothing", async path => {
        const stub = newStub();
        const updatedAt = Date.now(); // reports may still be fresh right after a disconnect
        await seed(stub, updatedAt);
        const response = await post(stub, path);
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({ error: "ESP32_OFFLINE",
            esp32: { connected: false, lastSeenAt: updatedAt, serverNow: expect.any(Number) } });
        await runInDurableObject(stub, async (_instance, state) => {
            expect(await state.storage.get("pending")).toBeUndefined();
            expect((await state.storage.list({ prefix: "govee:" })).size).toBe(0);
        });
    });

    it.each(commands)("accepts and delivers %s as before when connected", async path => {
        const stub = newStub();
        await seed(stub, Date.now());
        const { client, received } = await connect(stub);
        const response = await post(stub, path);
        expect(response.status).toBe(200);
        const body = await response.json<{ success: boolean; command: { id: string } }>();
        expect(body.success).toBe(true);
        await expect.poll(() => received.length).toBe(1);
        expect(JSON.parse(received[0]).command).toEqual(body.command);
        client.close(1000);
    });

    it("still checks origin and login before the connection", async () => {
        const stub = newStub();
        for (const path of commands) {
            expect((await worker.fetch(new Request(origin + path, {
                method: "POST", headers: { Origin: origin }
            }), settings(stub))).status).toBe(401);
            expect((await worker.fetch(new Request(origin + path, {
                method: "POST", headers: { Origin: "https://wrong.example", Cookie: await sessionCookie() }
            }), settings(stub))).status).toBe(403);
        }
    });

    it("adds connection and server time to the status endpoints", async () => {
        const stub = newStub();
        const get = async (path: string) => (await worker.fetch(new Request(origin + path, {
            headers: { Cookie: await sessionCookie() }
        }), settings(stub))).json<Record<string, unknown>>();
        expect(await get("/api/ps5/status")).toMatchObject({ on: null, serverNow: expect.any(Number),
            esp32: { connected: false, lastSeenAt: null } });
        expect(await get("/api/govee/status")).toEqual({ on: null, updatedAt: null, lastKnown: null, color: null, serverNow: expect.any(Number) });
    });
});
