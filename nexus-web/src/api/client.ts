import { Esp32OfflineError, NetworkError, RequestTimeoutError, UnauthorizedError, type Color, type Esp32Status, type GoveeStatus, type LastKnown, type NexusApi, type Ps5Status } from "./types";

// Same-origin calls to the existing Worker endpoints. The browser sends the
// HttpOnly session cookie and the Origin header automatically.
const TIMEOUT_MS = 20_000;

async function send(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetch(path, { credentials: "same-origin", cache: "no-store", ...init, signal: combined });
  } catch (error) {
    if (signal?.aborted) throw error; // caller cancelled (page closed)
    if (timeout.aborted) throw new RequestTimeoutError("Request timed out");
    throw new NetworkError("Network request failed");
  }
}

async function post(path: string): Promise<boolean> {
  const response = await send(path, { method: "POST" });
  if (response.status === 503) {
    const body = await response.json().catch(() => null) as { error?: unknown; esp32?: unknown } | null;
    if (body?.error === "ESP32_OFFLINE") throw new Esp32OfflineError(esp32(body.esp32)?.lastSeenAt ?? null);
  }
  return response.ok;
}

async function readJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await send(path, {}, signal);
  if (response.status === 401) throw new UnauthorizedError("Unauthorized");
  if (!response.ok) throw new NetworkError(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

const bool = (v: unknown): boolean | null => typeof v === "boolean" ? v : null;
const time = (v: unknown): number | null => typeof v === "number" && Number.isSafeInteger(v) ? v : null;
const lastKnown = (v: unknown): LastKnown | null => {
  const o = v as { on?: unknown; at?: unknown } | null | undefined, at = time(o?.at);
  return typeof o?.on === "boolean" && at !== null ? { on: o.on, at } : null;
};
const color = (v: unknown): Color | null => {
  const { r, g, b } = (v ?? {}) as Color;
  return [r, g, b].every((c) => Number.isInteger(c) && c >= 0 && c <= 255) ? { r, g, b } : null;
};
const esp32 = (v: unknown): Esp32Status | null => {
  const o = v as { connected?: unknown; lastSeenAt?: unknown } | null | undefined;
  return typeof o?.connected === "boolean" ? { connected: o.connected, lastSeenAt: time(o.lastSeenAt) } : null;
};

export const realApi: NexusApi = {
  mock: false,

  async isAuthenticated() {
    const result = await readJson<{ authenticated?: unknown }>("/api/auth/me");
    return result.authenticated === true;
  },

  async login(password) {
    const response = await send("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    return response.ok;
  },

  async logout() {
    await send("/api/auth/logout", { method: "POST" });
  },

  async getPs5Status(signal) {
    const s = await readJson<Record<string, unknown>>("/api/ps5/status", signal);
    return {
      on: bool(s.on),
      updatedAt: time(s.updatedAt),
      serverNow: time(s.serverNow),
      lastKnown: lastKnown(s.lastKnown),
      cooldownRemainingMs: typeof s.cooldownRemainingMs === "number" ? s.cooldownRemainingMs : 0,
      standbyAvailable: s.standbyAvailable === true,
      esp32: esp32(s.esp32)
    } satisfies Ps5Status;
  },

  async getGoveeStatus(signal) {
    const s = await readJson<Record<string, unknown>>("/api/govee/status", signal);
    return { on: bool(s.on), updatedAt: time(s.updatedAt), serverNow: time(s.serverNow),
      lastKnown: lastKnown(s.lastKnown), color: color(s.color) } satisfies GoveeStatus;
  },

  startPs5: () => post("/api/ps5/start"),
  restPs5: () => post("/api/ps5/rest"),
  turnOnGovee: () => post("/api/govee/on"),
  turnOffGovee: () => post("/api/govee/off"),
  requestGoveeStatus: () => post("/api/govee/refresh")
};
