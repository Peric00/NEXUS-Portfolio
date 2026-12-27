import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";

// Simulated ESP32 that follows the firmware's rules for repeated command IDs. No real device is involved.
const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;
const none = {} as WebSocket;
const report = (on: boolean | null) => JSON.stringify({ event: "PS5_STATUS", on,
    state: on === true ? "RUNNING" : on === false ? "REST_MODE" : "UNKNOWN" });
type Command = { id: string; type: string; expiresAt: number };
type Instance = Ps5CommandQueue;

const inQueue = (test: (instance: Instance, state: DurableObjectState) => Promise<void>) =>
    runInDurableObject(namespace.getByName(crypto.randomUUID()), test);
async function reportPs5(instance: Instance, on: boolean | null) {
    await instance.webSocketMessage(none, report(on));
    await instance.webSocketMessage(none, JSON.stringify({ event: "PS5_CAPABILITIES", standbyAvailable: true }));
}
/** Connects and returns the commands replayed to the new connection. */
async function reconnect(instance: Instance): Promise<string[]> {
    const client = (await instance.fetch(new Request("https://do/", { headers: { Upgrade: "websocket" } }))).webSocket!;
    const types: string[] = [];
    client.addEventListener("message", event => { types.push(JSON.parse(String(event.data)).command.type); });
    client.accept();
    await new Promise(resolve => setTimeout(resolve, 20));
    client.close(1000);
    return types;
}
/** Makes stored commands and widget locks look this much older. */
async function age(state: DurableObjectState, ms: number) {
    for (const [key, value] of await state.storage.list<Command>())
        if (key === "pending" || key.startsWith("govee:")) await state.storage.put(key, { ...value, expiresAt: value.expiresAt - ms });
    const records = await state.storage.get<Array<{ submittedAt: number; lockUntil: number }>>("widgetGamingOperations");
    if (records) await state.storage.put("widgetGamingOperations",
        records.map(r => ({ ...r, submittedAt: r.submittedAt - ms, lockUntil: r.lockUntil - ms })));
}

describe("retry after a lost command", () => {
    it.each(["START_PS5", "REST_PS5", "GOVEE_ON", "GOVEE_OFF"] as const)(
        "%s is sent again at once with the same ID and a new lifetime", async type => {
            await inQueue(async (instance, state) => {
                await reportPs5(instance, type === "REST_PS5" ? true : null);
                const submit = () => type === "START_PS5" ? instance.enqueue() : type === "REST_PS5" ? instance.enqueueRest() : instance.enqueueGovee(type);
                const first = await submit();
                await age(state, 50_000);
                const retry = await submit();
                expect(retry).toMatchObject({ id: first.id, type });
                expect(retry.expiresAt - Date.now()).toBeGreaterThan(55_000);
                const key = type.startsWith("GOVEE") ? `govee:${first.id}` : "pending";
                expect(await state.storage.get(key)).toEqual(retry);
                expect((await state.storage.list({ prefix: "govee:" })).size).toBe(type.startsWith("GOVEE") ? 1 : 0);
            });
        });

    it("gets a new ID once the first one was answered or has expired", async () => {
        await inQueue(async (instance, state) => {
            await reportPs5(instance, true);
            const first = await instance.enqueueRest();
            await instance.webSocketMessage(none, JSON.stringify({ event: "PS5_REST_RESULT", commandId: first.id, sent: false }));
            const second = await instance.enqueueRest();
            expect(second.id).not.toBe(first.id);
            await age(state, 60_001);
            expect((await instance.enqueueRest()).id).not.toBe(second.id);
        });
    });

    it("a lost answer never runs the command twice", async () => {
        await inQueue(async instance => {
            await reportPs5(instance, true);
            const executed: string[] = [];
            let last = "";
            // As the firmware: a known ID is only answered again.
            const device = (command: Command) => { if (command.id !== last) { last = command.id; executed.push(command.type); } };
            device(await instance.enqueueRest()); // PS5_REST_RESULT is lost
            device(await instance.enqueueRest());
            expect(executed).toEqual(["REST_PS5"]);
        });
    });

    it("reaches the live connection even if an old one is already closed", async () => {
        await inQueue(async (instance, state) => {
            const pairs = [new WebSocketPair(), new WebSocketPair(), new WebSocketPair()];
            for (const pair of pairs) state.acceptWebSocket(pair[1]);
            for (const pair of pairs) pair[0].accept();
            pairs[0][1].close(1000); pairs[2][1].close(1000);
            const received: string[] = [];
            pairs[1][0].addEventListener("message", event => { received.push(JSON.parse(String(event.data)).command.id); });
            const command = await instance.enqueue();
            await expect.poll(() => received).toEqual([command.id]);
        });
    });
});

describe("an old command never undoes a later one", () => {
    it("off after a lost start: the start is gone and is not replayed", async () => {
        await inQueue(async (instance, state) => {
            await instance.enqueue(); // never answered
            // Written directly: the PS5 was on in the last report, before the start was submitted.
            await state.storage.put("ps5Status", { on: true, state: "RUNNING", updatedAt: Date.now() });
            await state.storage.put("ps5Capability", { available: true, updatedAt: Date.now() });
            const rest = await instance.enqueueRest();
            expect(await state.storage.get("pending")).toEqual(rest);
            expect(await reconnect(instance)).toEqual(["REST_PS5"]);
            await instance.webSocketMessage(none, report(false));
            expect(await reconnect(instance)).toEqual([]);
            await expect(instance.enqueue()).rejects.toThrow("PS5_COOLDOWN");
        });
    });

    it("a start still waiting when the PS5 reports on is dropped, so it cannot turn on the lights later", async () => {
        await inQueue(async (instance, state) => {
            await reportPs5(instance, false);
            await state.storage.put("ps5CooldownUntil", 0);
            await instance.enqueue();
            await reportPs5(instance, null);
            await reportPs5(instance, false); // still off: keep trying
            expect(await reconnect(instance)).toEqual(["START_PS5"]);
            await reportPs5(instance, true);
            expect(await reconnect(instance)).toEqual([]);
        });
    });

    it("start after a lost off: the off is gone and cannot turn off the PS5 that was just started", async () => {
        await inQueue(async (instance, state) => {
            await reportPs5(instance, true);
            await instance.enqueueRest(); // never answered
            await reportPs5(instance, false); // turned off by hand
            await reportPs5(instance, true); // and started again
            expect(await reconnect(instance)).toEqual([]);
            await instance.enqueueRest();
            await state.storage.put("ps5CooldownUntil", 0);
            await instance.enqueue();
            expect(await reconnect(instance)).toEqual(["START_PS5"]);
        });
    });

    it.each([["GOVEE_ON", "GOVEE_OFF"], ["GOVEE_OFF", "GOVEE_ON"]] as const)(
        "%s with a lost answer is not replayed after %s", async (first, second) => {
            await inQueue(async instance => {
                await instance.enqueueGovee(first);
                await instance.enqueueGovee("GOVEE_STATUS");
                await instance.enqueueGovee(second);
                expect((await reconnect(instance)).sort()).toEqual([second, "GOVEE_STATUS"].sort());
            });
        });
});

describe("widget retry", () => {
    const seed = async (instance: Instance, state: DurableObjectState, ps5: boolean, govee: boolean) => {
        await reportPs5(instance, ps5);
        await state.storage.put("ps5CooldownUntil", 0);
        await instance.webSocketMessage(none, JSON.stringify({ event: "GOVEE_STATUS", on: govee }));
        if (!state.getWebSockets().length) state.acceptWebSocket(new WebSocketPair()[1]);
    };
    it("the same action works again after 25 s instead of a minute, with the same command ID", async () => {
        await inQueue(async (instance, state) => {
            await seed(instance, state, true, true);
            const first = await instance.widgetDeviceControl("ps5_off", crypto.randomUUID());
            await age(state, 24_000);
            expect(await instance.widgetDeviceControl("ps5_off", crypto.randomUUID())).toMatchObject({ error: "WIDGET_BUSY" });
            await age(state, 1_500);
            const retry = await instance.widgetDeviceControl("ps5_off", crypto.randomUUID());
            expect(retry).toMatchObject({ status: "queued", commands: { ps5: { commandId: first.commands.ps5.commandId } } });
        });
    });
    it("PS5 off can be retried after a half-done Gaming Mode off, but the opposite direction stays blocked", async () => {
        await inQueue(async (instance, state) => {
            await seed(instance, state, true, true);
            const first = await instance.widgetGamingMode("deactivate", crypto.randomUUID());
            await age(state, 26_000);
            await seed(instance, state, true, false); // the lights went off, the PS5 command was lost
            expect(await instance.widgetGamingMode("activate", crypto.randomUUID())).toMatchObject({ error: "WIDGET_BUSY" });
            expect(await instance.widgetDeviceControl("ps5_off", crypto.randomUUID())).toMatchObject({ status: "queued",
                commands: { ps5: { commandId: first.commands.ps5.commandId } } });
        });
    });
});
