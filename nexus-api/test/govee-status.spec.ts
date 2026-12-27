import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;

describe("Govee measured power", () => {
    it("accepts ON/OFF, clears UNKNOWN immediately and rejects malformed power", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async instance => {
            for (const on of [true, false, null]) {
                await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_STATUS", on }));
                expect((await instance.getGoveeStatus()).on).toBe(on);
            }
            for (const on of [0, 1, "true", {}, []]) {
                await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_STATUS", on }));
                expect((await instance.getGoveeStatus()).on).toBeNull();
            }
        });
    });
    it("expires old and future-dated reports without confusing them with OFF", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            for (const updatedAt of [Date.now() - 30_001, Date.now() + 60_000]) {
                await state.storage.put("goveeStatus", { on: true, updatedAt });
                expect((await instance.getGoveeStatus()).on).toBeNull();
            }
        });
    });
    it("keeps GOVEE_ON/OFF and status-request acknowledgements separate from measured state", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_STATUS", on: true }));
            for (const type of ["GOVEE_ON", "GOVEE_OFF", "GOVEE_STATUS"] as const) {
                const command = await instance.enqueueGovee(type);
                expect(await state.storage.get(`govee:${command.id}`)).toMatchObject({ type });
                await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_ACK", commandId: command.id }));
                expect(await state.storage.get(`govee:${command.id}`)).toBeUndefined();
                expect((await instance.getGoveeStatus()).on).toBe(true);
            }
        });
    });
    it("authenticates refresh and only queues a read request", async () => {
        const origin = "https://nexus.example";
        const settings = { PS5_COMMANDS: namespace, ESP32_TOKEN: "test", SESSION_SECRET: "test",
            PASSWORD_SALT: "00", PASSWORD_HASH: "00" };
        const request = (headers = {}) => new Request(origin + "/api/govee/refresh", {
            method: "POST", headers: { Origin: origin, ...headers }
        });
        expect((await worker.fetch(request(), settings)).status).toBe(401);
        const payload = `${Math.floor(Date.now() / 1000) + 60}.${crypto.randomUUID()}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey("raw", encoder.encode("test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
        const signed = btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const cookie = `nexus_session=${payload}.${signed}`;
        expect((await worker.fetch(request({ Origin: "https://wrong.example", Cookie: cookie }), settings)).status).toBe(403);
        await runInDurableObject(namespace.getByName("my-ps5"), async (instance, state) => {
            state.acceptWebSocket(new WebSocketPair()[1]); // the ESP32 is connected
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
        });
        const response = await worker.fetch(request({ Cookie: cookie }), settings);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ success: true, command: { type: "GOVEE_STATUS" } });
        await runInDurableObject(namespace.getByName("my-ps5"), async instance => {
            expect((await instance.getGoveeStatus()).on).toBeNull();
        });
    });
});
