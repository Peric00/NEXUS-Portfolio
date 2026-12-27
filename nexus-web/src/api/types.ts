/** The newest report that had a power state. For display only: never a basis for a command. */
export interface LastKnown { on: boolean; at: number }

export interface Color { r: number; g: number; b: number }

export interface DeviceStatus {
  on: boolean | null;
  updatedAt: number | null;
  lastKnown?: LastKnown | null;
  /** Server time of this answer (Unix ms). Ages are counted on this clock, not the phone's. */
  serverNow: number | null;
}

export interface Esp32Status {
  connected: boolean;
  lastSeenAt: number | null;
}

export interface GoveeStatus extends DeviceStatus {
  /** The lamps' colour, when the ESP32 reports it. */
  color?: Color | null;
}

export interface Ps5Status extends DeviceStatus {
  cooldownRemainingMs: number;
  standbyAvailable: boolean;
  /** null when the server does not report it. */
  esp32: Esp32Status | null;
}

/** Thrown when a request could not reach the API (like HttpRequestException in the Blazor app). */
export class NetworkError extends Error {}
/** Thrown when a request took too long. */
export class RequestTimeoutError extends Error {}
/** Thrown by status reads when the session is missing or expired. */
export class UnauthorizedError extends Error {}
/** Thrown by commands the server refused because no ESP32 is connected. Nothing was queued. */
export class Esp32OfflineError extends Error {
  constructor(readonly lastSeenAt: number | null) { super("ESP32 offline"); }
}

export interface NexusApi {
  readonly mock: boolean;
  isAuthenticated(): Promise<boolean>;
  /** true = logged in, false = rejected. Throws NetworkError when unreachable. */
  login(password: string): Promise<boolean>;
  logout(): Promise<void>;
  getPs5Status(signal?: AbortSignal): Promise<Ps5Status>;
  getGoveeStatus(signal?: AbortSignal): Promise<GoveeStatus>;
  // Command methods return HTTP acceptance only, never device state.
  startPs5(): Promise<boolean>;
  restPs5(): Promise<boolean>;
  turnOnGovee(): Promise<boolean>;
  turnOffGovee(): Promise<boolean>;
  requestGoveeStatus(): Promise<boolean>;
}
