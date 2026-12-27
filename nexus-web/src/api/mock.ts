import { Esp32OfflineError, type NexusApi } from "./types";

// Local test mode only (`npm run dev:mock`). Never included in a production build.
// Simulates the Worker + ESP32: commands are accepted immediately, and the
// "devices" report their new state a moment later through status telemetry.
// URL options: ?ps5=on|off|unknown&govee=on|off|unknown&last=<minutes since an unknown device was last known (on)>&color=r,g,b&fail=1&esp32=off&skew=ms (server clock minus phone clock)
// window.__nexusMock.esp32 = true|false connects/disconnects the fake ESP32 while running.

type Power = boolean | null;

export function createMockApi(): NexusApi {
  const params = new URLSearchParams(location.search);
  const initial = (key: string): Power => {
    const v = params.get(key);
    return v === "on" ? true : v === "unknown" ? null : false;
  };
  const failCommands = params.get("fail") === "1";
  const dev = { ps5: initial("ps5"), govee: initial("govee"), cooldownUntil: 0 };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const later = (ms: number, fn: () => void) => { setTimeout(fn, ms); };
  const skew = Number(params.get("skew")) || 0;
  const serverNow = () => Date.now() + skew;
  const report = (on: Power) => on === null ? null : serverNow() - 300; // fresh telemetry
  const last = params.get("last"), unknownSince = serverNow() - Number(last) * 60_000;
  const lastKnown = (on: Power) => on !== null ? { on, at: serverNow() - 300 } : last ? { on: true, at: unknownSince } : null;
  const [r, g, b] = (params.get("color") ?? "0,0,190").split(",").map(Number);
  const link = { esp32: params.get("esp32") !== "off", lastSeenAt: serverNow() };
  (window as unknown as { __nexusMock: typeof link }).__nexusMock = link;
  const esp32 = () => { if (link.esp32) link.lastSeenAt = serverNow(); return { connected: link.esp32, lastSeenAt: link.lastSeenAt }; };
  const requireEsp32 = () => { if (!link.esp32) throw new Esp32OfflineError(link.lastSeenAt); };

  let authed = false;
  try { authed = sessionStorage.getItem("nexus-mock-auth") === "1"; } catch { /* storage unavailable */ }
  const setAuthed = (v: boolean) => {
    authed = v;
    try { v ? sessionStorage.setItem("nexus-mock-auth", "1") : sessionStorage.removeItem("nexus-mock-auth"); } catch { /* ignore */ }
  };

  return {
    mock: true,
    async isAuthenticated() { await sleep(150); return authed; },
    async login(password) { await sleep(400); if (password.trim()) setAuthed(true); return authed; },
    async logout() { await sleep(150); setAuthed(false); },

    async getPs5Status() {
      await sleep(120);
      return {
        on: dev.ps5,
        updatedAt: report(dev.ps5),
        lastKnown: lastKnown(dev.ps5),
        cooldownRemainingMs: Math.max(0, dev.cooldownUntil - Date.now()),
        standbyAvailable: dev.ps5 === true,
        serverNow: serverNow(),
        esp32: esp32()
      };
    },
    async getGoveeStatus() {
      await sleep(120);
      return { on: dev.govee, updatedAt: report(dev.govee), lastKnown: lastKnown(dev.govee), color: { r, g, b }, serverNow: serverNow() };
    },

    async startPs5() {
      await sleep(300);
      requireEsp32();
      if (failCommands || dev.cooldownUntil > Date.now()) return false;
      // Like the real START_PS5: the console starts and the lights turn on.
      later(3000, () => { dev.ps5 = true; dev.govee = true; });
      return true;
    },
    async restPs5() {
      await sleep(300);
      requireEsp32();
      if (failCommands || dev.ps5 !== true) return false;
      later(2500, () => { dev.ps5 = false; dev.cooldownUntil = Date.now() + 20_000; });
      return true;
    },
    async turnOnGovee() {
      await sleep(250);
      requireEsp32();
      if (failCommands) return false;
      later(1200, () => { dev.govee = true; });
      return true;
    },
    async turnOffGovee() {
      await sleep(250);
      requireEsp32();
      if (failCommands) return false;
      later(1200, () => { dev.govee = false; });
      return true;
    },
    async requestGoveeStatus() {
      await sleep(250);
      requireEsp32();
      if (failCommands) return false;
      later(1500, () => { if (dev.govee === null) dev.govee = false; });
      return true;
    }
  };
}
