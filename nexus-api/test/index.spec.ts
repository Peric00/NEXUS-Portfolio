import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("GET /api/health", () => {
	const url = "https://nexus.example/api/health";
	const expectedHealth = {
		application: "NEXUS",
		status: "online",
		service: "nexus-api"
	};

	it("returns the API status when called directly", async () => {
		const workerEnv = env as unknown as Parameters<typeof worker.fetch>[1];
		const response = await worker.fetch(new Request(url), workerEnv);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(expectedHealth);
	});

	it("returns the API status through the Worker runtime", async () => {
		const response = await SELF.fetch(url);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(expectedHealth);
	});
});
