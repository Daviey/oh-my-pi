import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { executeRequest, executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/**
 * 2026-12-31 incident, fix 5: a reply sent without `?replyTo=` left the
 * requester at the 120s `[rpc-timeout]` placeholder. Replies now auto-thread:
 * executeSend threads the sender's latest unanswered direct inbound from the
 * recipient as `replyTo` when the caller passed none. Guarded here:
 *
 * 1. A bare `executeSend` reply (no explicit replyTo) resolves an
 *    executeRequest that would otherwise time out.
 * 2. An explicit `replyTo` always wins over the auto-threaded id.
 * 3. Broadcasts never thread.
 * 4. The bus records only direct asks (not broadcast/progress/relay/answers)
 *    and keeps the latest per (recipient, sender).
 */

function sessionFor(deliver: (msg: IrcMessage) => Promise<"injected" | "woken">): AgentSession {
	// Lightweight stand-in: the paths under test only reach the registry ref's
	// session through deliverIrcMessage.
	return { deliverIrcMessage: deliver } as unknown as AgentSession;
}

describe("auto-threaded replyTo", () => {
	beforeEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("a bare reply resolves an executeRequest that would otherwise time out", async () => {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			status: "running",
			session: sessionFor(async () => "injected"),
		});
		// The peer answers with a bare `write agent://Main` — NO replyTo. The
		// reply must auto-thread to the request it answers. The reply rides the
		// request's own deliver notification (the moment the auto-thread key
		// exists), so no timer or guessed wait is involved.
		registry.register({
			id: "Peer",
			displayName: "Peer",
			kind: "main",
			status: "running",
			session: sessionFor(async () => "injected"),
		});
		bus.onDeliver(msg => {
			if (msg.to === "Peer" && !msg.replyTo) {
				void executeSend(
					{ registry, senderId: "Peer", sessionFileHint: null },
					{ to: "Main", message: "ACK auto-thread" },
				);
			}
		});

		const result = await executeRequest(
			{ registry, senderId: "Main", sessionFileHint: null },
			{ to: "Peer", message: "are you there?", timeoutMs: 5_000 },
		);

		const text = result.content.find(item => item.type === "text");
		expect(result.isError).toBeUndefined();
		expect(text?.text).toContain("ACK auto-thread");
	}, 10_000);

	it("an explicit replyTo wins over the auto-threaded id", async () => {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const seen: IrcMessage[] = [];
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			status: "running",
			session: sessionFor(async msg => {
				seen.push(msg);
				return "injected";
			}),
		});
		registry.register({
			id: "Peer",
			displayName: "Peer",
			kind: "main",
			status: "running",
			session: sessionFor(async () => "injected"),
		});
		// Seed the auto-thread key: a direct ask from Peer that a later reply
		// would otherwise thread to.
		await bus.send({ from: "Peer", to: "Main", body: "please reply explicitly" });
		expect(bus.latestDirectIn("Main", "Peer")).toMatchObject({ id: expect.any(String) });

		await executeSend(
			{ registry, senderId: "Peer", sessionFileHint: null },
			{ to: "Main", message: "ACK explicit", replyTo: "explicit-req-1" },
		);

		const reply = seen.find(msg => msg.body === "ACK explicit");
		expect(reply?.replyTo).toBe("explicit-req-1");
	});

	it("broadcasts never auto-thread", async () => {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		for (const id of ["Main", "Peer"]) {
			registry.register({
				id,
				displayName: id,
				kind: "main",
				status: "running",
				session: sessionFor(async () => "injected"),
			});
		}
		// A direct ask exists that a broadcast must NOT thread to.
		await bus.send({ from: "Peer", to: "Main", body: "an ask broadcasts must not answer" });

		const sent: IrcMessage[] = [];
		bus.onSend(msg => sent.push(msg));

		await executeSend(
			{ registry, senderId: "Main", sessionFileHint: null },
			{ to: "all", message: "news for everyone" },
		);

		expect(sent.length).toBeGreaterThan(0);
		expect(sent.every(msg => msg.replyTo === undefined)).toBe(true);
	});

	it("latestDirectIn records only direct asks, keeping the latest per (recipient, sender)", async () => {
		const registry = new AgentRegistry();
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", status: "running", session: null });
		const bus = new IrcBus(registry);
		bus.attachReceiver("Remote", () => {});

		// Broadcast legs, progress notes, wake relays and answers never record.
		await bus.send({ from: "X", to: "Remote", body: "news", broadcast: true });
		await bus.send({ from: "X", to: "Remote", body: "hold on", progress: true });
		await bus.send({ from: "X", to: "Remote", body: "relay", wakeRelay: true });
		await bus.send({ from: "X", to: "Remote", body: "already an answer", replyTo: "req-old" });
		expect(bus.latestDirectIn("Remote", "X")).toBeUndefined();

		// A direct ask records its wire id, session id and timestamp.
		await bus.send({ from: "X", to: "Remote", body: "first ask", id: "ask-1", fromSessionId: "sess-x" });
		expect(bus.latestDirectIn("Remote", "X")).toEqual({
			id: "ask-1",
			fromSessionId: "sess-x",
			at: expect.any(Number),
		});

		// The latest ask wins; another sender keeps its own key.
		await bus.send({ from: "X", to: "Remote", body: "second ask", id: "ask-2" });
		expect(bus.latestDirectIn("Remote", "X")?.id).toBe("ask-2");
		await bus.send({ from: "Y", to: "Remote", body: "other sender", id: "ask-3" });
		expect(bus.latestDirectIn("Remote", "X")?.id).toBe("ask-2");
		expect(bus.latestDirectIn("Remote", "Y")?.id).toBe("ask-3");
	});

	it("a request never inherits a replyTo, so the responder's bare reply still correlates with it", async () => {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		for (const id of ["Main", "Peer"]) {
			registry.register({
				id,
				displayName: id,
				kind: "main",
				status: "running",
				session: sessionFor(async () => "injected"),
			});
		}
		// A prior direct ask from Peer exists: without the request-side guard,
		// executeRequest's own send would auto-thread that stale id as replyTo,
		// the request would stop recording as Peer's direct inbound, and Peer's
		// bare reply would miss the request — the original failure, reborn one
		// hop later.
		await bus.send({ from: "Peer", to: "Main", body: "an older ask that must not win", id: "older-ask" });
		expect(bus.latestDirectIn("Main", "Peer")?.id).toBe("older-ask");

		const requests: IrcMessage[] = [];
		bus.onSend(msg => {
			if (msg.to === "Peer") requests.push(msg);
		});
		bus.onDeliver(msg => {
			if (msg.to === "Peer" && !msg.replyTo && !msg.progress) {
				void executeSend({ registry, senderId: "Peer", sessionFileHint: null }, { to: "Main", message: "ACK" });
			}
		});

		const result = await executeRequest(
			{ registry, senderId: "Main", sessionFileHint: null },
			{ to: "Peer", message: "still there?", timeoutMs: 5_000 },
		);

		// The request carried no replyTo, and the bare reply still resolved it.
		expect(requests.some(msg => msg.replyTo === undefined)).toBe(true);
		expect(requests.some(msg => msg.replyTo === "older-ask")).toBe(false);
		const text = result.content.find(item => item.type === "text");
		expect(result.isError).toBeUndefined();
		expect(text?.text).toContain("ACK");
	}, 10_000);

	it("progress notes never auto-thread (they must not resolve the requester's wait)", async () => {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		for (const id of ["Main", "Peer"]) {
			registry.register({
				id,
				displayName: id,
				kind: "main",
				status: "running",
				session: sessionFor(async () => "injected"),
			});
		}
		await bus.send({ from: "Peer", to: "Main", body: "an ask the progress note must not answer", id: "ask-x" });

		const sent: IrcMessage[] = [];
		bus.onSend(msg => sent.push(msg));
		await executeSend(
			{ registry, senderId: "Main", sessionFileHint: null },
			{ to: "Peer", message: "still working", progress: true },
		);

		const progress = sent.find(msg => msg.progress);
		expect(progress?.replyTo).toBeUndefined();
	});
});
