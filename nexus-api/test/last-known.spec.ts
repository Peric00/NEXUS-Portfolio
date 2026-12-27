import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";

const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;
const none = {} as WebSocket;
const inQueue = (test: (instance: Ps5CommandQueue, state: DurableObjectState) => Promise<void>) =>
    runInDurableObject(namespace.getByName(crypto.randomUUID()), test);
const ps5 = (on: boolean | null) => JSON.stringify({ event: "PS5_STATUS", on });
const govee = (on: boolean | null, color?: unknown) => JSON.stringify({ event: "GOVEE_STATUS", on, color });

describe("last known state (display only)", () => {
    it("is empty before the first report", async () => {
        await inQueue(async instance => {
            expect(await instance.getLastKnown()).toEqual({ ps5: null, govee: null, goveeColor: null });
        });
    });

    it("survives readings without a power state, which stay unknown as status", async () => {
        await inQueue(async instance => {
            await instance.webSocketMessage(none, ps5(true));
            await instance.webSocketMessage(none, govee(false));
            const before = await instance.getLastKnown();
            for (let i = 0; i < 3; i++) {
                await instance.webSocketMessage(none, ps5(null));
                await instance.webSocketMessage(none, govee(null));
            }
            expect(await instance.getLastKnown()).toEqual(before);
            expect(before).toMatchObject({ ps5: { on: true, at: expect.any(Number) }, govee: { on: false, at: expect.any(Number) } });
            expect((await instance.getPs5Status()).on).toBeNull();
            expect((await instance.getGoveeStatus()).on).toBeNull();
        });
    });

    it("keeps the time of an old report, while the status itself has expired", async () => {
        await inQueue(async (instance, state) => {
            const at = Date.now() - 120_000;
            await state.storage.put("ps5Status", { on: true, state: "RUNNING", updatedAt: at });
            await state.storage.put("goveeStatus", { on: true, updatedAt: at });
            expect(await instance.getLastKnown()).toMatchObject({ ps5: { on: true, at }, govee: { on: true, at } });
            expect((await instance.getPs5Status()).on).toBeNull();
            expect(await instance.getGoveeStatus()).toEqual({ on: null, updatedAt: at });
        });
    });

    it("stores a valid lamp colour, ignores a broken one and keeps it out of the status", async () => {
        await inQueue(async instance => {
            await instance.webSocketMessage(none, govee(true, { r: 0, g: 0, b: 190 }));
            for (const bad of [{ r: 300, g: 0, b: 0 }, { r: 1.5, g: 0, b: 0 }, "blue", null, { r: 1 }])
                await instance.webSocketMessage(none, govee(true, bad));
            expect((await instance.getLastKnown()).goveeColor).toEqual({ r: 0, g: 0, b: 190 });
            expect(Object.keys(await instance.getGoveeStatus()).sort()).toEqual(["on", "updatedAt"]);
        });
    });
});
