import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;
const report = (on: boolean | null) => JSON.stringify({ event: "PS5_STATUS", on,
    state: on === true ? "RUNNING" : on === false ? "REST_MODE" : "UNKNOWN" });

describe("confirmed Rest Mode and persisted cooldown", () => {
    it("immediately clears UNKNOWN and rejects inconsistent reports", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async instance => {
            await instance.webSocketMessage({} as WebSocket, report(true));
            await instance.webSocketMessage({} as WebSocket, report(null));
            expect((await instance.getPs5Status()).on).toBeNull();
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_STATUS", on: false, state: "RUNNING" }));
            expect((await instance.getPs5Status()).on).toBeNull();
            expect((await instance.getPs5Status()).cooldownRemainingMs).toBe(0);
        });
    });
    it("enforces cooldown across clients without extending it on repeated REST or UNKNOWN", async () => {
        const stub = namespace.getByName(crypto.randomUUID());
        await runInDurableObject(stub, async (instance, state) => {
            await instance.webSocketMessage({} as WebSocket, report(true));
            await instance.webSocketMessage({} as WebSocket, report(false));
            const first = await instance.getPs5Status();
            expect(first.cooldownRemainingMs).toBeGreaterThan(19_000);
            await expect(instance.enqueue()).rejects.toThrow("PS5_COOLDOWN");
            await instance.webSocketMessage({} as WebSocket, report(null));
            await instance.webSocketMessage({} as WebSocket, report(false));
            expect((await instance.getPs5Status()).cooldownUntil).toBe(first.cooldownUntil);
            expect((await instance.enqueueGovee("GOVEE_OFF")).type).toBe("GOVEE_OFF");
            await state.storage.put("ps5CooldownUntil", Date.now() - 1);
            expect((await instance.enqueue()).type).toBe("START_PS5");
        });
        expect((await stub.getPs5Status()).cooldownRemainingMs).toBe(0);
    });
    it("requires fresh capability and RUNNING before standby; send result never confirms power", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            await instance.webSocketMessage({} as WebSocket, report(true));
            await expect(instance.enqueueRest()).rejects.toThrow("PS5_STANDBY_UNAVAILABLE");
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
            const command = await instance.enqueueRest();
            expect(command.type).toBe("REST_PS5");
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_REST_RESULT", commandId: command.id, sent: true }));
            expect(await state.storage.get("pending")).toBeUndefined();
            expect((await instance.getPs5Status()).on).toBe(true);
            expect((await instance.getPs5Status()).cooldownRemainingMs).toBe(0);
            await state.storage.put("ps5Capability", { available: true, updatedAt: Date.now() - 15_001 });
            await expect(instance.enqueueRest()).rejects.toThrow("PS5_STANDBY_UNAVAILABLE");
        });
    });
    it("ignores foreign or malformed results and clears REST on confirmed standby without a result", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            const socket = {} as WebSocket;
            await instance.webSocketMessage(socket, report(true));
            await instance.webSocketMessage(socket, JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
            const command = await instance.enqueueRest();
            await instance.webSocketMessage(socket, JSON.stringify({ event: "PS5_REST_RESULT", commandId: "old", sent: true }));
            await instance.webSocketMessage(socket, JSON.stringify({ event: "PS5_REST_RESULT", commandId: command.id }));
            expect(await state.storage.get("pending")).toEqual(command);
            await instance.webSocketMessage(socket, report(false));
            expect(await state.storage.get("pending")).toBeUndefined();
            expect((await instance.getPs5Status()).cooldownRemainingMs).toBeGreaterThan(0);
        });
    });

    it("rejects future capability and discards REST on reconnect after losing RUNNING", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            const socket = {} as WebSocket;
            await instance.webSocketMessage(socket, report(true));
            await state.storage.put("ps5Capability", { available: true, updatedAt: Date.now() + 60_000 });
            await expect(instance.enqueueRest()).rejects.toThrow("PS5_STANDBY_UNAVAILABLE");
            await instance.webSocketMessage(socket, JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
            await instance.enqueueRest();
            await instance.webSocketMessage(socket, report(null));
            const response = await instance.fetch(new Request("https://nexus.example/", { headers: { Upgrade: "websocket" } }));
            expect(response.status).toBe(101);
            expect(await state.storage.get("pending")).toBeUndefined();
            response.webSocket?.accept();
            response.webSocket?.close();
        });
    });

    it("cancels queued startup on confirmed REST and expires PS5 reports after fifteen seconds", async () => {
        await runInDurableObject(namespace.getByName(crypto.randomUUID()), async (instance, state) => {
            await instance.enqueue();
            await instance.webSocketMessage({} as WebSocket, report(false));
            expect(await state.storage.get("pending")).toBeUndefined();
            await state.storage.put("ps5Status", { on: true, state: "RUNNING", updatedAt: Date.now() - 15_001 });
            expect((await instance.getPs5Status()).on).toBeNull();
        });
    });

    it("rejects direct HTTP startup during cooldown and protects the Rest endpoint", async () => {
        const settings = { PS5_COMMANDS: namespace, ESP32_TOKEN: "test", SESSION_SECRET: "test",
            PASSWORD_SALT: "00", PASSWORD_HASH: "00" };
        const origin = "https://nexus.example";
        const unauthorized = await worker.fetch(new Request(origin + "/api/ps5/rest", {
            method: "POST", headers: { Origin: origin }
        }), settings);
        expect(unauthorized.status).toBe(401);
        const payload = `${Math.floor(Date.now() / 1000) + 60}.${crypto.randomUUID()}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey("raw", encoder.encode("test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
        const encoded = btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        await runInDurableObject(namespace.getByName("my-ps5"), async (instance, state) => {
            state.acceptWebSocket(new WebSocketPair()[1]); // the ESP32 is connected
            await instance.webSocketMessage({} as WebSocket, report(false));
        });
        const denied = await worker.fetch(new Request(origin + "/api/ps5/start", {
            method: "POST", headers: { Origin: origin, Cookie: `nexus_session=${payload}.${encoded}` }
        }), settings);
        expect(denied.status).toBe(409);
        expect(await denied.json()).toMatchObject({ error: "PS5_COOLDOWN", cooldownRemainingMs: expect.any(Number) });
    });
});
