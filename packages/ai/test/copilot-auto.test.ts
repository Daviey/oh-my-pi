import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai/auth-retry";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resetCopilotAutoSessionCacheForTesting } from "@oh-my-pi/pi-catalog/wire/copilot-auto";
import { copilotModel, jsonResponse, sse } from "./helpers/tai10-copilot";

const BASE = "https://copilot.example";
const ACCESS = "access-token";
const key = (token = ACCESS) => JSON.stringify({ token, apiEndpoint: BASE, tokenBasedBilling: true });
const context: Context = { messages: [{ role: "user", content: "Write the implementation", timestamp: 0 }] };

type Call = {
	path: string;
	headers: Headers;
	body: Record<string, unknown> | undefined;
	signal: AbortSignal | null | undefined;
};

interface Scenario {
	key?: string;
	chosen?: string;
	selected?: string;
	expiresIn?: number;
	signals?: (AbortSignal | null | undefined)[];
	reasoning?: Effort;
}

async function runAuto(reply: "gpt" | "claude", scenario: Scenario = {}) {
	const calls: Call[] = [];
	const selectedModels: Model<Api>[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(String(input));
		const call: Call = {
			path: url.pathname,
			headers: new Headers(init?.headers),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
			signal: init?.signal,
		};
		calls.push(call);
		if (call.path === "/models/session") {
			return Response.json({
				session_token: `jwt-${scenario.key ?? "key"}`,
				expires_at: Date.now() / 1000 + (scenario.expiresIn ?? 3600),
				selected_model: scenario.selected ?? "gpt-auto-live",
				available_models: ["gpt-auto-live", "claude-sonnet-5-live"],
				discounted_costs: { "gpt-auto-live": 0.1, "claude-sonnet-5-live": 0.25 },
			});
		}
		if (call.path === "/models/session/intent") {
			return Response.json({
				chosen_model: scenario.chosen ?? (reply === "gpt" ? "gpt-auto-live" : "claude-sonnet-5-live"),
			});
		}
		if (call.path === "/models") {
			return Response.json({
				data: [
					{
						id: "gpt-auto-live",
						name: "GPT live discovered",
						supported_endpoints: ["/responses"],
						capabilities: {
							type: "chat",
							limits: { max_context_window_tokens: 222_222, max_output_tokens: 44_444 },
							supports: {
								vision: false,
								streaming: true,
								tool_calls: true,
								reasoning_effort: [Effort.Medium, Effort.High],
							},
						},
						billing: {
							token_prices: {
								batch_size: 1_000_000,
								default: {
									input_price: 2_000_000,
									output_price: 4_000_000,
									cache_read_price: 200_000,
									cache_write_price: 2_500_000,
								},
							},
						},
					},
					{
						id: "claude-sonnet-5-live",
						name: "Claude live discovered",
						supported_endpoints: ["/v1/messages"],
						capabilities: {
							type: "chat",
							limits: { max_context_window_tokens: 333_333, max_output_tokens: 55_555 },
							supports: {
								vision: true,
								streaming: true,
								tool_calls: true,
								adaptive_thinking: true,
								reasoning_effort: ["low", "medium", "high"],
							},
						},
						billing: {
							token_prices: {
								batch_size: 1_000_000,
								default: {
									input_price: 3_000_000,
									output_price: 6_000_000,
									cache_read_price: 300_000,
									cache_write_price: 55,
								},
							},
						},
					},
				],
			});
		}
		if (call.path === "/responses") {
			return sse([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				},
				{
					type: "response.content_part.added",
					item_id: "msg_1",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{
					type: "response.output_text.delta",
					item_id: "msg_1",
					output_index: 0,
					content_index: 0,
					delta: "from GPT",
				},
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						output: [
							{
								type: "message",
								id: "msg_1",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "from GPT", annotations: [] }],
							},
						],
						usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
					},
				},
			]);
		}
		if (call.path === "/v1/messages") {
			if ((scenario.key ?? "key") === "auth") return jsonResponse(401, { error: "unauthorized" });
			expect(new Headers(init?.headers).get("copilot-session-token")).toBe(`jwt-${scenario.key ?? "key"}`);
			return sse([
				{
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [],
						stop_reason: null,
						usage: {
							input_tokens: 5,
							output_tokens: 0,
							cache_read_input_tokens: 0.5,
							cache_creation_input_tokens: 10_000,
						},
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from Claude" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { output_tokens: 0.5 },
				},
				{ type: "message_stop" },
			]);
		}
		throw new Error(`Unexpected ${call.path}`);
	};
	const result = await streamSimple(autoModel(), context, {
		onPayload: (_payload, model) => {
			if (model) selectedModels.push(model);
			return undefined;
		},
		apiKey: scenario.key ?? key(),
		fetch,
		initiatorOverride: "agent",
		reasoning: scenario.reasoning,
		signal: scenario.signals?.[0] ?? undefined,
	}).result();
	scenario.signals?.push(...calls.map(call => call.signal));
	expect(selectedModels).toHaveLength(1);
	return { result, calls, selectedModel: selectedModels[0]! };
}

function autoModel() {
	return copilotModel({
		id: "auto",
		api: "openai-completions",
		baseUrl: BASE,
		headers: { "X-Auto-Caller": "retained" },
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 128_000,
		maxTokens: 16_000,
	});
}

function paths(calls: ReadonlyArray<Pick<Call, "path">>) {
	return calls.map(call => call.path);
}

function message(result: AssistantMessage) {
	expect(result.stopReason).toBe("stop");
	return result;
}

beforeEach(() => {
	resetCopilotAutoSessionCacheForTesting();
	vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
});
afterEach(() => {
	vi.restoreAllMocks();
	resetCopilotAutoSessionCacheForTesting();
});

describe("Copilot Auto concrete model dispatch", () => {
	it("routes to the selected discovered GPT with exact limits, headers, and discounted costs", async () => {
		const { result, calls, selectedModel } = await runAuto("gpt");
		expect(message(result).model).toBe("gpt-auto-live");
		expect(selectedModel.contextWindow).toBe(222_222);
		expect(selectedModel.maxTokens).toBe(44_444);
		expect(selectedModel.input).toEqual(["text"]);
		expect(selectedModel.reasoning).toBe(true);
		expect(selectedModel.thinking?.efforts).toEqual([Effort.Medium, Effort.High]);
		expect(result.usage).toMatchObject({
			input: 2,
			output: 1,
			cost: { input: 0.004, output: 0.004, cacheRead: 0, cacheWrite: 0 },
		});
		expect(paths(calls)).toEqual(["/models/session", "/models/session/intent", "/models", "/responses"]);
		const final = calls.at(-1)!;
		expect(final.body?.model).toBe("gpt-auto-live");
		expect(final.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
		expect(final.headers.get("copilot-session-token")).toBe("jwt-key");
		expect(final.headers.get("x-auto-caller")).toBe("retained");
		expect(final.headers.get("x-initiator")).toBe("agent");
	});

	it("routes to the selected discovered Claude and retains its modality, effort mapping, and headers", async () => {
		const { result, calls, selectedModel } = await runAuto("claude", { reasoning: Effort.Medium });
		expect(message(result).model).toBe("claude-sonnet-5-live");
		expect(result.api).toBe("anthropic-messages");
		expect(selectedModel.contextWindow).toBe(333_333);
		expect(selectedModel.maxTokens).toBe(55_555);
		expect(selectedModel.input).toEqual(["text", "image"]);
		expect(selectedModel.cost.cacheWrite).toBe(0.1375);
		expect(result.usage.cost).toMatchObject({ input: 0.0375, output: 0.0075, cacheRead: 0.000375 });
		expect(result.usage.cost.cacheWrite).toBeCloseTo(0.001375, 15);
		expect(paths(calls)).toEqual(["/models/session", "/models/session/intent", "/models", "/v1/messages"]);
		const final = calls.at(-1)!;
		expect(final.body?.model).toBe("claude-sonnet-5-live");
		expect(final.body?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(final.body?.output_config).toEqual({ effort: "medium" });
		expect(final.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
		expect(final.headers.get("copilot-session-token")).toBe("jwt-key");
		expect(final.headers.get("x-auto-caller")).toBe("retained");
		expect(final.headers.get("x-initiator")).toBe("agent");
	});

	it("uses the selected fallback when intent fails without losing discovered identity", async () => {
		const { result } = await runAuto("claude", { chosen: "gpt-auto-live", selected: "claude-sonnet-5-live" });
		expect(result.model).toBe("gpt-auto-live");
	});

	it("retries mint authentication through the existing key resolver with token-scoped backoff", async () => {
		const calls: { path: string; token: string | null }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === "/models/session") {
				calls.push({
					path: url.pathname,
					token: new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null,
				});
				return jsonResponse(401, { error: "invalid" });
			}
			throw new Error(`unexpected ${url.pathname}`);
		};
		let rotated = false;
		await expect(
			streamSimple(autoModel(), context, {
				apiKey: (ctx: ApiKeyResolveContext) => {
					if (!ctx.error) return key("denied");
					if (rotated) return undefined;
					rotated = true;
					return key("rotated");
				},
				fetch,
			}).result(),
		).rejects.toMatchObject({ status: 401 });
		expect(paths(calls)).toEqual(["/models/session", "/models/session"]);
		expect(calls.map(call => call.token)).toEqual(["denied", "rotated"]);
	});

	it("uses the caller signal for session hops and stops before model discovery", async () => {
		const calls: { path: string; token: string | null }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = new URL(String(input));
			calls.push({
				path: url.pathname,
				token: new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null,
			});
			throw new Error(`unexpected ${url.pathname}`);
		};
		const controller = new AbortController();
		controller.abort();
		const stream = streamSimple(autoModel(), context, { apiKey: key(), fetch, signal: controller.signal });
		await expect(stream.result()).rejects.toMatchObject({ name: "AbortError" });
		expect(calls).toHaveLength(0);
	});
});
