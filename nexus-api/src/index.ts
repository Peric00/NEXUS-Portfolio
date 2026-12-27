import { isDeviceAction } from "./Ps5CommandQueue";

import { Ps5CommandQueue } from "./Ps5CommandQueue";

export { Ps5CommandQueue };

interface Env {
	PS5_COMMANDS: DurableObjectNamespace<Ps5CommandQueue>;
	ESP32_TOKEN: string;
	SESSION_SECRET: string;
	PASSWORD_SALT: string;
	PASSWORD_HASH: string;
	WIDGET_STATUS_TOKEN?: string;
	WIDGET_CONTROL_TOKEN?: string;
}

const encoder = new TextEncoder();
const SESSION_DURATION = 7 * 24 * 60 * 60;

function json(data: unknown, status = 200): Response {
	return Response.json(data, {
		status,
		headers: {
			"Cache-Control": "no-store"
		}
	});
}

function hexToBytes(hex: string): Uint8Array {
	if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) {
		throw new Error("Invalid hexadecimal value");
	}

	return Uint8Array.from(
		hex.match(/.{2}/g)!.map((value) => parseInt(value, 16))
	);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;

	let difference = 0;

	for (let i = 0; i < a.length; i++) {
		difference |= a[i] ^ b[i];
	}

	return difference === 0;
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";

	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}

	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

async function createSignature(
	payload: string,
	secret: string
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);

	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(payload)
	);

	return toBase64Url(new Uint8Array(signature));
}

async function verifyPassword(
	password: string,
	env: Env
): Promise<boolean> {
	// Samma scrypt-inställningar som lösenordsgeneratorn.
	const { scrypt } = await import("@noble/hashes/scrypt.js");

	const salt = hexToBytes(env.PASSWORD_SALT);
	const expected = hexToBytes(env.PASSWORD_HASH);

	const actual = scrypt(
		encoder.encode(password),
		salt,
		{
			N: 16384,
			r: 8,
			p: 1,
			dkLen: 64
		}
	);

	return constantTimeEqual(actual, expected);
}

async function createSession(env: Env): Promise<string> {
	const expiresAt = Math.floor(Date.now() / 1000) + SESSION_DURATION;

	const payload = `${expiresAt}.${crypto.randomUUID()}`;
	const signature = await createSignature(payload, env.SESSION_SECRET);

	return `${payload}.${signature}`;
}

async function isAuthenticated(
	request: Request,
	env: Env
): Promise<boolean> {
	const cookieHeader = request.headers.get("Cookie") ?? "";

	const session = cookieHeader
		.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith("nexus_session="))
		?.slice("nexus_session=".length);

	if (!session) return false;

	const parts = session.split(".");

	if (parts.length !== 3) return false;

	const [expiresAtText, sessionId, signature] = parts;
	const expiresAt = Number(expiresAtText);

	if (!Number.isSafeInteger(expiresAt) ||
		expiresAt <= Math.floor(Date.now() / 1000) ||
		!/^[0-9a-f-]{36}$/i.test(sessionId)) {
		return false;
	}

	const payload = `${expiresAtText}.${sessionId}`;
	const expected = await createSignature(payload, env.SESSION_SECRET);

	return constantTimeEqual(
		encoder.encode(signature),
		encoder.encode(expected)
	);
}

// This credential is accepted only by GET /api/widget/status, never by session auth.
async function isWidgetAuthenticated(request: Request, env: Env): Promise<boolean> {
	const expected = env.WIDGET_STATUS_TOKEN;
	// Require a bounded, header-safe secret; missing or malformed configuration fails closed.
	if (typeof expected !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(expected)) return false;
	const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.get("Authorization") ?? "");
	if (!match) return false;

	// Compare fixed-size digests so the comparison does not reveal the secret's length.
	const [actualHash, expectedHash] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(match[1])),
		crypto.subtle.digest("SHA-256", encoder.encode(expected))
	]);
	return constantTimeEqual(new Uint8Array(actualHash), new Uint8Array(expectedHash));
}

// Deliberately separate from both widget reading and browser/device authentication.
async function isWidgetControlAuthenticated(request: Request, env: Env): Promise<boolean> {
	const expected = env.WIDGET_CONTROL_TOKEN;
	if (typeof expected !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(expected) ||
		expected === env.WIDGET_STATUS_TOKEN || expected === env.ESP32_TOKEN || expected === env.SESSION_SECRET) return false;
	const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.get("Authorization") ?? "");
	if (!match) return false;
	const [actualHash, expectedHash] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(match[1])),
		crypto.subtle.digest("SHA-256", encoder.encode(expected))
	]);
	return constantTimeEqual(new Uint8Array(actualHash), new Uint8Array(expectedHash));
}

function sessionCookie(token: string): string {
	return `nexus_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_DURATION}`;
}

function clearSessionCookie(): string {
	return "nexus_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0";
}

function validOrigin(request: Request): boolean {
	const origin = request.headers.get("Origin");

	if (!origin) return false;

	return origin === new URL(request.url).origin;
}

// A command must not be reported as accepted when no ESP32 can receive it. Nothing is queued in that
// case, so a command the user was told had failed can never run later.
async function rejectIfEsp32Offline(queue: DurableObjectStub<Ps5CommandQueue>): Promise<Response | null> {
	const esp32 = await queue.getEsp32Status();
	return esp32.connected ? null : json({ error: "ESP32_OFFLINE", esp32 }, 503);
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// API-status
		if (request.method === "GET" && url.pathname === "/api/health") {
			return json({
				application: "NEXUS",
				status: "online",
				service: "nexus-api"
			});
		}

		// Read stored telemetry only. No enqueue, refresh or device communication.
		if (request.method === "GET" && url.pathname === "/api/widget/status") {
			if (!(await isWidgetAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const [ps5Status, goveeStatus] = await Promise.all([
				queue.getPs5Status(), queue.getGoveeStatus()
			]);
			const serverNow = Date.now();
			// Recheck at response time: a report can expire while the other read is pending.
			const freshOn = (on: boolean | null, updatedAt: number | null, ttl: number): boolean | null =>
				typeof on === "boolean" && updatedAt !== null && Number.isSafeInteger(updatedAt) &&
				updatedAt <= serverNow && serverNow - updatedAt <= ttl ? on : null;
			const ps5 = { on: freshOn(ps5Status.on, ps5Status.updatedAt, 15_000), updatedAt: ps5Status.updatedAt };
			const govee = { on: freshOn(goveeStatus.on, goveeStatus.updatedAt, 30_000), updatedAt: goveeStatus.updatedAt };
			const gamingActive = ps5.on === null || govee.on === null ? null : ps5.on && govee.on;
			return json({
				ps5,
				govee,
				gamingActive,
				buttonText: gamingActive === null ? "Status okänd" : gamingActive ? "Stäng av Gaming Mode" : "Aktivera Gaming Mode",
				serverNow,
				// Unix milliseconds; null means no currently valid combined status.
				validUntil: gamingActive === null ? null : Math.min(ps5.updatedAt! + 15_000, govee.updatedAt! + 30_000)
			});
		}

		// Native Shortcuts need no browser Origin. An explicitly foreign Origin is still denied.
		const individualWidget = url.pathname === "/api/widget/device";
		if (request.method === "POST" && (individualWidget || url.pathname === "/api/widget/gaming-mode")) {
			if (!(await isWidgetControlAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
			if (request.headers.has("Origin") && !validOrigin(request)) return json({ error: "Forbidden origin" }, 403);
			if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
				return json({ error: "Expected JSON" }, 415);
			let body: unknown;
			try {
				// Bound the actual stream, not just the caller-supplied Content-Length.
				const reader = request.body?.getReader();
				const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
				let text = "", size = 0;
				if (!reader) return json({ error: "Invalid request" }, 400);
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						size += value.byteLength;
						if (size > 1024) {
							await reader.cancel();
							return json({ error: "Request too large" }, 413);
						}
						text += decoder.decode(value, { stream: true });
					}
					body = JSON.parse(text + decoder.decode());
				} finally { reader.releaseLock(); }
			} catch { return json({ error: "Invalid request" }, 400); }
			if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid request" }, 400);
			const { action, requestId } = body as Record<string, unknown>;
			if (Object.keys(body).length !== 2 || typeof requestId !== "string" ||
				!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))
				return json({ error: "Invalid request" }, 400);
			const id = requestId.toLowerCase();
			try {
				const lookup = () => env.PS5_COMMANDS.getByName("my-ps5");
				const result = individualWidget
					? isDeviceAction(action) && await lookup().widgetDeviceControl(action, id)
					: (action === "activate" || action === "deactivate") && await lookup().widgetGamingMode(action, id);
				if (!result) return json({ error: "Invalid request" }, 400);
				const { httpStatus, ...response } = result;
				return json(response, httpStatus);
			} catch {
				// Delivery may already have begun. Only retry with the SAME requestId.
				return json({ error: "WIDGET_OPERATION_UNAVAILABLE", status: "uncertain", requestId }, 503);
			}
		}

		// ESP32 ansluter med sin separata hemliga token
		if (request.method === "GET" && url.pathname === "/api/esp32/connect") {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return json({ error: "WebSocket upgrade required" }, 426);
			}

			const authorization = request.headers.get("Authorization");

			if (!env.ESP32_TOKEN ||
				authorization !== `Bearer ${env.ESP32_TOKEN}`) {
				return json({ error: "Unauthorized" }, 401);
			}

			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			return queue.fetch(request);
		}

		// Alla ändringar via webbläsaren kräver samma origin
		if (request.method === "POST" && !validOrigin(request)) {
			return json({ error: "Forbidden origin" }, 403);
		}

		// Logga in
		if (request.method === "POST" && url.pathname === "/api/auth/login") {
			let body: { password?: unknown };

			try {
				body = await request.json();
			} catch {
				return json({ error: "Invalid request" }, 400);
			}

			if (typeof body.password !== "string" ||
				body.password.length === 0 ||
				body.password.length > 256) {
				return json({ error: "Invalid credentials" }, 401);
			}

			const valid = await verifyPassword(body.password, env);

			if (!valid) {
				return json({ error: "Invalid credentials" }, 401);
			}

			const token = await createSession(env);

			const response = json({ success: true });

			response.headers.set("Set-Cookie", sessionCookie(token));

			return response;
		}

		// Kontrollera inloggning
		if (request.method === "GET" && url.pathname === "/api/auth/me") {
			const authenticated = await isAuthenticated(request, env);

			return json({ authenticated });
		}

		// Logga ut
		if (request.method === "POST" && url.pathname === "/api/auth/logout") {
			const response = json({ success: true });

			response.headers.set("Set-Cookie", clearSessionCookie());

			return response;
		}

		// Starta PS5 – kräver inloggning
		if (request.method === "POST" && url.pathname === "/api/ps5/start") {
			if (!(await isAuthenticated(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const offline = await rejectIfEsp32Offline(queue);
			if (offline) return offline;
			let command;
			try { command = await queue.enqueue(); }
			catch (error) {
				if (error instanceof Error && error.message.includes("PS5_COOLDOWN"))
					return json({ error: "PS5_COOLDOWN", ...await queue.getPs5Status() }, 409);
				throw error;
			}

			return json({
				success: true,
				message: "PS5 start command queued",
				command
			});
		}

		// Tänd Govee blått – kräver inloggning
		if (request.method === "POST" && url.pathname === "/api/govee/on") {
			if (!(await isAuthenticated(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const offline = await rejectIfEsp32Offline(queue);
			if (offline) return offline;
			const command = await queue.enqueueGovee("GOVEE_ON");

			return json({
				success: true,
				message: "Govee on command queued",
				command
			});
		}

		// Släck Govee – kräver inloggning
		if (request.method === "POST" && url.pathname === "/api/govee/off") {
			if (!(await isAuthenticated(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const offline = await rejectIfEsp32Offline(queue);
			if (offline) return offline;
			const command = await queue.enqueueGovee("GOVEE_OFF");

			return json({
				success: true,
				message: "Govee off command queued",
				command
			});
		}

		if (request.method === "POST" && url.pathname === "/api/ps5/rest") {
			if (!(await isAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const offline = await rejectIfEsp32Offline(queue);
			if (offline) return offline;
			try { return json({ success: true, command: await queue.enqueueRest() }); }
			catch (error) {
				if (error instanceof Error && error.message.includes("PS5_STANDBY_UNAVAILABLE"))
					return json({ error: "PS5_STANDBY_UNAVAILABLE" }, 409);
				throw error;
			}
		}

		// Explicit read request; GET /status remains read-only cached telemetry.
		if (request.method === "POST" && url.pathname === "/api/govee/refresh") {
			if (!(await isAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const offline = await rejectIfEsp32Offline(queue);
			if (offline) return offline;
			return json({ success: true, command: await queue.enqueueGovee("GOVEE_STATUS") });
		}

		// Optional PS5 telemetry; never infer power state from a startup ACK.
		if (request.method === "GET" && url.pathname === "/api/ps5/status") {
			if (!(await isAuthenticated(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}
			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const [status, esp32, last] = await Promise.all([queue.getPs5Status(), queue.getEsp32Status(), queue.getLastKnown()]);
			return json({ ...status, lastKnown: last.ps5, esp32 });
		}

		// Läs Govees senast rapporterade status – kräver inloggning
		if (request.method === "GET" && url.pathname === "/api/govee/status") {
			if (!(await isAuthenticated(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			const queue = env.PS5_COMMANDS.getByName("my-ps5");
			const [status, last] = await Promise.all([queue.getGoveeStatus(), queue.getLastKnown()]);

			return json({ ...status, lastKnown: last.govee, color: last.goveeColor, serverNow: Date.now() });
		}


		return json({ error: "Endpoint not found" }, 404);
	}
} satisfies ExportedHandler<Env>;
