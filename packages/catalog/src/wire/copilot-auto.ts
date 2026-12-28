/**
 * GitHub Copilot "auto model selection" session/intent protocol.
 *
 * 1. POST /models/session mints the JWT which unlocks a gated pool model.
 * 2. POST /models/session/intent optionally selects a model for the last user prompt.
 * 3. The chosen discovered model handles the normal request with Copilot-Session-Token.
 */

const COPILOT_API_VERSION = "2026-06-01";
const SESSION_REFRESH_LEAD_MS = 2500;
const INTENT_TIMEOUT_MS = 2500;
const MINT_TIMEOUT_MS = 10_000;
const MINT_BACKOFF_MS = 30 * 1000;
const MAX_SESSION_CACHE_ENTRIES = 32;

export interface CopilotAutoSession {
	sessionToken: string;
	expiresAt: number;
	selectedModel: string;
	availableModels: string[];
	discountedCosts: Record<string, number>;
}

interface SessionCacheEntry {
	key: string;
	session?: CopilotAutoSession;
	lastAttemptAt?: number;
	inFlight?: Promise<MintOutcome>;
}

type MintOutcome = { session: CopilotAutoSession | null } | { error: unknown };

const sessionCache = new Map<string, SessionCacheEntry>();

async function cacheKey(accessToken: string, baseUrl: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${baseUrl.replace(/\/+$/, "")}\0${accessToken}`),
	);
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function baseHeaders(accessToken: string): Record<string, string> {
	return {
		Authorization: `Bearer ${accessToken}`,
		"Content-Type": "application/json",
		"X-GitHub-Api-Version": COPILOT_API_VERSION,
	};
}

/** Own the timer while preserving the caller's cancellation independently of other waiters. */
async function boundedFetch(
	fetchImpl: typeof fetch,
	input: string,
	init: RequestInit,
	signal: AbortSignal | undefined,
	timeoutMs?: number,
): Promise<Response> {
	signal?.throwIfAborted();
	if (timeoutMs === undefined && signal === undefined) return fetchImpl(input, init);
	const controller = new AbortController();
	const forwardAbort = (): void => controller.abort(signal?.reason);
	signal?.addEventListener("abort", forwardAbort, { once: true });
	const timer =
		timeoutMs === undefined
			? undefined
			: setTimeout(
					() => controller.abort(new DOMException("Copilot auto-selection timed out", "TimeoutError")),
					timeoutMs,
				);
	try {
		return await fetchImpl(input, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", forwardAbort);
	}
}

function validSession(value: unknown): CopilotAutoSession | undefined {
	if (!value || typeof value !== "object") return undefined;
	const data = value as Record<string, unknown>;
	if (typeof data.session_token !== "string" || !data.session_token) return undefined;
	if (typeof data.selected_model !== "string" || !data.selected_model.trim()) return undefined;
	const expiresAt = typeof data.expires_at === "number" ? data.expires_at * 1000 : Number.NaN;
	if (!Number.isFinite(expiresAt)) return undefined;
	const models = Array.isArray(data.available_models)
		? data.available_models.filter((model): model is string => typeof model === "string" && model.trim().length > 0)
		: [];
	const discounts: Record<string, number> = {};
	if (data.discounted_costs && typeof data.discounted_costs === "object" && !Array.isArray(data.discounted_costs)) {
		for (const [id, raw] of Object.entries(data.discounted_costs)) {
			if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1) discounts[id] = raw;
		}
	}
	return {
		sessionToken: data.session_token,
		expiresAt,
		selectedModel: data.selected_model,
		availableModels: [...new Set(models)],
		discountedCosts: discounts,
	};
}

/** Clear module-local sessions between focused wire tests. Not needed by production callers. */
export function resetCopilotAutoSessionCacheForTesting(): void {
	sessionCache.clear();
}

/** A caller may leave a shared mint without cancelling the other callers' network work. */
async function waitForSession(
	promise: Promise<MintOutcome>,
	signal: AbortSignal | undefined,
): Promise<CopilotAutoSession | null> {
	signal?.throwIfAborted();
	let abort: (() => void) | undefined;
	const interrupted = new Promise<never>((_, reject) => {
		abort = () => reject(signal?.reason);
		signal?.addEventListener("abort", abort, { once: true });
	});
	try {
		const outcome = signal ? await Promise.race([promise, interrupted]) : await promise;
		signal?.throwIfAborted();
		if ("error" in outcome) throw outcome.error;
		return outcome.session && outcome.session.expiresAt > Date.now() ? outcome.session : null;
	} finally {
		if (abort) signal?.removeEventListener("abort", abort);
	}
}

/**
 * Reuse a live session, or single-flight a mint for this token and endpoint.
 * Failures carry their HTTP status and are negatively cached except on cancellation.
 */
export async function ensureCopilotAutoSession(
	accessToken: string,
	baseUrl: string,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
): Promise<CopilotAutoSession | null> {
	signal?.throwIfAborted();
	const key = await cacheKey(accessToken, baseUrl);
	signal?.throwIfAborted();
	const now = Date.now();
	let entry = sessionCache.get(key);
	if (entry) {
		// Negative backoff must not use access time as its retry clock.
		if (entry.session || entry.inFlight) {
			sessionCache.delete(key);
			sessionCache.set(key, entry);
		}
		if (entry.session && entry.session.expiresAt - now <= SESSION_REFRESH_LEAD_MS && !entry.inFlight) {
			entry.session = undefined;
			entry.lastAttemptAt = undefined;
		}
		if (entry.inFlight) return waitForSession(entry.inFlight, signal);
		if (entry.session && entry.session.expiresAt - now > SESSION_REFRESH_LEAD_MS) return entry.session;
		if (entry.lastAttemptAt !== undefined && now - entry.lastAttemptAt < MINT_BACKOFF_MS) return null;
	} else {
		entry = { key };
		sessionCache.set(key, entry);
		while (sessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
			const oldest = sessionCache.keys().next().value;
			if (oldest === undefined) break;
			sessionCache.delete(oldest);
		}
	}
	const owner = entry;
	const mint = (async (): Promise<MintOutcome> => {
		try {
			const response = await boundedFetch(
				fetchImpl,
				`${baseUrl.replace(/\/+$/, "")}/models/session`,
				{
					method: "POST",
					headers: baseHeaders(accessToken),
					body: JSON.stringify({ auto_mode: { model_hints: ["auto"] } }),
				},
				undefined,
				MINT_TIMEOUT_MS,
			);
			if (!response.ok) {
				throw Object.assign(new Error(`Copilot auto-selection session returned HTTP ${response.status}`), {
					status: response.status,
					statusCode: response.status,
					headers: response.headers,
				});
			}
			const session = validSession(await response.json());
			if (!session || session.expiresAt - Date.now() <= SESSION_REFRESH_LEAD_MS) {
				throw new Error("Copilot auto-selection returned an expired or malformed session");
			}
			if (sessionCache.get(key) === owner) {
				owner.session = session;
				// A successful TTL is independent of the negative retry backoff.
				owner.lastAttemptAt = undefined;
				sessionCache.delete(key);
				sessionCache.set(key, owner);
			}
			return { session };
		} catch (error) {
			if (sessionCache.get(key) === owner) {
				// The shared request is detached from all caller signals; whether
				// its waiters abandon it cannot change the mint outcome.
				owner.session = undefined;
				owner.lastAttemptAt = Date.now();
			}
			return { error };
		}
	})();
	owner.inFlight = mint;
	try {
		return await waitForSession(mint, signal);
	} finally {
		if (sessionCache.get(key) === owner) owner.inFlight = undefined;
	}
}

export interface CopilotIntentResult {
	chosenModel: string;
	routingMethod?: string;
	reasoningBucket?: string;
}

/** Route within the active session's advertised pool, falling back on any non-fatal router failure. */
export async function classifyCopilotIntent(
	accessToken: string,
	session: CopilotAutoSession,
	prompt: string,
	baseUrl: string,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
): Promise<CopilotIntentResult | null> {
	if (session.expiresAt <= Date.now() || !session.availableModels.length || !prompt) return null;
	signal?.throwIfAborted();
	try {
		const response = await boundedFetch(
			fetchImpl,
			`${baseUrl.replace(/\/+$/, "")}/models/session/intent`,
			{
				method: "POST",
				headers: { ...baseHeaders(accessToken), "Copilot-Session-Token": session.sessionToken },
				body: JSON.stringify({ available_models: session.availableModels, prompt }),
			},
			signal,
			INTENT_TIMEOUT_MS,
		);
		if (!response.ok) return null;
		const data = (await response.json()) as Record<string, unknown>;
		if (signal?.aborted) signal.throwIfAborted();
		if (typeof data.chosen_model !== "string" || !session.availableModels.includes(data.chosen_model)) return null;
		return {
			chosenModel: data.chosen_model,
			routingMethod: typeof data.routing_method === "string" ? data.routing_method : undefined,
			reasoningBucket: typeof data.reasoning_bucket === "string" ? data.reasoning_bucket : undefined,
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

/** Extract the last user-turn text from a message list, for intent routing. */
export function lastUserPrompt(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "user") continue;
		const c = m.content;
		if (typeof c === "string") return c.slice(0, 2000);
		if (Array.isArray(c)) {
			const text = c
				.map(part => {
					if (typeof part === "string") return part;
					if (!part || typeof part !== "object") return "";
					const value = (part as Record<string, unknown>).text;
					return typeof value === "string" ? value : "";
				})
				.filter(Boolean)
				.join(" ");
			if (text) return text.slice(0, 2000);
		}
	}
	return "";
}
