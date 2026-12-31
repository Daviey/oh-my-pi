import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HubClient } from "@oh-my-pi/pi-coding-agent/irc/remote/client";
import { hubProjectNamespace, startHubBroker } from "@oh-my-pi/pi-coding-agent/irc/remote/broker";
import * as hubManager from "@oh-my-pi/pi-coding-agent/irc/remote/hub-manager";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";

/**
 * 2026-12-31 incident, fix 2: `agent://session:<uuid>` failed with the
 * misleading "the system-scope hub is not connected" even with no system
 * scope in use, and a stale roster snapshot (pulled before the peer's
 * registration landed) failed instead of refreshing. Guarded here:
 *
 * 1. session:<id> delivery against a real unix broker, including the
 *    stale-roster refresh (first pull predates the peer's registration).
 * 2. The disabled-setting error names `hub.systemScope.enabled`.
 * 3. The not-connected error says the broker is reconnecting, not that the
 *    setting is off.
 */

const sockets: string[] = [];
const openClients: HubClient[] = [];

afterAll(() => {
	for (const socketPath of sockets) {
		try {
			fs.unlinkSync(socketPath);
		} catch {}
	}
});

afterEach(async () => {
	vi.restoreAllMocks();
	await hubManager.shutdownHubClient();
	hubManager.resetHubForTests();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	for (const client of openClients.splice(0)) client.close();
});

async function startBroker(): Promise<string> {
	const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hub-session-scope-")), "hub.sock");
	sockets.push(socketPath);
	const listening = Promise.withResolvers<void>();
	void startHubBroker({ socketPath, idleGraceMs: 60_000, onListening: listening.resolve });
	await listening.promise;
	return socketPath;
}

describe("session:<id> addressing", () => {
	beforeEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("delivers to the exact session via the broker, refreshing a stale roster snapshot", async () => {
		const socketPath = await startBroker();
		hubManager.configureHub({ enabled: true, socketPath });
		const requester = await hubManager.ensureHubClient();
		expect(requester).not.toBeNull();

		const peerSessionId = "0e2f6c1a-1111-4222-8333-444455556666";
		const peer = await HubClient.connect({
			socketPath,
			identity: {
				agentId: "Main",
				project: hubProjectNamespace("/p/session-scope-peer"),
				status: "running",
				pid: 424_242,
				sessionId: peerSessionId,
			},
			spawn: () => {},
		});
		expect(peer).not.toBeNull();
		openClients.push(peer!);

		const delivered: string[] = [];
		peer!.onDelivery(msg => delivered.push(msg.body));

		// Stale snapshot: the roster pull executeSend makes predates the peer's
		// registration in this scenario — the first hubRoster() call returns
		// [], and sendSessionScoped must re-pull before failing.
		const realRoster = hubManager.hubRoster.bind(hubManager);
		let pulls = 0;
		vi.spyOn(hubManager, "hubRoster").mockImplementation(async () => {
			pulls += 1;
			return pulls === 1 ? [] : realRoster();
		});

		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: `session:${peerSessionId}`, message: "exact-session ping" },
		);

		expect(result.isError).toBe(false);
		expect(result.content[0]!.text).toBe(`Delivered to session ${peerSessionId}.`);
		expect(pulls).toBeGreaterThanOrEqual(2);
		// The broker matched the exact session, not a same-id Main elsewhere.
		expect(delivered).toContain("exact-session ping");
	}, 10_000);

	it("fails naming hub.systemScope.enabled when the setting is off", async () => {
		hubManager.resetHubForTests();
		hubManager.configureHub({ enabled: false, socketPath: "/tmp/hub-session-scope-off.sock" });

		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: "session:11111111-2222-3333-4444-555555555555", message: "ping" },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("hub.systemScope.enabled");
	});

	it("fails saying the broker is reconnecting when armed but not connected", async () => {
		hubManager.resetHubForTests();
		hubManager.configureHub({ enabled: true, socketPath: "/tmp/hub-session-scope-down.sock" });
		// Armed but the connect ladder has not produced a client: the error
		// must say the broker is not connected, not blame the setting.
		vi.spyOn(hubManager, "ensureHubClient").mockResolvedValue(null);

		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: "session:11111111-2222-3333-4444-555555555555", message: "ping" },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("broker is not connected");
		expect(result.content[0]!.text).toContain("retry shortly");
	});

	it("still fails with the unknown-session error when a live roster has no such session", async () => {
		const socketPath = await startBroker();
		hubManager.configureHub({ enabled: true, socketPath });
		const requester = await hubManager.ensureHubClient();
		expect(requester).not.toBeNull();

		const result = await executeSend(
			{ registry: AgentRegistry.global(), senderId: "Main", sessionFileHint: null },
			{ to: "session:99999999-9999-9999-9999-999999999999", message: "ping" },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("no session");
	}, 10_000);
});
