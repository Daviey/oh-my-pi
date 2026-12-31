import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as meshModule from "@oh-my-pi/pi-coding-agent/irc/mesh";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-coding-agent/irc/irc-types";

/**
 * 2026-12-31 incident, fix 1: `agent://request/<pid>` to a live peer failed
 * closed with `Unknown agent "<pid>"` while a bare `write agent://<pid>`
 * delivered seconds later. Two causes guarded here:
 *
 * 1. executeRequest's executeSend leg never passes `remote`, so the send ran
 *    under `localOnly` — which used to kill the mesh consult, the only path
 *    that can address a pid.
 * 2. When a hub client IS attached, IrcBus.send's early broker publish
 *    targeted `{agentId: "<pid>"}` — broker agentIds are never pids — and its
 *    "unknown-agent" shadowed the mesh path that actually delivers.
 */

const PEER_PID = 999_999;

describe("pid-form addressing routes via the mesh", () => {
	const spies: Mock[] = [];

	beforeEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});

	/** Install a fake mesh whose `send` answers `receipt(toPid)`. */
	function stubMesh(receipt: (toPid: number) => IrcDeliveryReceipt): Mock {
		const meshSend = vi.fn(async (to: { pid: number }) => receipt(to.pid));
		spies.push(vi.spyOn(meshModule, "agentMesh").mockReturnValue({ send: meshSend } as never));
		return meshSend;
	}

	it("a localOnly send to a bare pid consults the mesh, not a fail-closed error", async () => {
		const bus = new IrcBus(new AgentRegistry());
		const meshSend = stubMesh(pid => ({ to: String(pid), outcome: "injected" }));

		const receipt = await bus.send({ from: "Main", to: String(PEER_PID), body: "ping", localOnly: true });

		expect(receipt.outcome).toBe("injected");
		expect(meshSend).toHaveBeenCalledTimes(1);
	});

	it("an attached hub client is skipped for pid targets (broker agentIds are never pids)", async () => {
		const bus = new IrcBus(new AgentRegistry());
		const publish = vi.fn(async () => ({
			results: [{ to: String(PEER_PID), ok: false, error: "unknown-agent" }],
		}));
		bus.attachHubClient({ publish, onDelivery: () => {}, onRequest: () => {} } as never);
		const meshSend = stubMesh(() => ({ to: String(PEER_PID), outcome: "injected" }));

		const receipt = await bus.send({ from: "Main", to: String(PEER_PID), body: "ping" });

		expect(receipt.outcome).toBe("injected");
		expect(publish).not.toHaveBeenCalled();
		expect(meshSend).toHaveBeenCalledTimes(1);
	});

	it("a dead pid fails with the mesh's definitive liveness error, not 'Unknown agent'", async () => {
		const bus = new IrcBus(new AgentRegistry());
		stubMesh(() => ({
			to: String(PEER_PID),
			outcome: "failed",
			error: `No live omp instance with pid ${PEER_PID}.`,
		}));

		const receipt = await bus.send({ from: "Main", to: String(PEER_PID), body: "ping", localOnly: true });

		expect(receipt).toMatchObject({ outcome: "failed", error: `No live omp instance with pid ${PEER_PID}.` });
	});

	it("non-numeric unknown ids keep the localOnly gate and name possible roster staleness", async () => {
		const bus = new IrcBus(new AgentRegistry());
		const meshSend = stubMesh(() => ({ to: "Ghost", outcome: "injected" }));

		const receipt = await bus.send({ from: "Main", to: "Ghost", body: "ping", localOnly: true });

		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("may be stale");
		expect(meshSend).not.toHaveBeenCalled();
	});

	it("an executeSend to a bare pid (the executeRequest leg: no remote flag) delivers via the mesh", async () => {
		stubMesh(pid => ({ to: String(pid), outcome: "injected" }));

		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: String(PEER_PID), message: "status?" },
		);

		expect(result.isError).toBe(false);
		expect(result.content[0]!.text).toBe(`Delivered to ${PEER_PID}.`);
	});

	it("an unknown non-numeric recipient reports a possibly-stale roster miss", async () => {
		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: "Ghost", message: "ping" },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("not reachable");
		expect(result.content[0]!.text).toContain("may be stale");
	});
});
