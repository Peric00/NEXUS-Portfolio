import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Esp32OfflineError, NetworkError, type NexusApi } from "../api/types";
import { DeviceController } from "./controller";
import { DeviceState, lastKnownText, offlineText } from "./devices";

// Fake API: status values are fixed per test; command calls are recorded.
// skew = server clock minus phone clock.
function fakeApi(ps5: boolean | null, govee: boolean | null, opts: { cooldownMs?: number; standby?: boolean; skew?: number; connected?: boolean } = {}) {
  const calls: string[] = [];
  const now = () => Date.now() + (opts.skew ?? 0);
  const dev = { ps5, govee, connected: opts.connected ?? true, lastSeenAt: now() };
  const api: NexusApi = {
    mock: true,
    isAuthenticated: async () => true,
    login: async () => true,
    logout: async () => {},
    getPs5Status: async () => ({
      on: dev.ps5, updatedAt: dev.ps5 === null ? null : now(), serverNow: now(),
      esp32: { connected: dev.connected, lastSeenAt: dev.lastSeenAt }, cooldownRemainingMs: opts.cooldownMs ?? 0, standbyAvailable: opts.standby ?? dev.ps5 === true
    }),
    getGoveeStatus: async () => ({ on: dev.govee, updatedAt: dev.govee === null ? null : now(), serverNow: now() }),
    startPs5: async () => { calls.push("start"); setTimeout(() => { dev.ps5 = true; dev.govee = true; }, 2000); return true; },
    restPs5: async () => { calls.push("rest"); setTimeout(() => { dev.ps5 = false; }, 2000); return true; },
    turnOnGovee: async () => { calls.push("goveeOn"); setTimeout(() => { dev.govee = true; }, 1000); return true; },
    turnOffGovee: async () => { calls.push("goveeOff"); setTimeout(() => { dev.govee = false; }, 1000); return true; },
    requestGoveeStatus: async () => { calls.push("goveeRefresh"); setTimeout(() => { dev.govee = false; }, 1000); return true; }
  };
  return { api, calls, dev };
}

function setup(api: NexusApi) {
  const messages: string[] = [];
  const c = new DeviceController(api, { onMessage: (m) => messages.push(m), onUnauthorized: () => {} });
  c.start();
  return { c, messages };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe("DeviceState", () => {
  it("treats stale reports as unknown (PS5 15 s, Govee 30 s)", () => {
    let now = 100_000;
    const s = new DeviceState(() => now);
    s.updatePs5(true, now); s.updateGovee(true, now);
    now += 15_001;
    expect(s.ps5).toBeNull();
    expect(s.govee).toBe(true);
    now += 15_000;
    expect(s.govee).toBeNull();
  });

  it("tells the last known state and its age only while the status is unknown", () => {
    let now = Date.UTC(2026, 11, 25, 12);
    const s = new DeviceState(() => now);
    expect(s.lastKnownText("ps5")).toBeNull();
    s.updatePs5(true, now); s.noteLastKnown("ps5", { on: true, at: now });
    expect(s.lastKnownText("ps5")).toBeNull();
    now += 40_000;
    expect(s.ps5).toBeNull();
    expect(s.lastKnownText("ps5")).toBe("Senast känd: på, för under en minut sedan");
    now += 100_000;
    s.updatePs5(null, null); s.noteLastKnown("ps5", null); // a failed read forgets nothing
    expect(s.lastKnownText("ps5")).toBe("Senast känd: på, för 2 min sedan");
    expect(s.allKnown).toBe(false);
    expect(lastKnownText({ on: false, at: now - 3 * 3_600_000 }, now)).toBe("Senast känd: av, för 3 h sedan");
    expect(lastKnownText({ on: false, at: now - 13 * 86_400_000 }, now)).toBe("Senast känd: av, 12 dec. 13:02");
  });

  it("clamps cooldown to 20 s and counts down", () => {
    let now = 0;
    const s = new DeviceState(() => now);
    s.updateCooldown(60_000);
    expect(s.cooldownSeconds).toBe(20);
    now += 19_500;
    expect(s.cooldownSeconds).toBe(1);
  });
});

describe("last known state", () => {
  it("never allows a command: only the current status does", async () => {
    const { api, calls } = fakeApi(null, null);
    const read = api.getPs5Status;
    api.getPs5Status = async () => ({ ...await read(), lastKnown: { on: true, at: Date.now() - 120_000 } });
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    expect(c.devices.lastKnownText("ps5")).toBe("Senast känd: på, för 2 min sedan");
    await c.runPs5Action("rest"); await c.runPs5Action("start"); await c.activateGamingMode("deactivate");
    expect(calls).toEqual([]);
    expect(messages).toContain("PS5:ns status är okänd. Inget kommando skickades.");
    c.dispose();
  });
});

describe("Gaming Mode (same rules as ActivateGamingMode)", () => {
  it("both off: only START_PS5 is sent (it turns on Govee itself)", async () => {
    const { api, calls } = fakeApi(false, false);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    const run = c.activateGamingMode("activate");
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(calls).toEqual(["start"]);
    expect(messages.at(-1)).toBe("Gaming Mode är aktivt.");
    c.dispose();
  });

  it("PS5 on, lights off: only Govee ON is sent", async () => {
    const { api, calls } = fakeApi(true, false);
    const { c } = setup(api);
    const run = c.activateGamingMode("activate");
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(calls).toEqual(["goveeOn"]);
    c.dispose();
  });

  it("both on: REST + Govee OFF", async () => {
    const { api, calls } = fakeApi(true, true);
    const { c, messages } = setup(api);
    const run = c.activateGamingMode("deactivate");
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(calls).toEqual(["rest", "goveeOff"]);
    expect(messages.at(-1)).toBe("Gaming Mode är avstängt.");
    c.dispose();
  });

  it("unknown status sends nothing", async () => {
    const { api, calls } = fakeApi(null, false);
    const { c, messages } = setup(api);
    await c.activateGamingMode("activate");
    expect(calls).toEqual([]);
    expect(messages).toEqual(["Enheterna är inte redo."]);
    c.dispose();
  });

  it("PS5 cooldown blocks activation", async () => {
    const { api, calls } = fakeApi(false, false, { cooldownMs: 10_000 });
    const { c } = setup(api);
    await c.activateGamingMode("activate");
    expect(calls).toEqual([]);
    c.dispose();
  });

  it("does not show ON before the devices report it", async () => {
    const { api } = fakeApi(false, false);
    const { c } = setup(api);
    const run = c.activateGamingMode("activate");
    await vi.advanceTimersByTimeAsync(500);
    expect(c.devices.ps5).toBe(false); // command accepted, but no report yet
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(c.devices.ps5).toBe(true);
    c.dispose();
  });
});

describe("Govee and PS5 buttons", () => {
  it("unknown Govee requests a status read instead of ON/OFF", async () => {
    const { api, calls } = fakeApi(false, null);
    const { c } = setup(api);
    const run = c.toggleGovee();
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    expect(calls).toEqual(["goveeRefresh"]);
    expect(c.devices.govee).toBe(false);
    c.dispose();
  });

  it("PS5 start stays pending until the console reports ON", async () => {
    const { api, calls } = fakeApi(false, false);
    const { c } = setup(api);
    const run = c.runPs5Action("start");
    await vi.advanceTimersByTimeAsync(1800);
    await run;
    expect(calls).toEqual(["start"]);
    expect(c.ps5Busy).toBe(false);
    expect(c.ps5StartPending).toBe(true);  // accepted, not reported yet
    await vi.advanceTimersByTimeAsync(6000); // fake device reports ON after 2 s, polled every 5 s
    expect(c.devices.ps5).toBe(true);
    expect(c.ps5StartPending).toBe(false);
    c.dispose();
  });

  it("PS5 start pending expires after 25 s without a report", async () => {
    const { api } = fakeApi(false, false);
    api.startPs5 = async () => true; // accepted, but the console never reports ON
    const { c } = setup(api);
    const run = c.runPs5Action("start");
    await vi.advanceTimersByTimeAsync(2000);
    await run;
    expect(c.ps5StartPending).toBe(true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(c.ps5StartPending).toBe(false);
    c.dispose();
  });

  it("PS5 start is refused during cooldown", async () => {
    const { api, calls } = fakeApi(false, false, { cooldownMs: 5000 });
    const { c } = setup(api);
    await c.runPs5Action("start");
    expect(calls).toEqual([]);
    c.dispose();
  });

  it("confirms standby from PS5 telemetry even when Govee hangs", async () => {
    const { api, calls } = fakeApi(true, true);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    api.getGoveeStatus = () => new Promise(() => {});
    const action = c.runPs5Action("rest");
    await vi.advanceTimersByTimeAsync(1000);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(messages).toEqual(["PS5 är i viloläge."]);
    await action;
    expect(calls).toEqual(["rest"]);
    c.dispose();
  });

  it("does not confirm standby from the pre-command timestamp", async () => {
    const { api } = fakeApi(true, true);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    const at = Date.now();
    const read = api.getPs5Status;
    api.getPs5Status = async () => ({ ...await read(), updatedAt: at });
    const action = c.runPs5Action("rest");
    await vi.advanceTimersByTimeAsync(26_000);
    await action;
    expect(messages).toEqual(["Viloläge kunde inte bekräftas."]);
    c.dispose();
  });

  it("PS5 off requires standby capability", async () => {
    const { api, calls } = fakeApi(true, true, { standby: false });
    const { c } = setup(api);
    await c.runPs5Action("rest");
    expect(calls).toEqual([]);
    c.dispose();
  });
});

describe("A button only does what it said", () => {
  type Dev = ReturnType<typeof fakeApi>["dev"];
  const off = (dev: Dev) => { dev.ps5 = false; };
  const lightsOff = (dev: Dev) => { dev.govee = false; };
  const on = (dev: Dev) => { dev.ps5 = true; };

  // The button is pressed, then the fresh reading shows that somebody else has changed the devices.
  it.each([
    ["Stäng av PS5, PS5 already off", true, true, off, (c: DeviceController) => c.runPs5Action("rest"), "PS5 är redan i viloläge."],
    ["Stäng av Gaming Mode, PS5 already off", true, true, off, (c: DeviceController) => c.activateGamingMode("deactivate"), "Enheternas status har ändrats. Inget kommando skickades."],
    ["Stäng av Gaming Mode, lights already off", true, true, lightsOff, (c: DeviceController) => c.activateGamingMode("deactivate"), "Enheternas status har ändrats. Inget kommando skickades."],
    ["Starta PS5, PS5 already on", false, true, on, (c: DeviceController) => c.runPs5Action("start"), "PS5 är redan på."],
    ["Aktivera Gaming Mode, both already on", false, true, on, (c: DeviceController) => c.activateGamingMode("activate"), "Gaming Mode är redan aktivt."]
  ] as const)("%s: sends nothing", async (_name, ps5, govee, change, press, text) => {
    const { api, calls, dev } = fakeApi(ps5, govee);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    change(dev);
    await press(c);
    expect(calls).toEqual([]);
    expect(messages).toEqual([text]);
    c.dispose();
  });

  it("the displayed text decides even if the status expired just before the tap", async () => {
    const { api, calls, dev } = fakeApi(true, true);
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    c.devices.updatePs5(null, null); // expired between two renders: the button still said "Stäng av"
    off(dev);
    await c.runPs5Action("rest");
    await c.activateGamingMode("deactivate");
    expect(calls).toEqual([]);
    c.dispose();
  });

  it("Aktivera Gaming Mode turns on only the lights if the PS5 was started meanwhile", async () => {
    const { api, calls, dev } = fakeApi(false, false);
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    on(dev);
    void c.activateGamingMode("activate");
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual(["goveeOn"]);
    c.dispose();
  });

  it("an impatient second tap on Starta does not turn off the PS5 that just came on", async () => {
    const { api, calls } = fakeApi(false, true);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    void c.runPs5Action("start");
    while (c.devices.ps5 !== true) await vi.advanceTimersByTimeAsync(100);
    // The button has just changed to "Stäng av" under the finger.
    await c.runPs5Action("rest");
    await c.activateGamingMode("deactivate");
    expect(calls).toEqual(["start"]);
    expect(messages.slice(1)).toEqual(Array(2).fill("Statusen ändrades precis. Inget kommando skickades."));
    await vi.advanceTimersByTimeAsync(2000); // a deliberate tap works
    void c.runPs5Action("rest");
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["start", "rest"]);
    c.dispose();
  });

  it("a lost standby command can be tried again as soon as the waiting time is over", async () => {
    const { api, calls } = fakeApi(true, true);
    const working = api.restPs5;
    api.restPs5 = async () => { calls.push("lost"); return true; };
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    const first = c.runPs5Action("rest");
    await vi.advanceTimersByTimeAsync(26_000);
    await first;
    expect(messages).toEqual(["Viloläge kunde inte bekräftas."]);
    api.restPs5 = working;
    void c.runPs5Action("rest");
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual(["lost", "rest"]);
    expect(messages.at(-1)).toBe("PS5 är i viloläge.");
    c.dispose();
  });
});

describe("Server clock", () => {
  // The phone's clock must not matter: 10 minutes behind or ahead of the server.
  it.each([600_000, -600_000])("shows status and confirms commands with a clock difference of %i ms", async (skew) => {
    const { api, calls } = fakeApi(false, false, { skew });
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    expect(c.devices.ps5).toBe(false);
    expect(c.devices.govee).toBe(false);
    const lights = c.toggleGovee();
    await vi.advanceTimersByTimeAsync(4000);
    await lights;
    const gaming = c.activateGamingMode("activate");
    await vi.advanceTimersByTimeAsync(5000);
    await gaming;
    expect(calls).toEqual(["goveeOn", "start"]);
    expect(messages).toEqual(["Lamporna är tända.", "Gaming Mode är aktivt."]);
    c.dispose();
  });

  it("still expires old reports by server time", () => {
    let phone = 0;
    const s = new DeviceState(() => phone);
    s.syncClock(1_000_000, phone);
    s.updatePs5(true, 1_000_000 - 14_000);
    expect(s.ps5).toBe(true);
    phone += 1001;
    expect(s.ps5).toBeNull();
  });
});

describe("ESP32 offline", () => {
  it("formats the time in Swedish time, with the date when it was not today", () => {
    const now = Date.parse("2026-11-25T07:00:00Z");
    expect(offlineText(Date.parse("2026-11-25T06:24:13Z"), now)).toBe("ESP32 offline sedan 07:24");
    expect(offlineText(Date.parse("2026-11-24T21:05:00Z"), now)).toBe("ESP32 offline sedan 24 nov. 22:05");
    expect(offlineText(null, now)).toBe("ESP32 offline");
  });

  it("sends nothing and says why while offline", async () => {
    const { api, calls } = fakeApi(false, false, { connected: false });
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    expect(c.devices.esp32Offline).toBe(true);
    await c.runPs5Action("start"); await c.toggleGovee(); await c.activateGamingMode("activate");
    expect(calls).toEqual([]);
    const text = `${c.devices.esp32OfflineText}. Kommandot skickades inte.`;
    expect(messages).toEqual([text, text, text]);
    c.dispose();
  });

  it("shows the server's refusal when the ESP32 was lost just before the command", async () => {
    const { api, dev } = fakeApi(false, false);
    api.startPs5 = async () => { throw new Esp32OfflineError(dev.lastSeenAt); };
    api.turnOnGovee = async () => { throw new Esp32OfflineError(dev.lastSeenAt); };
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    await c.runPs5Action("start");
    await vi.advanceTimersByTimeAsync(10_000); // the next reading says connected again
    await c.toggleGovee();
    await vi.advanceTimersByTimeAsync(10_000);
    await c.activateGamingMode("activate");
    expect(messages).toHaveLength(3);
    for (const m of messages) expect(m).toMatch(/^ESP32 offline sedan \d\d:\d\d\. Kommandot skickades inte\.$/);
    expect(c.ps5StartPending).toBe(false);
    c.dispose();
  });

  it("is unknown, not offline, when the status cannot be read", async () => {
    const { api } = fakeApi(false, false, { connected: false });
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    api.getPs5Status = async () => { throw new NetworkError("down"); };
    await vi.advanceTimersByTimeAsync(6000);
    expect(c.devices.esp32Offline).toBe(false);
    c.dispose();
  });

  it("works with a server that does not report the ESP32 or its clock", async () => {
    const { api } = fakeApi(true, true);
    const ps5 = api.getPs5Status;
    api.getPs5Status = async () => ({ ...await ps5(), serverNow: null, esp32: null });
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    expect(c.devices.esp32Offline).toBe(false);
    expect(c.devices.ps5).toBe(true);
    c.dispose();
  });
});

describe("Messages and texts", () => {
  it("reports whether the PS5 is being started or put to rest", async () => {
    for (const [on, action] of [[true, "rest"], [false, "start"]] as const) {
      const { api } = fakeApi(on, true);
      const { c } = setup(api);
      await vi.advanceTimersByTimeAsync(10);
      const run = c.runPs5Action(on ? "rest" : "start");
      await vi.advanceTimersByTimeAsync(500);
      expect(c.ps5Action).toBe(action);
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(c.ps5Action).toBeNull();
      c.dispose();
    }
  });

  it("explains why a PS5 or Gaming Mode command was stopped", async () => {
    for (const [ps5, opts, text] of [
      [null, {}, "PS5:ns status är okänd. Inget kommando skickades."],
      [false, { cooldownMs: 5000 }, "PS5 kan startas om 5 s."],
      [true, { standby: false }, "PS5 kan inte stängas av just nu."]
    ] as const) {
      const { api, calls } = fakeApi(ps5, true, opts);
      const { c, messages } = setup(api);
      await vi.advanceTimersByTimeAsync(10);
      await c.runPs5Action(ps5 ? "rest" : "start");
      if (ps5 !== null) await c.activateGamingMode(ps5 ? "deactivate" : "activate");
      expect(calls).toEqual([]);
      expect(messages).toEqual(ps5 === null ? [text] : [text, text]);
      c.dispose();
    }
  });

  it("says so when an accepted PS5 start is never confirmed", async () => {
    const { api } = fakeApi(false, false);
    api.startPs5 = async () => true;
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    void c.runPs5Action("start");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(messages).toEqual(["Kommando skickat!", "PS5-starten kunde inte bekräftas."]);
    c.dispose();
  });
});

describe("App opened again", () => {
  it("reads status at once, even if an earlier read is hanging", async () => {
    const { api } = fakeApi(true, true);
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    const ps5 = api.getPs5Status;
    const signals: AbortSignal[] = [];
    api.getPs5Status = (signal) => new Promise((_, reject) => { signals.push(signal!); signal!.addEventListener("abort", () => reject(new Error("aborted"))); });
    await vi.advanceTimersByTimeAsync(20_000); // hung: the status has gone stale
    expect(c.devices.ps5).toBeNull();
    api.getPs5Status = ps5;
    c.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(signals.at(-1)!.aborted).toBe(true);
    expect(c.devices.ps5).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000); // polling goes on
    expect(c.devices.ps5).toBe(true);
    c.dispose();
  });

  it("does nothing after logout", async () => {
    const { api } = fakeApi(true, true);
    const { c } = setup(api);
    c.dispose();
    const read = vi.spyOn(api, "getPs5Status");
    c.resume();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Status reads", () => {
  afterEach(() => { delete (globalThis as { document?: unknown }).document; });

  it("does not poll while the page is hidden and reads at once when it is shown again", async () => {
    const page = { visibilityState: "visible" };
    (globalThis as { document?: unknown }).document = page;
    const { api } = fakeApi(true, true);
    const reads = vi.spyOn(api, "getPs5Status");
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    expect(reads).toHaveBeenCalledTimes(1);
    page.visibilityState = "hidden";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(c.devices.ps5).toBeNull(); // the old report is not passed off as current
    c.resume(); // ignored while hidden
    expect(reads).toHaveBeenCalledTimes(1);
    page.visibilityState = "visible";
    c.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(c.devices.ps5).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(reads).toHaveBeenCalledTimes(2); // no extra poll right after the read on return
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toHaveBeenCalledTimes(3);
    c.dispose();
  });

  it("keeps reading while a command runs in a hidden page", async () => {
    const page = { visibilityState: "visible" };
    (globalThis as { document?: unknown }).document = page;
    const { api, calls } = fakeApi(false, false);
    const { c, messages } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    void c.activateGamingMode("activate");
    page.visibilityState = "hidden";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual(["start"]);
    expect(messages).toEqual(["Gaming Mode är aktivt."]);
    c.dispose();
  });

  it("shares a read in progress instead of sending a second request, and waits for it", async () => {
    const { api } = fakeApi(false, false);
    const { c } = setup(api);
    await vi.advanceTimersByTimeAsync(10);
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const real = api.getPs5Status;
    const reads = vi.fn(async (signal?: AbortSignal) => { await slow; return real(signal); });
    api.getPs5Status = reads;
    const first = c.refreshPs5Status();
    let secondDone = false;
    const second = c.refreshPs5Status().then(() => { secondDone = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(secondDone).toBe(false); // waits for the fresh answer, does not return with the old one
    release();
    await Promise.all([first, second]);
    expect(secondDone).toBe(true);
    c.dispose();
  });
});
