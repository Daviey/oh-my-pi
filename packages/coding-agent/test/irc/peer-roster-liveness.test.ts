import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { advertisedLastActivity } from "../../src/irc/mesh-link";
import type { MeshPeer } from "../../src/irc/mesh-protocol";
import { peerJson, peerLines, resolvePeerEntries } from "../../src/internal-urls/agent-protocol";
import { TempDir } from "@oh-my-pi/pi-utils";

function meshPeer(overrides: Partial<MeshPeer> = {}): MeshPeer {
	return {
		pid: 424242,
		project: "/proj",
		sessionFile: null,
		status: "running",
		lastActivity: Date.now() - 3_600_000,
		agents: [],
		title: "peer",
		...overrides,
	};
}

/** Pid of a child that has exited and been reaped: `process.kill(pid, 0)` must fail on it. */
async function reapedPid(): Promise<number> {
	const child = spawn("true");
	const pid = child.pid!;
	const { promise: exited, resolve } = Promise.withResolvers<void>();
	child.once("exit", resolve);
	await exited;
	return pid;
}

describe("advertisedLastActivity", () => {
	it("advertises the publish time while a run is open, so a streaming instance never looks idle", () => {
		// Regression of the 2026-12-31 incident: live sessions advertised 1d2h-old stamps.
		expect(advertisedLastActivity(1_000, 5_000, 10_000)).toBe(10_000);
	});

	it("stamps within the current tick when no clock is supplied", () => {
		const before = Date.now();
		const stamp = advertisedLastActivity(1_000, 5_000);
		const after = Date.now();
		expect(stamp).toBeGreaterThanOrEqual(before);
		expect(stamp).toBeLessThanOrEqual(after);
	});

	it("keeps the registry stamp while idle: an idle-but-alive session is not reported as active now", () => {
		expect(advertisedLastActivity(1_000, undefined, 10_000)).toBe(1_000);
		expect(advertisedLastActivity(undefined, undefined, 10_000)).toBeUndefined();
	});
});

describe("peer roster liveness", () => {
	it("marks a reaped pid PROCESS DEAD and its unreadable transcript missing, not quietly stale", async () => {
		const pid = await reapedPid();
		const entries = await resolvePeerEntries([meshPeer({ pid, sessionFile: "/nonexistent/session.jsonl" })]);
		expect(entries[0].pidAlive).toBe(false);
		expect(entries[0].transcriptAgeMs).toBeNull();
		const lines = peerLines(entries, Date.now());
		expect(lines).toContain("PROCESS DEAD");
		expect(lines).not.toContain("process live");
		expect(lines).toContain("transcript missing");
		// The advertised `last activity` line keeps its contract.
		expect(lines).toContain("last activity 1h ago");
		const json = peerJson(entries[0]);
		expect(json.pidAlive).toBe(false);
		expect(json.transcriptAgeMs).toBeNull();
	});

	it("verifies a live pid and renders the transcript's mtime age", async () => {
		const temp = TempDir.createSync("omp-peer-liveness-");
		const child = spawn("sleep", ["30"]);
		try {
			const sessionFile = temp.join("session.jsonl");
			await fs.writeFile(sessionFile, "{}\n");
			const fourMinutesAgo = (Date.now() - 4 * 60_000) / 1000;
			await fs.utimes(sessionFile, fourMinutesAgo, fourMinutesAgo);
			const entries = await resolvePeerEntries([meshPeer({ pid: child.pid!, sessionFile })]);
			expect(entries[0].pidAlive).toBe(true);
			expect(entries[0].transcriptAgeMs).toBeGreaterThan(3 * 60_000);
			expect(entries[0].transcriptAgeMs).toBeLessThan(5 * 60_000);
			const lines = peerLines(entries, Date.now());
			expect(lines).toContain("process live");
			expect(lines).toContain(`session ${sessionFile}`);
			expect(lines).toContain("transcript 4m ago");
			expect(lines).toContain("last activity 1h ago");
			const json = peerJson(entries[0]);
			expect(json.pidAlive).toBe(true);
			expect(json.transcriptAgeMs).toBeGreaterThan(3 * 60_000);
		} finally {
			child.kill("SIGKILL");
			temp.removeSync();
		}
	});

	it("treats this process's own pid as alive without a signal and omits the transcript token without a session file", async () => {
		const entries = await resolvePeerEntries([meshPeer({ pid: process.pid })]);
		expect(entries[0].pidAlive).toBe(true);
		const lines = peerLines(entries, Date.now());
		expect(lines).toContain("process live");
		expect(lines).not.toContain("transcript");
	});
});
