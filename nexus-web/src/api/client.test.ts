import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "./client";
import { Esp32OfflineError } from "./types";

// fetch is replaced: no request leaves the test.
const respond = (status: number, body: unknown) => {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(() => vi.unstubAllGlobals());

const commands = [
  ["startPs5", "/api/ps5/start"], ["restPs5", "/api/ps5/rest"], ["turnOnGovee", "/api/govee/on"],
  ["turnOffGovee", "/api/govee/off"], ["requestGoveeStatus", "/api/govee/refresh"]
] as const;

describe("commands", () => {
  it.each(commands)("%s posts to %s", async (name, path) => {
    const fetch = respond(200, { success: true });
    expect(await realApi[name]()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: "POST" }));
  });

  it.each(commands)("%s throws Esp32OfflineError when the server says so", async (name) => {
    respond(503, { error: "ESP32_OFFLINE", esp32: { connected: false, lastSeenAt: 123, serverNow: 456 } });
    const error = await realApi[name]().catch((e) => e);
    expect(error).toBeInstanceOf(Esp32OfflineError);
    expect(error.lastSeenAt).toBe(123);
  });

  it("treats every other refusal as not accepted", async () => {
    for (const [status, body] of [[503, "busy"], [503, { error: "OTHER" }], [503, null], [409, { error: "PS5_COOLDOWN" }], [401, {}]] as const) {
      respond(status, body);
      expect(await realApi.startPs5()).toBe(false);
    }
  });
});

describe("status", () => {
  it("reads server time and ESP32 connection", async () => {
    respond(200, { on: true, updatedAt: 1, serverNow: 2, cooldownRemainingMs: 3, standbyAvailable: true, esp32: { connected: true, lastSeenAt: 4 } });
    expect(await realApi.getPs5Status()).toEqual({ on: true, updatedAt: 1, serverNow: 2, lastKnown: null, cooldownRemainingMs: 3, standbyAvailable: true, esp32: { connected: true, lastSeenAt: 4 } });
    respond(200, { on: false, updatedAt: 1, serverNow: 2 });
    expect(await realApi.getGoveeStatus()).toEqual({ on: false, updatedAt: 1, serverNow: 2, lastKnown: null, color: null });
  });

  it("reads the last known state and the lamps' colour, and drops malformed ones", async () => {
    respond(200, { on: null, updatedAt: 9, serverNow: 9, lastKnown: { on: true, at: 5 }, color: { r: 0, g: 0, b: 190 } });
    expect(await realApi.getGoveeStatus()).toMatchObject({ on: null, lastKnown: { on: true, at: 5 }, color: { r: 0, g: 0, b: 190 } });
    respond(200, { on: null, updatedAt: 9, serverNow: 9, lastKnown: { on: "yes", at: 5 }, color: { r: 0, g: 0, b: 999 } });
    expect(await realApi.getGoveeStatus()).toMatchObject({ lastKnown: null, color: null });
  });

  it("accepts answers from the previous backend", async () => {
    respond(200, { on: true, updatedAt: 1, cooldownRemainingMs: 0, standbyAvailable: true });
    expect(await realApi.getPs5Status()).toMatchObject({ on: true, serverNow: null, esp32: null });
  });
});
