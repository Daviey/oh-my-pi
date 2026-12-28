import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import {
	classifyCopilotIntent,
	ensureCopilotAutoSession,
	resetCopilotAutoSessionCacheForTesting,
	type CopilotAutoSession,
} from "../src/wire/copilot-auto";

const BASE = "https://api.githubcopilot.com";
let now = 1_800_000_000_000;

function session(seconds = 3600, overrides: Record<string, unknown> = {}) {
	return Response.json({
		session_token: `jwt-${now}`,
		expires_at: now / 1000 + seconds,
		selected_model: "gpt-live",
		available_models: ["gpt-live", "claude-live"],
		discounted_costs: { "gpt-live": 0.1 },
		...overrides,
	});
}

beforeEach(() => {
	resetCopilotAutoSessionCacheForTesting();
	vi.useFakeTimers();
	setSystemTime(now);
});

afterEach(() => {
	vi.useRealTimers();
	resetCopilotAutoSessionCacheForTesting();
});

describe("Copilot Auto session cache", () => {
	it("never serves an expired or near-expiry cached JWT", async () => {
		let mints = 0;
		const fetch = Object.assign(
			async () => {
				mints++;
				return session(mints === 1 ? 4 : 3600);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const first = await ensureCopilotAutoSession("user-a", BASE, fetch);
		expect(first?.sessionToken).toBeDefined();
		setSystemTime((now += 3000));
		const fresh = await ensureCopilotAutoSession("user-a", BASE, fetch);
		expect(mints).toBe(2);
		expect(fresh?.sessionToken).not.toBe(first?.sessionToken);
	});

	it("keeps expiry and negative backoff per access token and endpoint", async () => {
		let denied = 0;
		const fetch = Object.assign(
			async (input: string | URL | Request) => {
				const url = String(input);
				if (url.includes("other.example")) return session();
				denied++;
				return Response.json({ error: "denied" }, { status: 401 });
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		await expect(ensureCopilotAutoSession("user-a", BASE, fetch)).rejects.toMatchObject({ status: 401 });
		expect(await ensureCopilotAutoSession("user-a", BASE, fetch)).toBeNull();
		expect(denied).toBe(1);
		expect(await ensureCopilotAutoSession("user-a", `${BASE}/`, fetch)).toBeNull();
		expect(denied).toBe(1);
		await expect(ensureCopilotAutoSession("user-b", BASE, fetch)).rejects.toMatchObject({ status: 401 });
		expect(await ensureCopilotAutoSession("user-b", BASE, fetch)).toBeNull();
		expect(await ensureCopilotAutoSession("user-a", "https://other.example", fetch)).not.toBeNull();
		expect(denied).toBe(2);
		setSystemTime((now += 31_000));
		await expect(ensureCopilotAutoSession("user-a", BASE, fetch)).rejects.toMatchObject({ status: 401 });
		expect(denied).toBe(3);
	});

	it("bounds live cache entries with LRU eviction", async () => {
		let mints = 0;
		const fetch = Object.assign(
			async () => {
				mints++;
				return session();
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		for (let key = 0; key < 32; key++) await ensureCopilotAutoSession(`key-${key}`, BASE, fetch);
		await ensureCopilotAutoSession("key-0", BASE, fetch);
		await ensureCopilotAutoSession("key-32", BASE, fetch);
		expect(mints).toBe(33);
		await ensureCopilotAutoSession("key-0", BASE, fetch);
		expect(mints).toBe(33);
	});

	it("lets one caller abandon shared minting without aborting another", async () => {
		let complete: ((response: Response) => void) | undefined;
		let fetchSignal: AbortSignal | null | undefined;
		const fetch = Object.assign(
			(_input: string | URL | Request, init?: RequestInit) => {
				fetchSignal = init?.signal;
				return new Promise<Response>(resolve => {
					complete = resolve;
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const owner = ensureCopilotAutoSession("shared", BASE, fetch);
		const controller = new AbortController();
		const abandoned = ensureCopilotAutoSession("shared", BASE, fetch, controller.signal);
		controller.abort();
		await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
		expect(fetchSignal?.aborted).toBe(false);
		complete?.(session());
		expect(await owner).toMatchObject({ selectedModel: "gpt-live" });
	});

	it("aborts and bounds each intent hop without caching a router failure", async () => {
		const active: CopilotAutoSession = {
			sessionToken: "valid",
			expiresAt: now + 60_000,
			selectedModel: "gpt-live",
			availableModels: ["gpt-live", "claude-live"],
			discountedCosts: {},
		};
		let calls = 0;
		let signal: AbortSignal | null | undefined;
		const fetch = Object.assign(
			(_input: string | URL | Request, init?: RequestInit) => {
				calls++;
				signal = init?.signal;
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const pending = classifyCopilotIntent("shared", active, "route this", BASE, fetch);
		vi.advanceTimersByTime(2501);
		expect(await pending).toBeNull();
		expect(signal?.aborted).toBe(true);
		expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
		const controller = new AbortController();
		const callerPending = classifyCopilotIntent("shared", active, "route this", BASE, fetch, controller.signal);
		controller.abort();
		await expect(callerPending).rejects.toMatchObject({ name: "AbortError" });
		expect(calls).toBe(2);
	});
});
