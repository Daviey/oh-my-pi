import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as hubManager from "@oh-my-pi/pi-coding-agent/irc/remote/hub-manager";
import { peerDirectory } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { HubRosterRow } from "@oh-my-pi/pi-coding-agent/irc/remote/hub-manager";

/**
 * 2026-12-31 incident, fix 3: the peers roster trusted advertised state and
 * showed every peer frozen at "last activity 1d2h ago". The hub roster JSON
 * (`agent://peers` via peerDirectory) now carries this process's own check of
 * each row: `pidAlive` (signal-0 probe) and `transcriptAgeMs` (root
 * transcript mtime age). Guarded here:
 *
 * 1. A row whose owner pid is dead reports `pidAlive: false` — a stale
 *    broker row can no longer pass for a live peer.
 * 2. A row with a live owner and a fresh transcript reports both fields, so
 *    the roster is self-verifying without trusting `lastSeen`.
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-peer-directory-"));

afterEach(() => {
	vi.restoreAllMocks();
});

describe("peerDirectory liveness enrichment", () => {
	beforeEach(() => {
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("reports pidAlive false for a dead owner, with a live transcript row alongside", async () => {
		vi.spyOn(hubManager, "isHubEnabled").mockReturnValue(true);
		const fakeClient = {} as unknown as hubManager.HubClientLike;
		vi.spyOn(hubManager, "currentHubClient").mockReturnValue(fakeClient);

		// A dead owner: a pid with no /proc entry — `kill(pid, 0)` throws ESRCH,
		// exactly what a reaped (or never-existing) owner looks like.
		let deadPid = 0;
		for (let candidate = 4_000_000; candidate < 4_000_100; candidate++) {
			if (!fs.existsSync(`/proc/${candidate}`)) {
				deadPid = candidate;
				break;
			}
		}
		expect(deadPid).toBeGreaterThan(0);
		const sessionFile = path.join(tmpDir, "live-session.jsonl");
		fs.writeFileSync(sessionFile, "{}", { flag: "w" });

		const rows: HubRosterRow[] = [
			{
				agentId: "Main",
				project: "deadns",
				status: "idle",
				pid: deadPid,
				remote: true,
			},
			{
				agentId: "Main",
				project: "livenes",
				status: "running",
				pid: process.pid,
				sessionFile,
				sessionId: "sess-live",
				remote: true,
			},
		];
		vi.spyOn(hubManager, "hubRoster").mockResolvedValue(rows);

		const directory = await peerDirectory();
		expect(directory).not.toBeNull();
		const dead = directory!.peers.find(row => row.project === "deadns");
		const live = directory!.peers.find(row => row.project === "livenes");

		// Dead owner: pidAlive false, no transcript.
		expect(dead?.pidAlive).toBe(false);
		expect(dead?.transcriptAgeMs).toBeNull();
		// Live owner: pidAlive true and a fresh transcript age, both computed
		// here — not taken from the row's advertised lastSeen.
		expect(live?.pidAlive).toBe(true);
		expect(typeof live?.transcriptAgeMs).toBe("number");
		expect(live!.transcriptAgeMs!).toBeLessThan(60_000);
	}, 10_000);
});
