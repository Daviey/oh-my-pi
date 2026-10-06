import { describe, expect, it } from "bun:test";
import { chunk, gpt4oMini, runStream, userContext } from "./helpers/tai8";

// Aggregators (OpenRouter, …) report the serving upstream via a top-level `provider`
// field on every chunk; it is surfaced on the assistant message for attribution.
describe("openai-completions upstream provider capture", () => {
	it.each([["Anthropic"], [undefined]])("records upstream provider %p", async provider => {
		const { result } = await runStream(gpt4oMini, userContext(), [
			[
				chunk({ provider, choices: [{ index: 0, delta: { content: "Hi" } }] }),
				chunk({ provider, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
			],
		]);

		expect(result.upstreamProvider).toBe(provider);
		expect(result.content).toEqual([{ type: "text", text: "Hi" }]);
	});
	it("captures the router routing report and served-model echo from the stream", async () => {
		// Coxswain-style router: chunks echo the CONCRETE served model in
		// `model` (requested id is a route alias), plus a top-level `routing`
		// report. Both ride outside choices[] so they never enter context.
		const { result } = await runStream(gpt4oMini, userContext(), [
			[
				chunk({
					model: "glm-5.3",
					provider: "zai-coding",
					routing: {
						requested: "default",
						route: "default",
						reason: "as-requested",
						method: "default",
						failovers: [{ provider: "mockA", reason: "quota" }],
					},
					choices: [{ index: 0, delta: { content: "Hi" } }],
				}),
				chunk({
					model: "glm-5.3",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			],
		]);

		expect(result.upstreamModel).toBe("glm-5.3");
		expect(result.routingReport).toEqual({
			requested: gpt4oMini.id,
			route: "default",
			reason: "as-requested",
			method: "default",
			failovers: [{ provider: "mockA", reason: "quota" }],
		});
		expect(result.upstreamProvider).toBe("zai-coding");
	});

	it("does not treat the requested model echo as a served-model recovery", async () => {
		// OpenAI itself echoes the requested id back; that must NOT set
		// upstreamModel (it would clobber signed-thinking recovery).
		const { result } = await runStream(gpt4oMini, userContext(), [
			[
				chunk({
					model: gpt4oMini.id,
					choices: [{ index: 0, delta: { content: "Hi" } }],
				}),
				chunk({
					model: gpt4oMini.id,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			],
		]);

		expect(result.upstreamModel).toBeUndefined();
		expect(result.routingReport).toBeUndefined();
	});
});
