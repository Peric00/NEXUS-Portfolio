import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ps5CommandQueue } from "../src/Ps5CommandQueue";
import worker from "../src/index";

// All credentials, storage and command recipients are local synthetic fixtures.
const namespace = (env as unknown as { PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue> }).PS5_COMMANDS;
const origin = "https://nexus.example";
const control = "control-test-" + "a".repeat(43);
const read = "read-test-" + "b".repeat(43);
const settings = {
    PS5_COMMANDS: namespace, ESP32_TOKEN: "device-test-" + "c".repeat(43),
    SESSION_SECRET: "session-test-" + "d".repeat(43), PASSWORD_SALT: "00", PASSWORD_HASH: "00",
    WIDGET_STATUS_TOKEN: read, WIDGET_CONTROL_TOKEN: control
};
const payload = () => ({ action: "activate", requestId: crypto.randomUUID() });
function request(body: unknown = payload(), authorization: string | null = `Bearer ${control}`, extra: Record<string, string> = {}, path = "gaming-mode") {
    return new Request(origin + "/api/widget/" + path, {
        method: "POST", headers: { "Content-Type": "application/json",
            ...(authorization === null ? {} : { Authorization: authorization }), ...extra },
        body: JSON.stringify(body)
    });
}
const noQueue = () => {
    const getByName = vi.fn(() => { throw new Error("Unauthorized request reached queue"); });
    return { getByName, configuration: { ...settings, PS5_COMMANDS: { getByName } as unknown as typeof namespace } };
};
const newStub = () => namespace.getByName(crypto.randomUUID());
async function seed(stub: ReturnType<typeof newStub>, ps5: boolean | null, govee: boolean | null,
    options: { ps5Age?: number; goveeAge?: number; capabilityAge?: number; standby?: boolean; cooldown?: number; connected?: boolean } = {}) {
    await runInDurableObject(stub, async (_instance, state) => {
        const now = Date.now();
        await state.storage.put("ps5Status", { on: ps5, updatedAt: now - (options.ps5Age ?? 0) });
        await state.storage.put("goveeStatus", { on: govee, updatedAt: now - (options.goveeAge ?? 0) });
        await state.storage.put("ps5Capability", { available: options.standby ?? true, updatedAt: now - (options.capabilityAge ?? 0) });
        await state.storage.put("ps5CooldownUntil", now + (options.cooldown ?? 0));
        if (options.connected !== false) state.acceptWebSocket(new WebSocketPair()[1]); // the ESP32
    });
}

afterEach(() => vi.restoreAllMocks());

describe("widget Gaming Mode authentication and HTTP boundary", () => {
    it.each([null, "", "Bearer short", "Basic invalid", `Bearer ${read}`, `Bearer ${settings.ESP32_TOKEN}`,
        `Bearer ${settings.SESSION_SECRET}`, `Bearer ${"z".repeat(50)}`, `Bearer ${control} extra`])(
        "rejects absent, wrong or non-control credentials (case %#)", async authorization => {
            const fixture = noQueue();
            const response = await worker.fetch(request(payload(), authorization), fixture.configuration);
            expect(response.status).toBe(401);
            expect(response.headers.get("Cache-Control")).toBe("no-store");
            expect(fixture.getByName).not.toHaveBeenCalled();
        }
    );
    it.each([undefined, "", "short", " ".repeat(43), "a".repeat(257), "a".repeat(32) + "!", read,
        settings.ESP32_TOKEN, settings.SESSION_SECRET])("fails closed for bad or reused configuration (case %#)", async configured => {
        const fixture = noQueue();
        const response = await worker.fetch(request(payload(), configured ? `Bearer ${configured}` : null), {
            ...fixture.configuration, WIDGET_CONTROL_TOKEN: configured
        });
        expect(response.status).toBe(401);
        expect(fixture.getByName).not.toHaveBeenCalled();
    });
    it.each([null, [], {}, { ...payload(), action: "toggle" }, { ...payload(), requestId: "invalid" },
        { ...payload(), extra: true }])("rejects invalid JSON shapes (case %#)", async body => {
        const fixture = noQueue();
        expect((await worker.fetch(request(body), fixture.configuration)).status).toBe(400);
        expect(fixture.getByName).not.toHaveBeenCalled();
    });
    it("bounds request data and handles malformed JSON without contacting the queue", async () => {
        const fixture = noQueue();
        const headers = { Authorization: `Bearer ${control}`, "Content-Type": "application/json" };
        const malformed = new Request(origin + "/api/widget/gaming-mode", { method: "POST", headers, body: "{" });
        expect((await worker.fetch(malformed, fixture.configuration)).status).toBe(400);
        expect((await worker.fetch(request({ ...payload(), padding: "x".repeat(1024) }), fixture.configuration)).status).toBe(413);
        expect((await worker.fetch(request(payload(), undefined, { "Content-Type": "text/plain" }), fixture.configuration)).status).toBe(415);
        expect((await worker.fetch(request(payload(), undefined, { Origin: "https://foreign.example" }), fixture.configuration)).status).toBe(403);
        expect(fixture.getByName).not.toHaveBeenCalled();
    });
    it("accepts native Shortcuts without Origin, normalizes UUID and returns only submission status", async () => {
        const stub = newStub();
        await seed(stub, false, false);
        const getByName = vi.fn(() => stub);
        const id = crypto.randomUUID();
        const response = await worker.fetch(request({ action: "activate", requestId: id.toUpperCase() }), {
            ...settings, PS5_COMMANDS: { getByName } as unknown as typeof namespace
        });
        expect(response.status).toBe(202);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.has("Set-Cookie")).toBe(false);
        const body = await response.json<Record<string, unknown>>();
        expect(body).toMatchObject({ requestId: id, action: "activate", status: "queued",
            commands: { ps5: { status: "queued" }, govee: { status: "not_needed" } } });
        expect(body).not.toHaveProperty("httpStatus");
        expect(body).not.toHaveProperty("gamingActive");
        expect(body).not.toHaveProperty("confirmed");
        expect(getByName).toHaveBeenCalledExactlyOnceWith("my-ps5");
        await runInDurableObject(stub, async (instance, state) => {
            expect((await instance.getPs5Status()).on).toBe(false);
            expect((await instance.getGoveeStatus()).on).toBe(false);
            expect(await state.storage.get("pending")).toMatchObject({ type: "START_PS5" });
            expect((await state.storage.list({ prefix: "govee:" })).size).toBe(0);
        });
    });
    it("redacts unexpected queue errors and never retries the operation", async () => {
        const widgetGamingMode = vi.fn(async () => { throw new Error("synthetic-private-error"); });
        const body = payload();
        const response = await worker.fetch(request(body), {
            ...settings, PS5_COMMANDS: { getByName: () => ({ widgetGamingMode }) } as unknown as typeof namespace
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "WIDGET_OPERATION_UNAVAILABLE", status: "uncertain", requestId: body.requestId });
        expect(widgetGamingMode).toHaveBeenCalledTimes(1);
    });
    it("does not grant the control credential access to read, browser or ESP32 endpoints", async () => {
        for (const path of ["/api/widget/status", "/api/ps5/status", "/api/govee/status"]) {
            expect((await worker.fetch(new Request(origin + path, { headers: { Authorization: `Bearer ${control}` } }), settings)).status).toBe(401);
        }
        for (const path of ["/api/ps5/start", "/api/ps5/rest", "/api/govee/on", "/api/govee/off", "/api/govee/refresh"]) {
            expect((await worker.fetch(new Request(origin + path, {
                method: "POST", headers: { Origin: origin, Authorization: `Bearer ${control}` }
            }), settings)).status).toBe(401);
        }
        expect((await worker.fetch(new Request(origin + "/api/esp32/connect", {
            headers: { Upgrade: "websocket", Authorization: `Bearer ${control}` }
        }), settings)).status).toBe(401);
        expect((await worker.fetch(new Request(origin + "/api/widget/gaming-mode", {
            headers: { Authorization: `Bearer ${control}` }
        }), settings)).status).toBe(404);
        expect((await worker.fetch(new Request(origin + "/api/ps5/start", {
            method: "POST", headers: { Authorization: `Bearer ${control}` }
        }), settings)).status).toBe(403);
    });
});

describe("widget-only Gaming Mode adapter", () => {
    for (const ps5 of [true, false, null]) for (const govee of [true, false, null]) {
        it(`matches Home command sequence for PS5=${ps5}, Govee=${govee}`, async () => {
            const stub = newStub();
            await seed(stub, ps5, govee);
            await runInDurableObject(stub, async instance => {
                const calls: string[] = [];
                vi.spyOn(instance, "enqueue").mockImplementation(async () => {
                    calls.push("START_PS5"); return { id: "start", type: "START_PS5", createdAt: "", expiresAt: Date.now() + 60_000 };
                });
                vi.spyOn(instance, "enqueueRest").mockImplementation(async () => {
                    calls.push("REST_PS5"); return { id: "rest", type: "REST_PS5", createdAt: "", expiresAt: Date.now() + 60_000 };
                });
                vi.spyOn(instance, "enqueueGovee").mockImplementation(async type => {
                    calls.push(type); return { id: "light", type, createdAt: "", expiresAt: Date.now() + 60_000 };
                });
                const result = await instance.widgetGamingMode(ps5 && govee ? "deactivate" : "activate", crypto.randomUUID());
                if (ps5 === null || govee === null) {
                    expect(result).toMatchObject({ httpStatus: 409, status: "rejected", error: "STATUS_UNKNOWN", lockUntil: 0 });
                    expect(calls).toEqual([]);
                } else {
                    expect(result).toMatchObject({ httpStatus: 202, status: "queued", submittedAt: expect.any(Number) });
                    expect(calls).toEqual(ps5 && govee ? ["REST_PS5", "GOVEE_OFF"] : !ps5 ? ["START_PS5"] : ["GOVEE_ON"]);
                }
            });
        });
    }

    it.each([
        [false, false, { ps5Age: 15_100 }, "activate", "STATUS_UNKNOWN"],
        [false, false, { goveeAge: 30_100 }, "activate", "STATUS_UNKNOWN"],
        [false, false, { ps5Age: -60_000 }, "activate", "STATUS_UNKNOWN"],
        [true, true, { standby: false }, "deactivate", "PS5_STANDBY_UNAVAILABLE"],
        [true, true, { capabilityAge: 15_100 }, "deactivate", "PS5_STANDBY_UNAVAILABLE"],
        [false, false, { cooldown: 20_000 }, "activate", "PS5_COOLDOWN"],
        [true, true, {}, "activate", "STATE_CHANGED"],
        [true, false, {}, "deactivate", "STATE_CHANGED"],
        // Reports are still fresh, but the ESP32 has just disconnected.
        [false, false, { connected: false }, "activate", "ESP32_OFFLINE"],
        [true, true, { connected: false }, "deactivate", "ESP32_OFFLINE"]
    ] as const)("rejects unsafe or changed state (case %#)", async (ps5, govee, options, action, error) => {
        const stub = newStub();
        await seed(stub, ps5, govee, options);
        const result = await stub.widgetGamingMode(action, crypto.randomUUID());
        expect(result).toMatchObject({ httpStatus: 409, status: "rejected", error, lockUntil: 0 });
        await runInDurableObject(stub, async (_instance, state) => {
            expect(await state.storage.get("pending")).toBeUndefined();
            expect((await state.storage.list({ prefix: "govee:" })).size).toBe(0);
        });
    });

    it("allows lighting-only activation during PS5 cooldown", async () => {
        const stub = newStub();
        await seed(stub, true, false, { cooldown: 20_000 });
        const result = await stub.widgetGamingMode("activate", crypto.randomUUID());
        expect(result.commands).toMatchObject({ ps5: { status: "not_needed" }, govee: { status: "queued" } });
    });

    it("queues actual Rest and OFF commands without changing telemetry or confirming power", async () => {
        const stub = newStub();
        await seed(stub, true, true);
        const id = crypto.randomUUID();
        const result = await stub.widgetGamingMode("deactivate", id);
        expect(result).toMatchObject({ status: "queued", commands: {
            ps5: { status: "queued", commandId: expect.any(String) },
            govee: { status: "queued", commandId: expect.any(String) }
        } });
        await runInDurableObject(stub, async (instance, state) => {
            expect(await state.storage.get("pending")).toMatchObject({ type: "REST_PS5", id: result.commands.ps5.commandId });
            expect([...(await state.storage.list({ prefix: "govee:" })).values()]).toEqual([
                expect.objectContaining({ type: "GOVEE_OFF", id: result.commands.govee.commandId })
            ]);
            expect((await instance.getPs5Status()).on).toBe(true);
            expect((await instance.getGoveeStatus()).on).toBe(true);
            expect((await instance.getPs5Status()).cooldownRemainingMs).toBe(0);
        });
        expect(await stub.widgetGamingMode("deactivate", id)).toEqual(result);
    });

    it("releases the widget overlap guard after expiry but retains request deduplication", async () => {
        const stub = newStub();
        await seed(stub, true, false);
        const id = crypto.randomUUID();
        const first = await stub.widgetGamingMode("activate", id);
        expect((await stub.widgetGamingMode("activate", crypto.randomUUID())).error).toBe("WIDGET_BUSY");
        await runInDurableObject(stub, async (_instance, state) => {
            const records = await state.storage.get<Array<Record<string, unknown>>>("widgetGamingOperations") ?? [];
            await state.storage.put("widgetGamingOperations", records.map(record => ({ ...record, lockUntil: Date.now() - 1 })));
            // Simulate expired command lifetime without waiting a real minute.
            const entries = await state.storage.list({ prefix: "govee:" });
            await state.storage.delete([...entries.keys()]);
        });
        expect((await stub.widgetGamingMode("activate", id)).commands).toEqual(first.commands);
        expect((await stub.widgetGamingMode("activate", crypto.randomUUID())).status).toBe("queued");
    });

    it("still attempts Govee OFF after PS5 failure, retaining partial result on retry", async () => {
        const stub = newStub();
        await seed(stub, true, true);
        await runInDurableObject(stub, async instance => {
            const calls: string[] = [];
            const rest = vi.spyOn(instance, "enqueueRest").mockImplementation(async () => {
                calls.push("REST_PS5"); throw new Error("synthetic-private-error");
            });
            const off = vi.spyOn(instance, "enqueueGovee").mockImplementation(async type => {
                calls.push(type); return { id: "off", type, createdAt: "", expiresAt: Date.now() + 60_000 };
            });
            const id = crypto.randomUUID();
            const result = await instance.widgetGamingMode("deactivate", id);
            expect(calls).toEqual(["REST_PS5", "GOVEE_OFF"]);
            expect(result).toMatchObject({ status: "partial", commands: { ps5: { status: "uncertain" }, govee: { status: "queued" } } });
            expect(await instance.widgetGamingMode("deactivate", id)).toEqual(result);
            expect(rest).toHaveBeenCalledTimes(1);
            expect(off).toHaveBeenCalledTimes(1);
        });
    });

    it("does not requeue when delivery throws after the command was persisted", async () => {
        const stub = newStub();
        await seed(stub, false, false);
        const id = crypto.randomUUID();
        await runInDurableObject(stub, async (instance, state) => {
            const original = instance.enqueue.bind(instance);
            const submit = vi.spyOn(instance, "enqueue").mockImplementation(async () => {
                await original(); throw new Error("synthetic send failure after storage");
            });
            const result = await instance.widgetGamingMode("activate", id);
            expect(result.status).toBe("uncertain");
            const pending = await state.storage.get("pending");
            expect(await instance.widgetGamingMode("activate", id)).toEqual(result);
            expect(await state.storage.get("pending")).toEqual(pending);
            expect(submit).toHaveBeenCalledTimes(1);
        });
        // Retry through another RPC also uses persistent history, not an in-memory cache.
        expect((await stub.widgetGamingMode("activate", id)).status).toBe("uncertain");
    });

    it("serializes concurrent widget submissions and rejects ID reuse with a different action", async () => {
        const stub = newStub();
        await seed(stub, false, false);
        await runInDurableObject(stub, async instance => {
            let release!: (command: { id: string; type: "START_PS5"; createdAt: string; expiresAt: number }) => void;
            let entered!: () => void;
            const ready = new Promise<void>(resolve => { entered = resolve; });
            const submit = vi.spyOn(instance, "enqueue").mockImplementation(() => {
                entered(); return new Promise(resolve => { release = resolve; });
            });
            const id = crypto.randomUUID();
            const first = instance.widgetGamingMode("activate", id);
            await ready;
            expect((await instance.widgetGamingMode("activate", id)).status).toBe("processing");
            expect((await instance.widgetGamingMode("activate", crypto.randomUUID())).error).toBe("WIDGET_BUSY");
            expect((await instance.widgetGamingMode("deactivate", id)).error).toBe("REQUEST_ID_CONFLICT");
            release({ id: "command", type: "START_PS5", createdAt: "", expiresAt: Date.now() + 60_000 });
            expect((await first).status).toBe("queued");
            expect(submit).toHaveBeenCalledTimes(1);
            expect((await instance.widgetGamingMode("activate", crypto.randomUUID())).error).toBe("WIDGET_BUSY");
        });
    });

    it("keeps crash reservations uncertain without replay and bounds its persistent history", async () => {
        const stub = newStub();
        await seed(stub, false, false);
        const id = crypto.randomUUID();
        await runInDurableObject(stub, async (instance, state) => {
            const now = Date.now();
            const reserved = { httpStatus: 202, requestId: id, action: "activate", status: "processing", submittedAt: null,
                lockUntil: now - 1, deduplicateUntil: now + 60_000,
                commands: { ps5: { status: "not_needed" }, govee: { status: "not_needed" } } };
            await state.storage.put("widgetGamingOperations", [reserved]);
            expect((await instance.widgetGamingMode("activate", id)).status).toBe("uncertain");
            expect(await state.storage.get("pending")).toBeUndefined();
            await state.storage.put("widgetGamingOperations", Array.from({ length: 128 }, () => ({ ...reserved, requestId: crypto.randomUUID(), status: "queued" })));
            expect((await instance.widgetGamingMode("activate", crypto.randomUUID())).error).toBe("WIDGET_REQUEST_LIMIT");
            await state.storage.put("widgetGamingOperations", [{ ...reserved, deduplicateUntil: now - 1 }]);
            expect((await instance.widgetGamingMode("activate", crypto.randomUUID())).status).toBe("queued");
            expect((await state.storage.get<unknown[]>("widgetGamingOperations"))?.length).toBe(1);
        });
    });
});

describe("individual widget device control", () => {
    it("leaves pending browser commands intact when individual control conflicts", async () => {
        const stub = newStub();
        await seed(stub, true, false);
        await runInDurableObject(stub, async (instance, state) => {
            const pending = await instance.enqueue();
            const light = await instance.enqueueGovee("GOVEE_ON");
            for (const action of ["ps5_off", "govee_on"] as const) {
                const result = await instance.widgetDeviceControl(action, crypto.randomUUID());
                expect(result).toMatchObject({ status: "rejected", error: "DEVICE_COMMAND_PENDING", lockUntil: 0 });
            }
            expect(await state.storage.get("pending")).toEqual(pending);
            expect([...(await state.storage.list({ prefix: "govee:" })).values()]).toEqual([light]);
        });
    });
    it.each([
        ["govee_on", null, false, "GOVEE_ON"],
        ["govee_off", null, true, "GOVEE_OFF"],
        ["ps5_off", true, null, "REST_PS5"],
        ["ps5_on", false, null, "START_PS5"],
    ] as const)("reuses the existing queue command for %s and deduplicates", async (action, ps5, govee, type) => {
        const stub = newStub();
        await seed(stub, ps5, govee);
        await runInDurableObject(stub, async (instance, state) => {
            const id = crypto.randomUUID();
            const result = await instance.widgetDeviceControl(action, id);
            const target = action.startsWith("ps5") ? "ps5" : "govee";
            const other = target === "ps5" ? "govee" : "ps5";
            expect(result).toMatchObject({ status: "queued", commands: {
                [target]: { status: "queued" }, [other]: { status: "not_needed" },
            } });
            expect(await instance.widgetDeviceControl(action, id)).toEqual(result);
            expect(await instance.widgetGamingMode("activate", id)).toMatchObject({ error: "REQUEST_ID_CONFLICT" });
            expect(await instance.widgetGamingMode("activate", crypto.randomUUID())).toMatchObject({ error: "WIDGET_BUSY" });
            const lights = [...(await state.storage.list({ prefix: "govee:" })).values()];
            const pending = await state.storage.get("pending");
            if (target === "ps5") {
                expect(lights).toHaveLength(0);
                expect(pending).toMatchObject({ type });
            } else {
                expect(lights).toMatchObject([{ type }]);
                expect(pending).toBeUndefined();
            }
            expect((await instance.getPs5Status()).on).toBe(ps5);
            expect((await instance.getGoveeStatus()).on).toBe(govee);
        });
    });

    it.each([
        ["ps5_on", false, null, { cooldown: 20_000 }, "PS5_COOLDOWN"],
        ["ps5_off", true, null, { standby: false }, "PS5_STANDBY_UNAVAILABLE"],
        ["govee_off", true, null, {}, "STATUS_UNKNOWN"],
        ["govee_off", null, false, {}, "STATE_CHANGED"],
        ["govee_off", null, true, { connected: false }, "ESP32_OFFLINE"],
    ] as const)("rejects unsafe %s (%#)", async (action, ps5, govee, options, error) => {
        const stub = newStub();
        await seed(stub, ps5, govee, options);
        await runInDurableObject(stub, async (instance, state) => {
            const result = await instance.widgetDeviceControl(action, crypto.randomUUID());
            expect(result).toMatchObject({ status: "rejected", error, lockUntil: 0 });
            expect(await state.storage.get("pending")).toBeUndefined();
            expect((await state.storage.list({ prefix: "govee:" })).size).toBe(0);
        });
    });

    it("uses the existing separate control credential and validates route-specific actions", async () => {
        const stub = newStub();
        await seed(stub, null, true);
        const getByName = vi.fn(() => stub);
        const configuration = { ...settings, PS5_COMMANDS: { getByName } as unknown as typeof namespace };
        const body = { ...payload(), action: "govee_off" };
        for (const auth of [null, `Bearer ${read}`, `Bearer ${settings.ESP32_TOKEN}`])
            expect((await worker.fetch(request(body, auth, {}, "device"), configuration)).status).toBe(401);
        expect((await worker.fetch(request(body, undefined, { Origin: "https://foreign.example" }, "device"), configuration)).status).toBe(403);
        expect((await worker.fetch(request(payload(), undefined, {}, "device"), configuration)).status).toBe(400);
        expect((await worker.fetch(request(body), configuration)).status).toBe(400);
        expect(getByName).not.toHaveBeenCalled();
        const response = await worker.fetch(request(body, undefined, {}, "device"), configuration);
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({ ...body, status: "queued" });
        expect(getByName).toHaveBeenCalledExactlyOnceWith("my-ps5");
    });
});
