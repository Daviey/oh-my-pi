import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

const tempDirs: TempDir[] = [];
const authStorages: AuthStorage[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const storage of authStorages.splice(0)) await storage.close();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

it("overlaps registry refresh with session-file opening and session setup", async () => {
	using tempDir = TempDir.createSync("pi-task-launch-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	try {
		const refreshGate = Promise.withResolvers<void>();
		vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(() => refreshGate.promise);
		const openGate = Promise.withResolvers<SessionManager>();
		const openStarted = Promise.withResolvers<void>();
		const openSpy = vi.spyOn(SessionManager, "open").mockImplementation(() => {
			openStarted.resolve();
			return openGate.promise;
		});

		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const yieldEnd = {
			type: "tool_execution_end",
			toolCallId: "yield",
			toolName: "yield",
			result: { content: [], details: { status: "success", data: { ok: true } } },
			isError: false,
		} as AgentSessionEvent;
		const session = {
			...createSessionDefaults(),
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["yield"],
			getEnabledToolNames: () => ["yield"],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			prompt: async () => {
				for (const listener of listeners) listener(yieldEnd);
				return true;
			},
		} as unknown as AgentSession;
		const sessionCreated = Promise.withResolvers<void>();
		const createSpy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			sessionCreated.resolve();
			return {
				session,
				extensionsResult: { extensions: [], errors: [], runtime: new ExtensionRuntime() },
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
		});

		const run = runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "test",
			index: 0,
			id: "task-launch-overlap",
			authStorage,
			enableLsp: false,
			enableIrc: false,
		});
		await openStarted.promise;
		expect(openSpy).toHaveBeenCalledTimes(1);
		expect(createSpy).not.toHaveBeenCalled();

		// Session setup proceeds while the registry refresh is still pending.
		openGate.resolve(SessionManager.inMemory(tempDir.path()));
		await sessionCreated.promise;
		refreshGate.resolve();
		expect((await run).exitCode).toBe(0);
	} finally {
		await authStorage.close();
	}
});

it("closes a session manager abandoned by abort before adoption", async () => {
	const tempDir = TempDir.createSync("@pi-task-abandoned-");
	tempDirs.push(tempDir);
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorages.push(authStorage);

	// A real file-backed manager with a durable owner claim, handed to the
	// executor only after the abort has already torn setup down.
	const sessionFile = tempDir.join("abandoned.jsonl");
	const abandonedManager = SessionManager.create(tempDir.path(), tempDir.path());
	await abandonedManager.setSessionFile(sessionFile);

	const openGate = Promise.withResolvers<SessionManager>();
	const openStarted = Promise.withResolvers<void>();
	vi.spyOn(SessionManager, "open").mockImplementation(() => {
		openStarted.resolve();
		return openGate.promise;
	});

	const abortController = new AbortController();
	const run = runSubprocess({
		cwd: tempDir.path(),
		artifactsDir: tempDir.path(),
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		task: "test",
		index: 0,
		id: "task-abandoned-claim",
		authStorage,
		enableLsp: false,
		enableIrc: false,
		signal: abortController.signal,
	});
	await openStarted.promise;
	abortController.abort();
	// The manager fulfills only after setup already exited: nothing consumes
	// it, so the abandonment path must close it and release its claim.
	openGate.resolve(abandonedManager);
	const result = await run;
	expect(result.exitCode).not.toBe(0);

	// The owner sidecar claim must be gone (allowing undo-tail gc in the
	// parent to collect the session instead of skipping a live pid).
	const sidecar = `${sessionFile}.owner`;
	await Bun.sleep(150);
	if (fs.existsSync(sidecar)) {
		const content = fs.readFileSync(sidecar, "utf-8");
		expect(content.trim()).toBe("");
	}
});

it("closes the session manager when the session factory rejects before adoption completes", async () => {
	const tempDir = TempDir.createSync("@pi-task-factory-reject-");
	tempDirs.push(tempDir);
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorages.push(authStorage);

	// A real file-backed manager with a durable owner claim, handed to the
	// executor before the session factory rejects.
	const sessionFile = tempDir.join("factory-reject.jsonl");
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	await manager.setSessionFile(sessionFile);

	const openGate = Promise.withResolvers<SessionManager>();
	vi.spyOn(SessionManager, "open").mockImplementation(() => openGate.promise);
	// The factory fails before constructing an AgentSession (e.g. duplicate
	// agent registration): its error path does not dispose the externally
	// supplied manager.
	vi.spyOn(sdkModule, "createAgentSession").mockRejectedValue(new Error("agent already owned"));

	const run = runSubprocess({
		cwd: tempDir.path(),
		artifactsDir: tempDir.path(),
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		task: "test",
		index: 0,
		id: "task-factory-reject-claim",
		authStorage,
		enableLsp: false,
		enableIrc: false,
	});
	openGate.resolve(manager);
	const result = await run;
	expect(result.exitCode).not.toBe(0);

	// The owner sidecar claim must be released so undo-tail gc in the
	// parent does not skip the session.
	const sidecar = `${sessionFile}.owner`;
	await Bun.sleep(150);
	if (fs.existsSync(sidecar)) {
		const content = fs.readFileSync(sidecar, "utf-8");
		expect(content.trim()).toBe("");
	}
});
