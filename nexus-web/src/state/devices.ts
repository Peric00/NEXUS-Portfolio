// Port of Nexus.App/Services/DeviceControlState.cs.
// Command acceptance never changes reported power state: only fresh telemetry does.

import type { Color, Esp32Status, LastKnown } from "../api/types";

export type Clock = () => number; // Unix milliseconds

export const PS5_MAX_AGE = 15_000;
export const GOVEE_MAX_AGE = 30_000;
const ESP32_MAX_AGE = 30_000;
const CLOCK_TOLERANCE = 1000; // between Cloudflare machines

export class DeviceState {
  private ps5On: boolean | null = null;
  private ps5UpdatedAt: number | null = null;
  private goveeOnRaw: boolean | null = null;
  goveeUpdatedAt: number | null = null;
  /** Kept when the status becomes unknown or cannot be read. For display only. */
  ps5LastKnown: LastKnown | null = null;
  goveeLastKnown: LastKnown | null = null;
  goveeColor: Color | null = null;
  standbyAvailable = false;
  private cooldownDeadline = 0;
  private esp32: Esp32Status | null = null;
  private esp32ReadAt = 0; // phone clock
  private serverOffset = 0; // server clock minus phone clock

  constructor(private readonly clock: Clock = Date.now) {}

  get ps5(): boolean | null { return this.fresh(this.ps5On, this.ps5UpdatedAt, PS5_MAX_AGE); }
  get govee(): boolean | null { return this.fresh(this.goveeOnRaw, this.goveeUpdatedAt, GOVEE_MAX_AGE); }
  get bothOn(): boolean { return this.ps5 === true && this.govee === true; }
  get shouldStartPs5(): boolean { return this.ps5 === false; }
  get shouldTurnOnGovee(): boolean { return this.govee === false; }
  get allKnown(): boolean { return this.ps5 !== null && this.govee !== null; }
  get cooldownSeconds(): number { return Math.max(0, Math.ceil((this.cooldownDeadline - this.clock()) / 1000)); }

  /**
   * Server time now. The answer was made after the request was sent, so measuring from the request makes
   * ages slightly too old rather than too young. Without a server time the phone's clock is used.
   */
  serverTime(): number { return this.clock() + this.serverOffset; }
  syncClock(serverNow: number | null, requestedAt: number): void {
    if (typeof serverNow === "number") this.serverOffset = serverNow - requestedAt;
  }

  updateEsp32(status: Esp32Status | null): void { this.esp32 = status; this.esp32ReadAt = this.clock(); }
  /** Known to be disconnected right now. An old or missing answer is unknown, not offline. */
  get esp32Offline(): boolean {
    return this.esp32?.connected === false && this.clock() - this.esp32ReadAt <= ESP32_MAX_AGE;
  }
  get esp32OfflineText(): string { return offlineText(this.esp32?.lastSeenAt ?? null, this.serverTime()); }

  updateCooldown(remainingMs: number): void {
    const ms = Number.isFinite(remainingMs) ? remainingMs : 0;
    this.cooldownDeadline = this.clock() + Math.min(Math.max(ms, 0), 20_000);
  }

  updatePs5(on: boolean | null, updatedAt: number | null): void { this.ps5On = on; this.ps5UpdatedAt = updatedAt; }
  updateGovee(on: boolean | null, updatedAt: number | null): void { this.goveeOnRaw = on; this.goveeUpdatedAt = updatedAt; }

  noteLastKnown(device: "ps5" | "govee", known: LastKnown | null | undefined): void {
    if (!known) return;
    if (device === "ps5") this.ps5LastKnown = known; else this.goveeLastKnown = known;
  }
  /** "Senast känd: på, för 2 min sedan" while the status is unknown, otherwise null. */
  lastKnownText(device: "ps5" | "govee"): string | null {
    const known = device === "ps5" ? this.ps5LastKnown : this.goveeLastKnown;
    return this[device] === null && known ? lastKnownText(known, this.serverTime()) : null;
  }

  confirmsGovee(target: boolean, previousReport: number, submittedAt: number): boolean {
    const at = this.goveeUpdatedAt;
    return this.govee === target && at !== null && at > previousReport && at >= submittedAt;
  }

  private fresh(on: boolean | null, updatedAt: number | null, maxAge: number): boolean | null {
    if (updatedAt === null || typeof updatedAt !== "number") return null;
    const age = this.serverTime() - updatedAt;
    return age >= -CLOCK_TOLERANCE && age <= maxAge ? on : null;
  }
}

export const statusText = (on: boolean | null): string => on === null ? "Okänd" : on ? "På" : "Av";

/** "Senast känd: på, för 2 min sedan" (with date and time when it is more than a day old). */
export function lastKnownText(known: LastKnown, now: number): string {
  const s = Math.max(0, Math.round((now - known.at) / 1000));
  const ago = s < 60 ? "för under en minut sedan" : s < 3600 ? `för ${Math.floor(s / 60)} min sedan`
    : s < 86_400 ? `för ${Math.floor(s / 3600)} h sedan` : `${day(known.at)} ${clockTime(known.at)}`;
  return `Senast känd: ${known.on ? "på" : "av"}, ${ago}`;
}

// Created on first use: date formatting is slow to set up and seldom needed.
const swedish = (options: Intl.DateTimeFormatOptions) => {
  let formatter: Intl.DateTimeFormat | undefined;
  return (at: number) => (formatter ??= new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", ...options })).format(at);
};
const clockTime = swedish({ hour: "2-digit", minute: "2-digit" });
const day = swedish({ day: "numeric", month: "short" });

/** "ESP32 offline sedan 07:24" (with the date if it was not today). */
export function offlineText(lastSeenAt: number | null, now: number): string {
  if (lastSeenAt === null) return "ESP32 offline";
  const today = day(lastSeenAt) === day(now);
  return `ESP32 offline sedan ${today ? "" : day(lastSeenAt) + " "}${clockTime(lastSeenAt)}`;
}
