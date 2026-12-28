import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, stampCustomMessageMarker } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { TtsrManager } from "../src/export/ttsr";
import { resolveLocalUrlToPath } from "../src/internal-urls";

/**
 * Shared session-history state that must survive supported `/branch` tree navigation.
 */
describe("session history state", () => {
	const SECRET_A = "MARKER-ALPHA-7";
	const SECRET_B = "MARKER-BRAVO-3";
	function userMessage(text: string): Message {
		return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
	}

	function assistantMessage(text: string): Message {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic",
			provider: "anthropic",
			model: "test-model",
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
			},
			timestamp: Date.now(),
		};
	}

	it("branch rewind reconciles TTSR counters with model turns", async () => {
		session = await makeSession();
		const firstPrompt = sessionManager.appendMessage(userMessage(`Remember ${SECRET_A}`));
		sessionManager.appendMessage(assistantMessage("OK A tool"));
		sessionManager.appendMessage(assistantMessage("OK A final"));
		sessionManager.appendTtsrInjection(["kept-rule"]);
		ttsrManager.markInjectedByNames(["kept-rule"]);
		sessionManager.appendMessage(userMessage(`Remember ${SECRET_B}`));
		sessionManager.appendMessage(assistantMessage("OK B"));
		for (let i = 0; i < 20; i++) ttsrManager.incrementMessageCount();

		expect((await session.navigateTree(firstPrompt)).cancelled).toBe(false);
		expect(ttsrManager.getMessageCount()).toBe(0);
	});

	it("TTSR restore preserves elapsed timing for retained rules", () => {
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "after-gap",
			repeatGap: 5,
		});
		expect(
			manager.addRule({
				name: "gap-rule",
				path: "/tmp/gap-rule.md",
				content: "body",
				condition: ["GAPMARK-\\d+"],
				_source: {
					provider: "test",
					providerName: "test",
					path: "/tmp/gap-rule.md",
					level: "user",
				},
			}),
		).toBe(true);
		const context = { source: "text" as const };
		let n = 0;
		const snapshot = () => `chunk GAPMARK-${n++}`;
		manager.incrementMessageCount();
		manager.incrementMessageCount();
		manager.incrementMessageCount();
		manager.markInjectedByNames(["gap-rule"]);
		manager.restoreInjected(["gap-rule"]);
		manager.incrementMessageCount();
		manager.incrementMessageCount();
		expect(manager.checkSnapshot(snapshot(), context)).toEqual([]);
		manager.incrementMessageCount();
		manager.incrementMessageCount();
		manager.incrementMessageCount();
		const matched = manager.checkSnapshot(snapshot(), context);
		expect(matched.map(rule => rule.name)).toEqual(["gap-rule"]);
	});

	it("branch rewind re-delivers a plan reference hidden by a reset boundary", async () => {
		await makeFileBackedSession("plan-boundary.jsonl");
		const planUrl = "local" + "://approved-plan-boundary.md";
		const resolved = resolveLocalUrlToPath(planUrl, {
			getArtifactsDir: () => sessionManager.getArtifactsDir() ?? tempDir,
			getSessionId: () => sessionManager.getSessionId(),
		});
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, "# Approved Plan\n");
		sessionManager.appendMessage(userMessage(`Remember ${SECRET_A}`));
		sessionManager.appendMessage({
			role: "custom",
			customType: "plan-mode-reference",
			content: [{ type: "text", text: `Plan at ${planUrl}` }],
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistantMessage("OK A"));
		sessionManager.appendResetBoundary();
		const laterPrompt = sessionManager.appendMessage(userMessage(`Remember ${SECRET_B}`));
		sessionManager.appendMessage(assistantMessage("OK B"));
		session.setPlanReferencePath(planUrl);
		session.markPlanReferenceSent();

		expect((await session.navigateTree(laterPrompt)).cancelled).toBe(false);
		await session.sendUserMessage("next turn");
		const seen = mockModel.calls.at(-1)?.context.messages ?? [];
		const seenText = seen
			.map(message => {
				if (!("content" in message)) return "";
				return typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content.map(part => (part.type === "text" ? part.text : "")).join(" ")
						: "";
			})
			.join("\n");
		expect(seenText).toContain(planUrl);
		await sessionManager.close();
	});

	it("reconcileAnnouncedMounts requeues mount deltas for replaced transcripts", () => {
		const makeTools = (messages: unknown[], mountedNames: Iterable<string>) => {
			const names = mountedNames instanceof Set ? mountedNames : new Set(mountedNames);
			const toolRegistry = new Map(
				[...names].map(name => [name, { name, label: name, description: `Fake ${name}`, summary: `Fake ${name}` }]),
			);
			const toolCommands = {
				tools: toolRegistry,
				mountedNames: names,
				builtInNames: new Set(),
				isActive: () => false,
			};
			return new SessionTools(
				{
					model: () => undefined,
					modelRegistry: undefined,
					agent: { state: { messages, tools: [] }, commitWireTools: () => [] },
					evalPreludes: () => [],
					sessionAgents: () => [],
					settings: Settings.isolated(),
					forcedSeq: () => 0,
					onHeadFolded: () => {},
				} as unknown as ConstructorParameters<typeof SessionTools>[0],
				{
					toolRegistry,
					toolCommands,
				} as unknown as ConstructorParameters<typeof SessionTools>[1],
			);
		};
		const notice = (details: { added: string[]; removed: string[] }) => ({
			role: "custom",
			customType: "tool-command-mount-notice",
			content: "notice",
			display: false,
			details,
			attribution: "agent",
			timestamp: Date.now(),
		});

		const unmounted = makeTools([notice({ added: ["demo"], removed: [] })], []);
		unmounted.reconcileAnnouncedMounts();
		const unmountNotice = unmounted.takePendingToolCommandMountNotice({
			baseCatalogDelivered: true,
			baseRoutesDelivered: true,
			expectedContentKey: unmounted.peekPendingToolCommandMountNotice({
				baseCatalogDelivered: true,
				baseRoutesDelivered: true,
			})!.contentKey,
		});
		expect(unmountNotice?.details?.removed).toContain("demo");

		const mounted = makeTools([], ["demo"]);
		mounted.reconcileAnnouncedMounts();
		const mountNotice = mounted.takePendingToolCommandMountNotice({
			baseCatalogDelivered: true,
			baseRoutesDelivered: true,
			expectedContentKey: mounted.peekPendingToolCommandMountNotice({
				baseCatalogDelivered: true,
				baseRoutesDelivered: true,
			})!.contentKey,
		});
		expect(mountNotice?.details?.added).toContain("demo");

		const remounted = makeTools([notice({ added: [], removed: ["demo"] })], ["demo"]);
		remounted.reconcileAnnouncedMounts();
		const remountNotice = remounted.takePendingToolCommandMountNotice({
			baseCatalogDelivered: true,
			baseRoutesDelivered: true,
			expectedContentKey: remounted.peekPendingToolCommandMountNotice({
				baseCatalogDelivered: true,
				baseRoutesDelivered: true,
			})!.contentKey,
		});
		expect(remountNotice?.details?.added).toContain("demo");

		const consistent = makeTools([notice({ added: ["demo"], removed: [] })], ["demo"]);
		consistent.reconcileAnnouncedMounts();
		const consistentPeek = consistent.peekPendingToolCommandMountNotice({
			baseCatalogDelivered: true,
			baseRoutesDelivered: true,
		});
		expect(
			consistent.takePendingToolCommandMountNotice({
				baseCatalogDelivered: true,
				baseRoutesDelivered: true,
				expectedContentKey: consistentPeek?.contentKey ?? "",
			}),
		).toBeUndefined();

		const liveMessages: unknown[] = [];
		const liveMounts = new Set(["demo"]);
		const liveCase = makeTools(liveMessages, liveMounts);
		liveCase.reconcileAnnouncedMounts();
		liveMessages.push(notice({ added: ["demo"], removed: [] }));
		liveCase.reconcileAnnouncedMounts();
		liveMounts.delete("demo");
		liveCase.reconcileAnnouncedMounts();
		const removalNotice = liveCase.takePendingToolCommandMountNotice({
			baseCatalogDelivered: true,
			baseRoutesDelivered: true,
			expectedContentKey: liveCase.peekPendingToolCommandMountNotice({
				baseCatalogDelivered: true,
				baseRoutesDelivered: true,
			})!.contentKey,
		});
		expect(removalNotice?.details?.removed).toContain("demo");
	});

	it("stampCustomMessageMarker preserves arbitrary extension payloads", () => {
		const mk = (details: unknown) =>
			({
				role: "custom",
				customType: "my-prompt",
				content: "x",
				display: true,
				details,
				attribution: "user",
				timestamp: Date.now(),
			}) as unknown as CustomMessage;
		for (const payload of ["foo", ["a", "b"], { ext: 1 }, undefined]) {
			const message = mk(payload);
			stampCustomMessageMarker(message, "userTurn");
			expect(message.details).toBe(payload);
			expect(message.userTurn).toBe(true);
			expect(message.promptPrelude).toBeUndefined();
		}
		const prelude = mk({ ext: 1 });
		stampCustomMessageMarker(prelude, "promptPrelude");
		expect(prelude.details).toEqual({ ext: 1 });
		expect(prelude.promptPrelude).toBe(true);
	});

	it("branch rewind preserves the process-local TTSR injection epoch", async () => {
		session = await makeSession();
		sessionManager.appendTtsrInjection(["old-rule"]);
		const firstPrompt = sessionManager.appendMessage(userMessage(`Remember ${SECRET_A}`));
		sessionManager.appendMessage(assistantMessage("OK A"));
		sessionManager.appendMessage(userMessage(`Remember ${SECRET_B}`));
		sessionManager.appendMessage(assistantMessage("OK B"));
		ttsrManager.restoreInjected(["old-rule"]);
		const positions = new Map<string, number>();
		const original = ttsrManager.restoreInjected.bind(ttsrManager);
		ttsrManager.restoreInjected = (names: string[], pos?: ReadonlyMap<string, number>) => {
			if (pos) for (const [name, value] of pos) positions.set(name, value);
			return original(names, pos);
		};
		expect((await session.navigateTree(firstPrompt)).cancelled).toBe(false);
		expect(positions.get("old-rule")).toBe(0);
		expect(ttsrManager.getMessageCount()).toBe(0);
	});

	it("branch rewind clears a dropped plan reference's delivered flag", async () => {
		await makeFileBackedSession("branch-plan-reference.jsonl");
		const planUrl = "local" + "://branch-plan-reference.md";
		const resolved = resolveLocalUrlToPath(planUrl, {
			getArtifactsDir: () => sessionManager.getArtifactsDir() ?? tempDir,
			getSessionId: () => sessionManager.getSessionId(),
		});
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, "# Approved Plan\n");
		const firstPrompt = sessionManager.appendMessage(userMessage(`Remember ${SECRET_A}`));
		sessionManager.appendMessage(assistantMessage("OK A"));
		sessionManager.appendMessage({
			role: "custom",
			customType: "plan-mode-reference",
			content: [{ type: "text", text: `Plan at ${planUrl}` }],
			display: true,
			attribution: "agent",
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMessage("later"));
		session.setPlanReferencePath(planUrl);
		session.markPlanReferenceSent();
		expect((await session.navigateTree(firstPrompt)).cancelled).toBe(false);
		await session.sendUserMessage("next turn");
		const seenText = JSON.stringify(mockModel.calls.at(-1)?.context.messages ?? []);
		expect(seenText).toContain(planUrl);
	});
	let session: AgentSession;
	let sessionManager: SessionManager;
	let ttsrManager: TtsrManager;
	let mockModel: MockModel;
	let tempDir: string;
	const authStorages: AuthStorage[] = [];

	async function makeSession(ttsrSettings?: Record<string, unknown>): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		mockModel = mock;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(path.join(tempDir, `auth-${authStorages.length}.db`));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		// Scoped to the test temp dir so local:// artifact URLs (plan files)
		// resolve inside the sandbox instead of the real session store.
		sessionManager = SessionManager.inMemory(tempDir);
		ttsrManager = new TtsrManager(ttsrSettings as never);
		return new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: "Main",
			ttsrManager,
		});
	}

	async function makeFileBackedSession(sessionFileName: string): Promise<void> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		mockModel = mock;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(path.join(tempDir, `auth-${sessionFileName}.db`));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		sessionManager = SessionManager.create(tempDir, tempDir);
		await sessionManager.setSessionFile(path.join(tempDir, sessionFileName));
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: "Main",
			ttsrManager: new TtsrManager(),
		});
	}
	beforeEach(() => {
		ttsrManager = new TtsrManager();
		tempDir = path.join(os.tmpdir(), `pi-history-state-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		if (tempDir && fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});
});
