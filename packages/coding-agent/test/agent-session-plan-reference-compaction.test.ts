/**
 * Regression test for issue #1246: compaction drops the once-delivered approved-plan reference from
 * history, so the auto-continuation turn right after compaction must carry it again (re-read from disk).
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { convertToLlm } from "../src/session/messages";
import {
	assistantMessage,
	emitTurnEnd,
	messageTexts,
	sonnet,
	useSessionHarness,
	writeLocalUrl,
} from "./helpers/agent-session-8";

describe("AgentSession approved-plan reference re-injection after compaction (issue #1246)", () => {
	const harness = useSessionHarness();

	/** Prompts once, then drives threshold auto-compaction; returns the first and continuation turn texts. */
	async function promptThenCompact(method: "soft" | "snapcompact", plan?: { url: string; content: string }) {
		let calls = 0;
		const continuation = Promise.withResolvers<string[]>();
		const { session, sessionManager, mock } = harness.create({
			// Pinned window keeps the 191k turn above the compaction threshold across catalog updates.
			model: { ...sonnet(), contextWindow: 200_000, maxTokens: 64_000 },
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": true,
				"compaction.methodOrder": method === "snapcompact" ? ["snapcompact", "soft"] : ["soft"],
				"todo.enabled": false,
				"todo.reminders": false,
			},
			agent: { convertToLlm },
			mock: {
				handler: context => {
					if (calls++ > 0) continuation.resolve(messageTexts(context.messages));
					return { content: ["done"] };
				},
			},
		});
		if (plan) {
			writeLocalUrl(sessionManager, plan.url, plan.content);
			// Executor state: plan mode exited and the reference already delivered once.
			session.setPlanReferencePath(plan.url);
			session.markPlanReferenceSent();
		}
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		// Post-compaction auto-continuation only runs while work remains (#5715): an active goal keeps it.
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: `plan-ref-${method}`,
				objective: "finish the ongoing work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});

		await session.prompt("continue executing the approved plan");
		const usage = { input: 190_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 191_000 };
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		emitTurnEnd(session.agent, assistantMessage("Done.", { usage: { ...usage, cost } }));
		return { first: messageTexts(mock.calls[0]!.context.messages), continuation: await continuation.promise };
	}

	it.each(["soft", "snapcompact"] as const)("re-injects the approved plan after %s auto-compaction", async method => {
		const url = `local://approved-${method}-plan.md`;
		const marker = `${method.toUpperCase()}-PLAN-MARKER`;
		const { first, continuation } = await promptThenCompact(method, { url, content: `# Plan\n\n${marker}\n` });

		expect(first.some(text => text.includes(marker))).toBe(false);
		expect(continuation.some(text => text.includes(marker))).toBe(true);
		expect(continuation.some(text => text.includes(`<plan path="${url}">`))).toBe(true);
	});

	// Clearing the sent flag on compaction must not inject the default `local://PLAN.md` when no file exists.
	it("does not inject a plan reference after compaction when no plan file exists", async () => {
		const { continuation } = await promptThenCompact("soft");
		expect(continuation.some(text => text.includes("## Existing Plan"))).toBe(false);
	});

	// /undo reconcile must recognize the PERSISTED shape of a delivered plan
	// reference: custom messages journal as `custom_message` entries carrying
	// customType directly, so a scan limited to message-role "custom" entries
	// would wrongly clear the delivered flag and re-inject the plan.
	it("does not re-inject the plan reference after an undo that keeps the delivered reference", async () => {
		const { session, sessionManager, observedCalls } = await createHarness();

		const planUrl = "local://undo-kept-plan.md";
		writePlanFile(sessionManager, planUrl, "# Undo Kept Plan\n");
		session.setPlanReferencePath(planUrl);

		await session.prompt("seed turn");
		// The delivered reference, persisted exactly as #persistMessageEnd
		// writes it: a custom_message journal entry.
		sessionManager.appendCustomMessageEntry(
			"plan-mode-reference",
			[{ type: "text", text: `Approved plan at ${planUrl}` }],
			true,
		);
		session.markPlanReferenceSent();
		await session.prompt("turn to undo");

		const undo = await session.userUndo(1);
		expect(undo.ok).toBe(true);
		// The surviving reference must satisfy the delivered flag: the next
		// prompt carries the in-context copy exactly once, never a second
		// injection on top of it (the delivered reference's own rendered
		// text contains the MUST-read instruction, so count, not absence).
		await session.prompt("continue after undo");
		const afterUndo = observedCalls.at(-1)!;
		expect(afterUndo.messageTexts.filter(text => text.includes("MUST read")).length).toBe(1);
	});
});
