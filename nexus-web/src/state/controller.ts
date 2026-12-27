// Port of the device logic in Nexus.App/Pages/Home.razor:
// polling, RunPs5Action, StartPlayStation, ToggleGovee and ActivateGamingMode.
// Nothing is shown as "on" until the devices report it through status telemetry.
import { Esp32OfflineError, NetworkError, RequestTimeoutError, UnauthorizedError, type NexusApi } from "../api/types";
import { DeviceState, type Clock } from "./devices";

const POLL_MS = 5000;
const TICK_MS = 1000;
// A tap this soon after a button changed from "start" to "turn off" (or back) was aimed at the old text.
const FLIP_GUARD_MS = 1500;

const isRequestFailure = (e: unknown) => e instanceof NetworkError || e instanceof RequestTimeoutError;
// In a hidden tab nobody sees the status: no polling and no re-renders there (resume() reads at once on return).
const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export class Cancelled extends Error {}

interface Offer { on: boolean | null; changedAt: number }

export interface ControllerOptions {
  onMessage: (text: string) => void;
  onUnauthorized: () => void;
  clock?: Clock;
}

export class DeviceController {
  readonly devices: DeviceState;
  ps5Busy = false;
  goveeBusy = false;
  gamingBusy = false;
  /** What a running PS5 action does; null until that is decided. */
  ps5Action: "start" | "rest" | null = null;

  // A status read in progress; a second caller waits for it instead of sending another request.
  private ps5Read: Promise<void> | null = null;
  private goveeRead: Promise<void> | null = null;
  private lastPoll = 0;
  private ps5ReportAt = 0;
  private lifetime = new AbortController();
  private reads = new AbortController(); // status reads, replaced by resume()
  private generation = 0; // results from a stopped run are ignored
  private disposed = true; // until start()
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private readonly clock: Clock;

  constructor(private readonly api: NexusApi, private readonly options: ControllerOptions) {
    this.clock = options.clock ?? Date.now;
    this.devices = new DeviceState(this.clock);
  }

  get controlsBusy(): boolean { return this.ps5Busy || this.goveeBusy || this.gamingBusy; }

  // A start command was accepted but the PS5 has not reported ON yet (display only, max 25 s).
  private ps5StartPendingUntil = 0;
  get ps5StartPending(): boolean {
    if (this.devices.ps5 === true) this.ps5StartPendingUntil = 0;
    return this.clock() < this.ps5StartPendingUntil;
  }

  // When the measured status last changed what each button offers (unknown in between does not matter).
  private readonly offers: Record<"ps5" | "gaming", Offer> = { ps5: { on: null, changedAt: -Infinity }, gaming: { on: null, changedAt: -Infinity } };
  private noteOffer(offer: Offer, on: boolean | null) {
    if (on === null || on === offer.on) return;
    if (offer.on !== null) offer.changedAt = this.clock();
    offer.on = on;
  }
  private refuseJustChanged(offer: Offer): boolean {
    if (this.clock() - offer.changedAt >= FLIP_GUARD_MS) return false;
    this.message("Statusen ändrades precis. Inget kommando skickades.");
    return true;
  }

  // --- React integration (useSyncExternalStore) ---
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.version;
  private emit() {
    const d = this.devices;
    this.noteOffer(this.offers.ps5, d.ps5);
    this.noteOffer(this.offers.gaming, d.allKnown ? d.bothOn : null);
    this.version++;
    this.listeners.forEach((l) => l());
  }

  /** Initial status read, then a 1 s render tick and a status refresh every 5 s. */
  start(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.lifetime = new AbortController();
    this.restartReads();
    void (async () => {
      try {
        while (!this.disposed) {
          await this.delay(TICK_MS);
          // A running command keeps reading by itself; otherwise a hidden page waits for resume().
          if (pageHidden() && !this.controlsBusy) continue;
          if (this.clock() - this.lastPoll >= POLL_MS) {
            this.lastPoll = this.clock();
            await this.refreshDeviceStatus();
          }
          this.emit(); // countdowns and freshness expiry
        }
      } catch { /* stopped */ }
    })();
  }

  /** The app became visible again: drop reads that may have hung while it was away and read now. */
  resume(): void { if (!this.disposed && !pageHidden()) this.restartReads(); }

  private restartReads(): void {
    this.reads.abort();
    this.reads = new AbortController();
    this.generation++;
    this.ps5Read = this.goveeRead = null;
    this.lastPoll = this.clock();
    void this.refreshDeviceStatus();
  }

  /** Stops polling and cancels waits. start() may be called again (React StrictMode). */
  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    this.reads.abort();
    this.ps5StartPendingUntil = 0;
    this.ps5Action = null;
    this.ps5Busy = this.goveeBusy = this.gamingBusy = false;
  }

  // --- Status ---
  refreshDeviceStatus(): Promise<unknown> { return Promise.all([this.refreshPs5Status(), this.refreshGoveeStatus()]); }

  refreshPs5Status(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.ps5Read) {
      const read: Promise<void> = this.readPs5Status().finally(() => { if (this.ps5Read === read) this.ps5Read = null; });
      this.ps5Read = read;
    }
    return this.ps5Read;
  }

  private async readPs5Status(): Promise<void> {
    const gen = this.generation;
    try {
      const requestedAt = this.clock();
      const s = await this.api.getPs5Status(this.reads.signal);
      if (gen !== this.generation) return;
      this.devices.syncClock(s.serverNow, requestedAt);
      this.devices.updateEsp32(s.esp32);
      this.devices.updatePs5(s.on, s.updatedAt);
      this.devices.noteLastKnown("ps5", s.lastKnown);
      this.ps5ReportAt = s.updatedAt ?? 0;
      this.devices.updateCooldown(s.cooldownRemainingMs);
      this.devices.standbyAvailable = s.standbyAvailable;
      // A start that was accepted but still not reported after the waiting time.
      if (this.ps5StartPendingUntil > 0 && requestedAt >= this.ps5StartPendingUntil) {
        this.ps5StartPendingUntil = 0;
        if (this.devices.ps5 !== true) this.unconfirmed("PS5-starten kunde inte bekräftas.");
      }
    } catch (e) {
      if (gen !== this.generation) return;
      this.devices.updatePs5(null, null);
      this.devices.updateEsp32(null);
      this.devices.standbyAvailable = false;
      if (e instanceof UnauthorizedError && !this.disposed) this.options.onUnauthorized();
    } finally {
      if (gen === this.generation) this.emit();
    }
  }

  refreshGoveeStatus(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.goveeRead) {
      const read: Promise<void> = this.readGoveeStatus().finally(() => { if (this.goveeRead === read) this.goveeRead = null; });
      this.goveeRead = read;
    }
    return this.goveeRead;
  }

  private async readGoveeStatus(): Promise<void> {
    const gen = this.generation;
    try {
      const requestedAt = this.clock();
      const s = await this.api.getGoveeStatus(this.reads.signal);
      if (gen !== this.generation) return;
      this.devices.syncClock(s.serverNow, requestedAt);
      this.devices.updateGovee(s.on, s.updatedAt);
      this.devices.noteLastKnown("govee", s.lastKnown);
      this.devices.goveeColor = s.color ?? null;
    } catch (e) {
      if (gen !== this.generation) return;
      this.devices.updateGovee(null, null);
      if (e instanceof UnauthorizedError && !this.disposed) this.options.onUnauthorized();
    } finally {
      if (gen === this.generation) this.emit();
    }
  }

  // --- Govee (ToggleGovee) ---
  async toggleGovee(): Promise<void> {
    if (this.controlsBusy || this.disposed) return;
    const refreshOnly = this.devices.govee === null;
    this.goveeBusy = true;
    this.emit();
    try {
      await this.refreshGoveeStatus();
      if (this.refuseOffline()) return;
      const previousReport = this.devices.goveeUpdatedAt ?? 0;
      const submittedAt = this.devices.serverTime();
      if (refreshOnly || this.devices.govee === null) {
        // Unknown never chooses ON/OFF. Ask the existing firmware to measure.
        if (!(await this.api.requestGoveeStatus())) { this.message("Kan inte läsa lampornas status."); return; }
        for (let attempt = 0; attempt < 12; attempt++) {
          await this.delay(1000);
          await this.refreshGoveeStatus();
          const on = this.devices.govee;
          if (on !== null && this.devices.confirmsGovee(on, previousReport, submittedAt)) return;
        }
        this.unconfirmed("Kan inte läsa lampornas status.");
        return;
      }
      const target = this.devices.govee === false;
      const accepted = target ? await this.api.turnOnGovee() : await this.api.turnOffGovee();
      if (!accepted) { this.message("Kunde inte skicka Govee-kommandot."); return; }
      const confirmed = await this.waitForGovee(target, previousReport, submittedAt);
      if (confirmed) this.message(target ? "Lamporna är tända." : "Lamporna är släckta.");
      else this.unconfirmed("Kunde inte bekräfta ändringen.");
    } catch (e) {
      if (this.disposed || e instanceof Cancelled) return;
      if (e instanceof Esp32OfflineError) this.offline(e);
      else if (e instanceof RequestTimeoutError) this.message("Förfrågan tog för lång tid.");
      else this.message("Kunde inte nå belysningen.");
    } finally {
      this.goveeBusy = false;
      this.emit();
    }
  }

  private async waitForGovee(target: boolean, previousReport: number, submittedAt: number): Promise<boolean> {
    for (let attempt = 0; attempt < 12; attempt++) {
      await this.delay(1000);
      await this.refreshGoveeStatus();
      if (this.devices.confirmsGovee(target, previousReport, submittedAt)) return true;
    }
    return false;
  }

  // --- PS5 (RunPs5Action / StartPlayStation) ---
  /** intent is what the button said when it was pressed. The status is read again first and may only stop
   *  the action, never turn "off" into a start or "start" into Rest Mode. */
  async runPs5Action(intent: "start" | "rest"): Promise<void> {
    if (this.controlsBusy || this.disposed || this.refuseJustChanged(this.offers.ps5)) return;
    this.ps5Busy = true;
    this.emit();
    try {
      await this.refreshPs5Status();
      const d = this.devices;
      if (this.refuseOffline()) return;
      if (d.ps5 === null) { this.message("PS5:ns status är okänd. Inget kommando skickades."); return; }
      if (intent === "rest" && !d.ps5) { this.message("PS5 är redan i viloläge."); return; }
      if (intent === "start" && d.ps5) { this.message("PS5 är redan på."); return; }
      if (d.ps5 === false && d.cooldownSeconds > 0) { this.message(`PS5 kan startas om ${d.cooldownSeconds} s.`); return; }
      if (intent === "rest") {
        if (!d.standbyAvailable) { this.message("PS5 kan inte stängas av just nu."); return; }
        this.ps5Action = "rest";
        this.emit();
        const previousReport = this.ps5ReportAt;
        const submitted = this.devices.serverTime();
        const accepted = await this.api.restPs5();
        const confirmed = accepted && await this.waitForDevices(false, submitted, false, previousReport);
        if (confirmed) this.message("PS5 är i viloläge.");
        else if (!accepted) this.message("Kunde inte skicka kommandot.");
        else this.unconfirmed("Viloläge kunde inte bekräftas.");
      } else {
        this.ps5Action = "start";
        this.emit();
        await this.startPlayStation();
      }
      await this.refreshPs5Status();
    } catch (e) {
      if (this.disposed || e instanceof Cancelled) return;
      if (e instanceof Esp32OfflineError) this.offline(e);
      else this.message("PS5-åtgärden kunde inte bekräftas.");
    } finally {
      this.ps5Busy = false;
      this.ps5Action = null;
      this.emit();
    }
  }

  private async startPlayStation(): Promise<void> {
    try {
      const success = await this.api.startPs5();
      if (success) this.ps5StartPendingUntil = this.clock() + 25_000;
      this.message(success ? "Kommando skickat!" : "Kunde inte skicka kommandot.");
      if (success) {
        await this.delay(1500);
        await this.refreshGoveeStatus();
      }
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      this.message("Kan inte ansluta till NEXUS API.");
    }
  }

  private async waitForDevices(target: boolean, submittedAt: number, includeLights: boolean, previousReport: number): Promise<boolean> {
    for (let attempt = 0; attempt < 25; attempt++) {
      await this.delay(1000);
      if (includeLights) await this.refreshDeviceStatus();
      else await this.refreshPs5Status();
      const d = this.devices;
      if (this.ps5ReportAt > previousReport && d.ps5 === target && this.ps5ReportAt >= submittedAt &&
        (!includeLights || (d.govee === target && (d.goveeUpdatedAt ?? 0) >= submittedAt))) return true;
    }
    return false;
  }

  // --- Gaming Mode (ActivateGamingMode) ---
  /** intent: as for runPs5Action. What is sent still follows the measured state of both devices. */
  async activateGamingMode(intent: "activate" | "deactivate"): Promise<void> {
    if (this.controlsBusy || this.disposed || this.refuseJustChanged(this.offers.gaming)) return;
    this.gamingBusy = true;
    this.emit();
    try {
      await this.refreshDeviceStatus();
      const d = this.devices;
      if (this.refuseOffline()) return;
      if (!d.allKnown) { this.message("Enheterna är inte redo."); return; }
      const deactivate = intent === "deactivate";
      if (deactivate && !d.bothOn) { this.message("Enheternas status har ändrats. Inget kommando skickades."); return; }
      if (!deactivate && d.bothOn) { this.message("Gaming Mode är redan aktivt."); return; }
      const previousReport = this.ps5ReportAt;
      if (deactivate && !d.standbyAvailable) { this.message("PS5 kan inte stängas av just nu."); return; }
      if (!deactivate && d.shouldStartPs5 && d.cooldownSeconds > 0) { this.message(`PS5 kan startas om ${d.cooldownSeconds} s.`); return; }
      const submitted = this.devices.serverTime();
      let ps5Accepted = true, lightsAccepted = true;
      if (deactivate) {
        try { ps5Accepted = await this.api.restPs5(); }
        catch (e) { if (!isRequestFailure(e)) throw e; ps5Accepted = false; }
        try { lightsAccepted = await this.api.turnOffGovee(); }
        catch (e) { if (!(e instanceof Esp32OfflineError)) throw e; lightsAccepted = false; } // PS5 may already be sent
      } else if (d.shouldStartPs5) {
        // START_PS5 already turns on Govee: no duplicate lighting command.
        ps5Accepted = await this.api.startPs5();
      } else if (d.shouldTurnOnGovee) {
        lightsAccepted = await this.api.turnOnGovee();
      }
      const confirmed = ps5Accepted && lightsAccepted && await this.waitForDevices(!deactivate, submitted, true, previousReport);
      if (confirmed) this.message(deactivate ? "Gaming Mode är avstängt." : "Gaming Mode är aktivt.");
      else this.unconfirmed("Kunde inte bekräfta ändringen.");
    } catch (e) {
      if (this.disposed || e instanceof Cancelled) return;
      if (e instanceof Esp32OfflineError) this.offline(e);
      else this.message("Kunde inte bekräfta ändringen.");
    } finally {
      this.gamingBusy = false;
      this.emit();
    }
  }

  // --- Helpers ---
  /** The server refused the command because the ESP32 is not connected. */
  private offline(e: Esp32OfflineError) {
    this.devices.updateEsp32({ connected: false, lastSeenAt: e.lastSeenAt });
    this.message(`${this.devices.esp32OfflineText}. Kommandot skickades inte.`);
  }

  /** Already known to be offline: say so and send nothing. */
  private refuseOffline(): boolean {
    if (!this.devices.esp32Offline) return false;
    this.message(`${this.devices.esp32OfflineText}. Kommandot skickades inte.`);
    return true;
  }

  /** Sent but not confirmed; explains it if the ESP32 was lost meanwhile. */
  private unconfirmed(text: string) {
    this.message(this.devices.esp32Offline ? `${this.devices.esp32OfflineText}. ${text}` : text);
  }

  private message(text: string) { if (!this.disposed) this.options.onMessage(text); }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = this.lifetime.signal;
      if (signal.aborted) { reject(new Cancelled()); return; }
      const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
      const onAbort = () => { clearTimeout(t); reject(new Cancelled()); };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
