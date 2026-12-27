
import { DurableObject } from "cloudflare:workers";

type Ps5Command = {
	id: string;
	type: "START_PS5" | "REST_PS5";
	createdAt: string;
	expiresAt: number;
};

type GoveeCommandType = "GOVEE_ON" | "GOVEE_OFF" | "GOVEE_STATUS";

type GoveeCommand = {
	id: string;
	type: GoveeCommandType;
	createdAt: string;
	expiresAt: number;
};

type LastKnown = { on: boolean; at: number };

type DeviceReport = {
	on: boolean | null;
	updatedAt: number;
	// Only on a report without a power state: the newest report that had one.
	last?: LastKnown;
};

type Color = { r: number; g: number; b: number };

// color: only sent by firmware that reads it from the lamps.
type GoveeStatus = DeviceReport & { color?: Color };

const lastKnown = (report: DeviceReport | undefined): LastKnown | undefined =>
	typeof report?.on === "boolean" ? { on: report.on, at: report.updatedAt } : report?.last;

/** A report as it is stored. A reading without a power state keeps the last one that had it (never as current status). */
function deviceReport(on: boolean | null, updatedAt: number, previous: DeviceReport | undefined): DeviceReport {
	const last = on === null ? lastKnown(previous) : undefined;
	return { on, updatedAt, ...(last && { last }) };
}

function validColor(value: unknown): Color | undefined {
	const { r, g, b } = (value ?? {}) as Color;
	return [r, g, b].every(v => Number.isInteger(v) && v >= 0 && v <= 255) ? { r, g, b } : undefined;
}

// ESP32 reports PS5_CAPABILITIES every five seconds while connected. An open socket that has been
// silent longer than this is treated as lost (for example power loss without a close frame).
const ESP32_SILENT_AFTER = 20_000;

const COMMAND_LIFETIME = 60_000;
// An unanswered command may be sent again by a widget after this long (the web panel waits as long for
// its confirmation). The browser may retry at once: a retry repeats the same command ID, see redeliver().
const RETRY_AFTER = 25_000;

type Esp32Status = {
	connected: boolean;
	lastSeenAt: number | null;
	serverNow: number;
};

const deviceActions = ["ps5_on", "ps5_off", "govee_on", "govee_off"] as const;
type DeviceAction = typeof deviceActions[number];
export function isDeviceAction(action: unknown): action is DeviceAction {
	return deviceActions.some(value => value === action);
}
type WidgetAction = "activate" | "deactivate" | DeviceAction;
const turnsOff = (action: WidgetAction) => action === "deactivate" || action.endsWith("_off");
type WidgetCommandResult = { status: "not_needed" | "queued" | "rejected" | "uncertain"; commandId?: string };
type WidgetGamingResult = {
	httpStatus: number;
	requestId: string;
	action: WidgetAction;
	status: "processing" | "queued" | "partial" | "uncertain" | "rejected";
	error?: string;
	submittedAt: number | null;
	lockUntil: number;
	deduplicateUntil: number;
	commands: { ps5: WidgetCommandResult; govee: WidgetCommandResult };
};

export class Ps5CommandQueue extends DurableObject {
	private widgetRunning = false;

	// Widget-only adapter. Existing enqueue/ACK/replay/alarm paths are unchanged.
	async widgetGamingMode(action: "activate" | "deactivate", requestId: string): Promise<WidgetGamingResult> {
		if (action !== "activate" && action !== "deactivate") throw new Error("INVALID_WIDGET_REQUEST");
		return this.widgetOperation(action, requestId);
	}

	async widgetDeviceControl(action: DeviceAction, requestId: string): Promise<WidgetGamingResult> {
		if (!isDeviceAction(action)) throw new Error("INVALID_WIDGET_REQUEST");
		return this.widgetOperation(action, requestId);
	}

	private async widgetOperation(action: WidgetAction, requestId: string): Promise<WidgetGamingResult> {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId))
			throw new Error("INVALID_WIDGET_REQUEST");
		const now = Date.now();
		const initial: WidgetGamingResult = {
			httpStatus: 202, requestId, action, status: "processing", submittedAt: null,
			lockUntil: now + 60_000, deduplicateUntil: now + 24 * 60 * 60 * 1000,
			commands: { ps5: { status: "not_needed" }, govee: { status: "not_needed" } }
		};
		const reject = (error: string, httpStatus = 409): WidgetGamingResult => ({
			...initial, httpStatus, status: "rejected", error, lockUntil: 0
		});
		// Reserve before any delivery. A crash may leave an uncertain result, but a retry
		// of the same ID must never enqueue again. Bounded ledger; no shared alarm changes.
		const claim = await this.ctx.storage.transaction(async storage => {
			const records = (await storage.get<WidgetGamingResult[]>("widgetGamingOperations") ?? [])
				.filter(record => record.deduplicateUntil > now);
			const previous = records.find(record => record.requestId === requestId);
			if (previous) {
				if (previous.action !== action) return { claimed: false, result: reject("REQUEST_ID_CONFLICT") };
				return { claimed: false, result: previous.status === "processing" && previous.lockUntil <= now
					? { ...previous, status: "uncertain" as const } : previous };
			}
			// A lost command must not block a new attempt in the same direction for its whole lifetime. The
			// state is checked again below and the queue repeats the same command ID, so nothing runs twice.
			const locks = (record: WidgetGamingResult) => record.lockUntil > now &&
				!(turnsOff(record.action) === turnsOff(action) && record.submittedAt !== null && now - record.submittedAt >= RETRY_AFTER);
			if (this.widgetRunning || records.some(locks))
				return { claimed: false, result: reject("WIDGET_BUSY") };
			if (records.length >= 128) return { claimed: false, result: reject("WIDGET_REQUEST_LIMIT", 429) };
			await storage.put("widgetGamingOperations", [...records, initial]);
			return { claimed: true, result: initial };
		});
		if (!claim.claimed) return claim.result;
		this.widgetRunning = true;
		let result = initial;
		let attempted = false;
		try {
			if (isDeviceAction(action)) {
				result = await this.widgetDevice(action, initial, reject, () => { attempted = true; });
			} else {
				const [ps5, govee] = await Promise.all([this.getPs5Status(), this.getGoveeStatus()]);
				const checkedAt = Date.now();
				const fresh = (on: boolean | null, updatedAt: number | null, ttl: number) =>
					typeof on === "boolean" && updatedAt !== null && Number.isSafeInteger(updatedAt) &&
					updatedAt <= checkedAt && checkedAt - updatedAt <= ttl;
				const bothOn = ps5.on === true && govee.on === true;
				if (!fresh(ps5.on, ps5.updatedAt, 15_000) || !fresh(govee.on, govee.updatedAt, 30_000))
					result = reject("STATUS_UNKNOWN");
				else if ((action === "deactivate") !== bothOn) result = reject("STATE_CHANGED");
				else if (bothOn && !ps5.standbyAvailable) result = reject("PS5_STANDBY_UNAVAILABLE");
				else if (!bothOn && ps5.on === false && ps5.cooldownRemainingMs > 0) result = reject("PS5_COOLDOWN");
				else if (!(await this.getEsp32Status()).connected) result = reject("ESP32_OFFLINE");
				else {
					result = { ...initial, submittedAt: Date.now() };
					const submit = async (operation: () => Promise<{ id: string }>): Promise<WidgetCommandResult> => {
						attempted = true;
						try { return { status: "queued", commandId: (await operation()).id }; }
						catch (error) {
							// Other enqueue failures may occur AFTER persistence/broadcast. Never retry here.
							return { status: error instanceof Error &&
								(error.message === "PS5_COOLDOWN" || error.message === "PS5_STANDBY_UNAVAILABLE")
								? "rejected" : "uncertain" };
						}
					};
					if (bothOn) {
						result.commands.ps5 = await submit(() => this.enqueueRest());
						// Match Home: attempt lighting OFF even when the PS5 request fails.
						result.commands.govee = await submit(() => this.enqueueGovee("GOVEE_OFF"));
					} else if (ps5.on === false) {
						// START_PS5 already switches Govee on in the existing firmware.
						result.commands.ps5 = await submit(() => this.enqueue());
					} else {
						result.commands.govee = await submit(() => this.enqueueGovee("GOVEE_ON"));
					}
					const commands = Object.values(result.commands).filter(command => command.status !== "not_needed");
					result.status = commands.every(command => command.status === "queued") ? "queued"
						: commands.some(command => command.status === "queued") ? "partial"
						: commands.every(command => command.status === "rejected") ? "rejected" : "uncertain";
					if (result.status === "rejected") result.httpStatus = 409;
					// Keep widget operations apart until all commands' 60-second lifetimes have elapsed.
					result.lockUntil = Date.now() + 60_000;
				}
			}
		} catch {
			result = { ...result, httpStatus: 503, status: attempted ? "uncertain" : "rejected",
				error: "WIDGET_OPERATION_UNAVAILABLE", lockUntil: attempted ? Date.now() + 60_000 : 0 };
		}
		try {
			await this.ctx.storage.transaction(async storage => {
				const records = await storage.get<WidgetGamingResult[]>("widgetGamingOperations") ?? [];
				await storage.put("widgetGamingOperations", records.map(record => record.requestId === requestId ? result : record));
			});
		} finally { this.widgetRunning = false; }
		// These are submission results only. GET telemetry must independently confirm power.
		return result;
	}

	private async widgetDevice(action: DeviceAction, initial: WidgetGamingResult,
		reject: (reason: string) => WidgetGamingResult, markAttempt: () => void): Promise<WidgetGamingResult> {
		const device = action.startsWith("ps5_") ? "ps5" : "govee";
		const desired = action.endsWith("_on");
		const ps5 = device === "ps5" ? await this.getPs5Status() : null;
		const current = ps5 ?? await this.getGoveeStatus();
		if (typeof current.on !== "boolean") return reject("STATUS_UNKNOWN");
		if (current.on === desired) return reject("STATE_CHANGED");
		if (ps5 && !desired && !ps5.standbyAvailable) return reject("PS5_STANDBY_UNAVAILABLE");
		if (ps5 && desired && ps5.cooldownRemainingMs > 0) return reject("PS5_COOLDOWN");
		if (!(await this.getEsp32Status()).connected) return reject("ESP32_OFFLINE");
		markAttempt();
		try {
			const command = device === "govee" ? await this.enqueueGovee(desired ? "GOVEE_ON" : "GOVEE_OFF", true)
				: desired ? await this.enqueue(true) : await this.enqueueRest(true);
			return { ...initial, status: "queued", submittedAt: Date.now(), lockUntil: command.expiresAt,
				commands: { ...initial.commands, [device]: { status: "queued", commandId: command.id } } };
		} catch (error) {
			if (error instanceof Error &&
				["PS5_COOLDOWN", "PS5_STANDBY_UNAVAILABLE", "DEVICE_COMMAND_PENDING"].includes(error.message))
				return reject(error.message);
			throw error;
		}
	}

	async enqueue(requireIdle = false): Promise<Ps5Command> {
		if ((await this.getPs5Status()).cooldownRemainingMs > 0) throw new Error("PS5_COOLDOWN");
		return this.enqueuePs5("START_PS5", requireIdle);
	}

	async enqueueRest(requireIdle = false): Promise<Ps5Command> {
		return this.enqueuePs5("REST_PS5", requireIdle);
	}

	private async enqueuePs5(type: Ps5Command["type"], requireIdle = false): Promise<Ps5Command> {
		const command = await this.ctx.storage.transaction(async storage => {
			const until = await storage.get<number>("ps5CooldownUntil") ?? 0;
			if (type === "START_PS5" && until > Date.now()) throw new Error("PS5_COOLDOWN");
			if (type === "REST_PS5" && !(await this.canRest(storage)))
				throw new Error("PS5_STANDBY_UNAVAILABLE");
			// One slot: the latest request replaces an opposite one, which can then never be replayed.
			const next = this.redeliver(await storage.get<Ps5Command>("pending"), type, requireIdle);
			await storage.put("pending", next);
			return next;
		});
		await this.ctx.storage.setAlarm(command.expiresAt);
		this.broadcast("PS5_COMMAND", command);
		return command;
	}

	// Ny separat kommandokö för Govee
	async enqueueGovee(type: GoveeCommandType, requireIdle = false): Promise<GoveeCommand> {
		const command = await this.ctx.storage.transaction(async storage => {
			const pending = await storage.list<GoveeCommand>({ prefix: "govee:" });
			let same: GoveeCommand | undefined;
			if (type !== "GOVEE_STATUS") {
				for (const [key, item] of pending) {
					if (item.type === "GOVEE_STATUS") continue;
					if (item.type === type) { same = item; continue; }
					if (requireIdle && item.expiresAt > Date.now()) throw new Error("DEVICE_COMMAND_PENDING");
					// Replay has no order: an old ON must not come back after this OFF (or the reverse).
					await storage.delete(key);
				}
			}
			const next = this.redeliver(same, type, requireIdle);
			await storage.put(`govee:${next.id}`, next);
			return next;
		});
		this.broadcast("GOVEE_COMMAND", command);
		return command;
	}

	// The command to send for a request. If the same command is still unanswered it is sent again with the
	// SAME ID and a new lifetime: the firmware answers an ID it has already handled without running it again,
	// so a retry is safe whether the command or only its acknowledgement was lost.
	private redeliver<T extends Ps5Command | GoveeCommand>(pending: T | undefined, type: T["type"], requireIdle: boolean): T {
		const now = Date.now();
		const live = pending && pending.expiresAt > now ? pending : undefined;
		const submittedAt = (live?.expiresAt ?? 0) - COMMAND_LIFETIME;
		if (live && requireIdle && (live.type !== type || now - submittedAt < RETRY_AFTER))
			throw new Error("DEVICE_COMMAND_PENDING");
		const expiresAt = now + COMMAND_LIFETIME;
		return live?.type === type ? { ...live, expiresAt }
			: { id: crypto.randomUUID(), type, createdAt: new Date(now).toISOString(), expiresAt } as T;
	}

	// The command is already stored. A dead connection must not stop it from reaching a live one.
	private broadcast(event: "PS5_COMMAND" | "GOVEE_COMMAND", command: Ps5Command | GoveeCommand): void {
		for (const socket of this.ctx.getWebSockets()) {
			try { socket.send(JSON.stringify({ event, command })); }
			catch { /* closing socket: replayed when the ESP32 reconnects */ }
		}
	}

	private async canRest(storage: DurableObjectTransaction) {
		const status = await this.readPs5Status(storage);
		return status.on === true && status.state === "RUNNING" && status.standbyAvailable;
	}

	async getPs5Status() {
		return this.readPs5Status(this.ctx.storage);
	}

	private async readPs5Status(storage: DurableObjectTransaction | DurableObjectStorage) {
		const now = Date.now();
		const status = await storage.get<GoveeStatus & { state?: string }>("ps5Status");
		const until = await storage.get<number>("ps5CooldownUntil") ?? 0;
		const capability = await storage.get<{ available: boolean; updatedAt: number }>("ps5Capability");
		const fresh = status && now - status.updatedAt >= 0 && now - status.updatedAt <= 15_000;
		return {
			on: fresh ? status.on : null,
			state: fresh ? status.state ?? (status.on === true ? "RUNNING" : status.on === false ? "REST_MODE" : "UNKNOWN") : "UNKNOWN",
			updatedAt: status?.updatedAt ?? null,
			serverNow: now,
			cooldownUntil: until,
			cooldownRemainingMs: Math.max(0, until - now),
			standbyAvailable: !!(capability?.available === true && capability.updatedAt <= now && now - capability.updatedAt <= 15_000)
		};
	}

	// Read only: is the ESP32 connected, and when was it last heard from? Derived from its socket and the
	// report times already stored by webSocketMessage, so it adds no storage writes.
	async getEsp32Status(): Promise<Esp32Status> {
		const now = Date.now();
		const stored = await this.ctx.storage.get<{ updatedAt: number }>(["ps5Capability", "ps5Status", "goveeStatus"]);
		let lastSeenAt: number | null = null;
		const seen = (at: unknown) => {
			if (typeof at === "number" && at <= now && at > (lastSeenAt ?? 0)) lastSeenAt = at;
		};
		for (const report of stored.values()) seen(report.updatedAt);
		const open = this.ctx.getWebSockets().filter(socket => socket.readyState === WebSocket.READY_STATE_OPEN);
		// A new connection counts as heard from before its first report arrives.
		for (const socket of open) seen((socket.deserializeAttachment() as { connectedAt?: number } | null)?.connectedAt);
		return {
			connected: open.length > 0 && lastSeenAt !== null && now - lastSeenAt <= ESP32_SILENT_AFTER,
			lastSeenAt,
			serverNow: now
		};
	}

	// Senast rapporterade Govee-status
	async getGoveeStatus(): Promise<{
		on: boolean | null;
		updatedAt: number | null;
	}> {
		const status = await this.ctx.storage.get<GoveeStatus>("goveeStatus");

		if (!status || Date.now() - status.updatedAt < 0 || Date.now() - status.updatedAt > 30_000) {
			return { on: null, updatedAt: status?.updatedAt ?? null };
		}

		return { on: status.on, updatedAt: status.updatedAt };
	}

	// For display only ("last known: on, 2 minutes ago"). Never a current status: every decision uses the
	// status methods above, which are unknown when the report is old.
	async getLastKnown(): Promise<{ ps5: LastKnown | null; govee: LastKnown | null; goveeColor: Color | null }> {
		const [ps5, govee] = await Promise.all([
			this.ctx.storage.get<DeviceReport>("ps5Status"), this.ctx.storage.get<GoveeStatus>("goveeStatus")
		]);
		return { ps5: lastKnown(ps5) ?? null, govee: lastKnown(govee) ?? null, goveeColor: govee?.color ?? null };
	}

	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("WebSocket required", { status: 426 });
		}

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);

		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ connectedAt: Date.now() });

		// Befintlig PS5-återanslutning
		const pending =
			await this.ctx.storage.get<Ps5Command>("pending");

		if (pending?.type === "REST_PS5") {
			const replay = await this.ctx.storage.transaction(async storage => {
				const current = await storage.get<Ps5Command>("pending");
				if (current?.id !== pending.id) return false;
				if (Date.now() < current.expiresAt && await this.canRest(storage)) return true;
				await storage.delete("pending");
				return false;
			});
			if (replay) server.send(JSON.stringify({ event: "PS5_COMMAND", command: pending }));
		} else if (pending) {
			if (Date.now() <= pending.expiresAt &&
				(pending.type !== "START_PS5" || (await this.getPs5Status()).cooldownRemainingMs === 0)) {
				server.send(JSON.stringify({
					event: "PS5_COMMAND",
					command: pending
				}));
			} else {
				await this.ctx.storage.delete("pending");
			}
		}

		// Skicka väntande Govee-kommandon vid återanslutning
		const goveeCommands =
			await this.ctx.storage.list<GoveeCommand>({
				prefix: "govee:"
			});

		for (const [key, command] of goveeCommands) {
			if (Date.now() <= command.expiresAt) {
				server.send(JSON.stringify({
					event: "GOVEE_COMMAND",
					command
				}));
			} else {
				await this.ctx.storage.delete(key);
			}
		}

		return new Response(null, {
			status: 101,
			webSocket: client
		});
	}

	async webSocketMessage(
		socket: WebSocket,
		message: string | ArrayBuffer
	): Promise<void> {
		if (typeof message !== "string") return;

		let data: {
			event?: string;
			commandId?: string;
			on?: boolean | null;
			state?: string;
			standbyAvailable?: boolean;
			sent?: boolean;
			color?: unknown;
		};

		try {
			data = JSON.parse(message);
		} catch {
			return;
		}

		if (!data || typeof data !== "object" || Array.isArray(data)) return;

		if (data.event === "PS5_CAPABILITIES" && typeof data.standbyAvailable === "boolean") {
			await this.ctx.storage.put("ps5Capability", { available: data.standbyAvailable, updatedAt: Date.now() });
			return;
		}
		if (data.event === "PS5_STATUS" && (typeof data.on === "boolean" || data.on === null)) {
			const expected = data.on === true ? "RUNNING" : data.on === false ? "REST_MODE" : "UNKNOWN";
			if (data.state !== undefined && data.state !== expected) return;
			const now = Date.now();
			// Separate transition marker survives UNKNOWN gaps. Repeated REST reports
			// must never extend the countdown; the first confirmed REST also protects boot.
			await this.ctx.storage.transaction(async storage => {
				const previous = await storage.get<string>("ps5LastKnownState");
				if (expected === "REST_MODE" && previous !== "REST_MODE") {
					await storage.put("ps5CooldownUntil", now + 20_000);
					const pending = await storage.get<Ps5Command>("pending");
					if (pending) await storage.delete("pending");
				}
				// The PS5 is on: a start still waiting has nothing left to do, and must not be replayed later
				// (it would also turn on the lights).
				if (expected === "RUNNING" && (await storage.get<Ps5Command>("pending"))?.type === "START_PS5")
					await storage.delete("pending");
				if (expected !== "UNKNOWN") await storage.put("ps5LastKnownState", expected);
				await storage.put("ps5Status", {
					...deviceReport(data.on ?? null, now, await storage.get<DeviceReport>("ps5Status")), state: expected
				});
			});
			return;
		}

		if (data.event === "PS5_REST_RESULT" && typeof data.commandId === "string") {
			if (typeof data.sent !== "boolean") return;
			await this.ctx.storage.transaction(async storage => {
				const pending = await storage.get<Ps5Command>("pending");
				if (pending?.type === "REST_PS5" && pending.id === data.commandId)
					await storage.delete("pending");
			});
			// No power/cooldown changes: only discovery establishes REST_MODE.
			return;
		}

		// Befintlig PS5 ACK
		if (data.event === "ACK" && data.commandId) {
			const pending =
				await this.ctx.storage.get<Ps5Command>("pending");

			if (pending?.id !== data.commandId) {
				return;
			}

			await this.ctx.storage.delete("pending");

			socket.send(JSON.stringify({
				event: "ACK_RECEIVED",
				commandId: data.commandId
			}));

			return;
		}

		// Bekräftelse på Govee-kommando
		if (data.event === "GOVEE_ACK" && data.commandId) {
			await this.ctx.storage.delete(`govee:${data.commandId}`);
			return;
		}

		// Verklig status rapporterad av ESP32
		if (data.event === "GOVEE_STATUS" &&
			(typeof data.on === "boolean" || data.on === null)) {
			const previous = await this.ctx.storage.get<GoveeStatus>("goveeStatus");
			const color = validColor(data.color) ?? previous?.color;
			await this.ctx.storage.put("goveeStatus", {
				...deviceReport(data.on, Date.now(), previous), ...(color && { color })
			} satisfies GoveeStatus);
		}
	}

	async alarm(): Promise<void> {
		const pending =
			await this.ctx.storage.get<Ps5Command>("pending");

		if (pending && Date.now() >= pending.expiresAt) {
			await this.ctx.storage.delete("pending");
		}

		// Rensa gamla Govee-kommandon
		const goveeCommands =
			await this.ctx.storage.list<GoveeCommand>({
				prefix: "govee:"
			});

		for (const [key, command] of goveeCommands) {
			if (Date.now() >= command.expiresAt) {
				await this.ctx.storage.delete(key);
			}
		}
	}
}
