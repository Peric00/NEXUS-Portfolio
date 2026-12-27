import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

const namespace = (env as unknown as {
    PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue>;
}).PS5_COMMANDS;

describe("device power telemetry", () => {
    it("starts unknown and accepts explicit ON and OFF reports", async () => {
        const stub = namespace.getByName(crypto.randomUUID());
        await runInDurableObject(stub, async (instance) => {
            expect(await instance.getPs5Status()).toMatchObject({ on: null, updatedAt: null });
            expect(await instance.getGoveeStatus()).toEqual({ on: null, updatedAt: null });
            for (const on of [true, false]) {
                await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "PS5_STATUS", on }));
                expect(await instance.getPs5Status()).toMatchObject({ on, updatedAt: expect.any(Number) });
                await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_STATUS", on }));
                expect(await instance.getGoveeStatus()).toMatchObject({ on, updatedAt: expect.any(Number) });
            }
        });
    });

    it("expires telemetry without changing pending PS5 startup", async () => {
        const stub = namespace.getByName(crypto.randomUUID());
        await runInDurableObject(stub, async (instance, state) => {
            const pending = { id: "existing-startup", type: "START_PS5", expiresAt: Date.now() + 60_000 };
            await state.storage.put("pending", pending);
            const updatedAt = Date.now() - 30_001;
            await state.storage.put("ps5Status", { on: true, updatedAt });
            await state.storage.put("goveeStatus", { on: false, updatedAt });
            expect(await instance.getPs5Status()).toMatchObject({ on: null, updatedAt });
            expect(await instance.getGoveeStatus()).toEqual({ on: null, updatedAt });
            expect(await state.storage.get("pending")).toEqual(pending);
        });
    });

    it("keeps startup ACK semantics without inferring power state", async () => {
        const stub = namespace.getByName(crypto.randomUUID());
        await runInDurableObject(stub, async (instance, state) => {
            const sent: string[] = [];
            const socket = { send: (message: string) => sent.push(message) } as unknown as WebSocket;
            await state.storage.put("pending", { id: "startup-1", type: "START_PS5" });
            await instance.webSocketMessage(socket, JSON.stringify({ event: "ACK", commandId: "wrong-id" }));
            expect(await state.storage.get("pending")).toBeDefined();
            await instance.webSocketMessage(socket, JSON.stringify({ event: "ACK", commandId: "startup-1" }));
            expect(await state.storage.get("pending")).toBeUndefined();
            expect(sent.map((message) => JSON.parse(message))).toEqual([
                { event: "ACK_RECEIVED", commandId: "startup-1" }
            ]);
            expect((await instance.getPs5Status()).on).toBeNull();
        });
    });

    it("does not infer Govee power from ACK or accept malformed telemetry", async () => {
        const stub = namespace.getByName(crypto.randomUUID());
        await runInDurableObject(stub, async (instance, state) => {
            await state.storage.put("govee:light-1", { id: "light-1", type: "GOVEE_ON" });
            await instance.webSocketMessage({} as WebSocket, JSON.stringify({ event: "GOVEE_ACK", commandId: "light-1" }));
            expect(await state.storage.get("govee:light-1")).toBeUndefined();
            for (const message of ["null", "[]", "invalid", '{"event":"PS5_STATUS","on":"true"}', '{"event":"GOVEE_STATUS","on":1}']) {
                await instance.webSocketMessage({} as WebSocket, message);
            }
            expect((await instance.getPs5Status()).on).toBeNull();
            expect((await instance.getGoveeStatus()).on).toBeNull();
        });
    });

    it("requires authentication for PS5 telemetry", async () => {
        const response = await worker.fetch(new Request("https://nexus.example/api/ps5/status"), {
            PS5_COMMANDS: namespace, ESP32_TOKEN: "test", SESSION_SECRET: "test",
            PASSWORD_SALT: "00", PASSWORD_HASH: "00"
        });
        expect(response.status).toBe(401);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
    });

    it("returns measured PS5 state to a valid browser session", async () => {
        const payload = `${Math.floor(Date.now() / 1000) + 60}.${crypto.randomUUID()}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey("raw", encoder.encode("test-session-secret"),
            { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
        const encoded = btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const stub = namespace.getByName("my-ps5");
        const updatedAt = Date.now();
        await runInDurableObject(stub, async (_instance, state) => {
            await state.storage.put("ps5Status", { on: false, updatedAt });
        });
        const response = await worker.fetch(new Request("https://nexus.example/api/ps5/status", {
            headers: { Cookie: `nexus_session=${payload}.${encoded}` }
        }), {
            PS5_COMMANDS: namespace, ESP32_TOKEN: "test", SESSION_SECRET: "test-session-secret",
            PASSWORD_SALT: "00", PASSWORD_HASH: "00"
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ on: false, updatedAt });
    });
});
