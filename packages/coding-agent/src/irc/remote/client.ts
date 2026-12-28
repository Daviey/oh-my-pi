/**
 * Hub client: connects the current omp process to the system-scope broker.
 * Used by IrcBus/AgentRegistry when `hub.systemScope.enabled` is on; every
 * failure path (disabled, unreachable, timeout) resolves to `null` so callers
 * fall back silently to today's in-process-only behavior. Never hangs: every
 * request is bounded by a short timeout.
 */
import * as net from "node:net";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { IrcMessage } from "../irc-types";
import {
	assertValidForumChannel,
	DEFAULT_HUB_IDLE_GRACE_MS,
	DEFAULT_REQUEST_TIMEOUT_MS,
	encodeFrame,
	FrameStream,
	HUB_IDLE_GRACE_ENV,
	HUB_SOCKET_PATH_ENV,
	HUB_PROTOCOL_VERSION,
	type ForumFrame,
	type HubClientFrame,
	type HubElectionClientFrame,
	type HubElectionServerFrame,
	type HubRosterEntry,
	type HubServerFrame,
	type HubTarget,
	stampSenderSession,
} from "./protocol";

/** How long any single client operation may take before failing open. */
const REQUEST_TIMEOUT_MS = 2_000;

/** Client implementation version for roster metadata (best-effort). */
const OMP_CLIENT_VERSION = (() => {
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const pkg = require("../../package.json") as { version?: string };
		return pkg.version ?? "unknown";
	} catch {
		return "unknown";
	}
})();

export interface HubAgentIdentity {
	agentId: string;
	project: string;
	status: "running" | "idle";
	pid: number;
	sessionFile?: string;
	/** Leaf id of the registered session (stable across restarts, unlike pid). */
	sessionId?: string;
	/** Current-work gist (executor-maintained, refreshed via status frames). */
	activity?: string;
	/** Static role tag set at registration (task name / project context). */
	specialism?: string;
}

export interface HubClientOptions {
	socketPath: string;
	identity: HubAgentIdentity;
	/** Test seam: overrides spawn behavior (tests start the broker in-process). */
	spawn?: (socketPath: string) => void;
	/** Test seam: suppresses the daemon's own idle exit. */
	idleGraceMs?: number;
	/** Forum channels this client wants; absent = all. Board always flows. */
	channels?: string[];
}

/** A correlated RPC answer: who answered and what they said. */
export interface HubRequestResult {
	from: string;
	msg: IrcMessage;
}

/** Handler for peer requests addressed to this identity. Return the reply
 *  `IrcMessage`, or null to decline (no reply sent; other peers may answer). */
export type HubRequestHandler = (msg: IrcMessage, from: string) => Promise<IrcMessage | null> | IrcMessage | null;

/** Delivered cross-process message plus the broker's publish outcome. */
export interface HubPublishResult {
	results: { to: string; ok: boolean; error?: string }[];
}

/** Structural hub-client surface: the unix {@link HubClient} and the mqtt
 *  {@link MqttHubClient} both satisfy it, so hub-manager/IrcBus can hold
 *  either transport behind one type. */
export interface HubClientLike {
	roster(): Promise<HubRosterEntry[]>;
	publish(msg: IrcMessage, targets: HubTarget[]): Promise<HubPublishResult | null>;
	/** Transmit an RPC request to matching peers and await the first
	 *  correlated reply; null on timeout or when no peer answers. */
	request(msg: IrcMessage, targets: HubTarget[], timeoutMs?: number): Promise<HubRequestResult | null>;
	/** Register (or clear with null) the election-frame sink: the client
	 *  routes broker/mqtt-relayed leaderClaim/heartbeat frames here. */
	onElection(handler: ((frame: HubElectionServerFrame) => void) | null): void;
	/** Broadcast one election frame (leader claim or heartbeat); fire-and-forget. */
	sendElection(frame: HubElectionClientFrame): void;
	/** Post one message to a forum channel (broadcast to every area peer).
	 *  Throws on invalid channel names — validated before anything is sent. */
	forumPublish?(channel: string, body: string, inReplyTo?: string): Promise<void>;
	/** Subscribe to forum-channel posts; returns the unsubscribe function. */
	onForum?(handler: (frame: ForumFrame) => void): () => void;
	/** Register (or clear with null) this client's peer-request handler. */
	onRequest(handler: HubRequestHandler | null): void;
	setStatus(status: "running" | "idle", activity?: string): Promise<void>;
	onDelivery(sink: (msg: IrcMessage) => void): void;
	onClose(handler: () => void): void;
	close(): void;
}

type Waiter = { resolve: (frame: HubServerFrame) => void };

/**
 * One process's connection to the hub broker. Spawn-on-connect: when the
 * socket is unreachable the client spawns the broker worker and retries,
 * mirroring the launch broker's race-tolerant handoff.
 */
export class HubClient {
	#socket: net.Socket | undefined;
	#frames = new FrameStream();
	#pending = new Map<string, Waiter[]>();
	#deliveries: ((msg: IrcMessage) => void) | undefined;
	#requestSink: HubRequestHandler | undefined;
	#electionSink: ((frame: HubElectionServerFrame) => void) | undefined;
	#forumHandlers = new Set<(frame: ForumFrame) => void>();
	/** Forum frames that arrived before any handler registered — the broker
	 *  pushes the hello backlog immediately after welcome, so a consumer
	 *  registering onForum after connect() would otherwise miss it. Drained
	 *  to the first registrant; capped as a runaway guard. */
	#forumEarlyBuffer: ForumFrame[] = [];
	#replies = new Map<string, { resolve: (result: HubRequestResult | null) => void; timer: NodeJS.Timeout }>();
	#identity: HubAgentIdentity | undefined;
	#closed = false;
	#onClose: (() => void) | undefined;

	private constructor(
		readonly socketPath: string,
		private readonly spawnBroker: ((socketPath: string) => void) | undefined,
		private readonly idleGraceMs: number | undefined,
	) {}

	/**
	 * Connect (spawning the broker on first use) and register `identity`.
	 * Resolves null when the hub stays unreachable within the timeout.
	 */
	static async connect(options: HubClientOptions): Promise<HubClient | null> {
		const client = new HubClient(options.socketPath, options.spawn ?? spawnHubBrokerDefault, options.idleGraceMs);
		const connected = await client.#connectWithSpawn();
		if (!connected) return null;
		const welcome = await client.#request({
			type: "hello",
			v: HUB_PROTOCOL_VERSION,
			client: {
				name: "omp",
				version: OMP_CLIENT_VERSION,
				capabilities: ["inject", "forum", "election"],
			},
			// Optional forum-channel subscription: absent = all channels
			// (back-compat). "board" is always delivered regardless.
			...(options.channels ? { channels: options.channels } : {}),
			agents: [options.identity],
		});
		if (welcome?.type !== "welcome") {
			client.close();
			return null;
		}
		client.#identity = options.identity;
		return client;
	}

	/** Latest broker roster (other connections' agents). */
	async roster(): Promise<HubRosterEntry[]> {
		const frame = await this.#request({ type: "roster" });
		return frame?.type === "roster" ? frame.roster : [];
	}

	/**
	 * Publish a message to specific recipients (`to:"all"` callers expand to
	 * `targets` themselves, scoped to the project namespace).
	 */
	async publish(msg: IrcMessage, targets: HubTarget[]): Promise<HubPublishResult | null> {
		const frame = await this.#request({ type: "publish", msg: stampSenderSession(msg, this.#identity), targets });
		return frame?.type === "publishAck" ? { results: frame.results } : null;
	}

	/**
	 * Transmit a request to specific recipients and await the first
	 * correlated reply (broker relays to matching peers; each peer's
	 * {@link onRequest} handler may answer). Resolves null on timeout or
	 * when no reachable peer exists, mirroring publish's null-on-miss.
	 */
	async request(
		msg: IrcMessage,
		targets: HubTarget[],
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
	): Promise<HubRequestResult | null> {
		const socket = this.#socket;
		if (!socket || this.#closed) return null;
		const id = `rpc-${randomUUID()}`;
		const { promise, resolve } = Promise.withResolvers<HubRequestResult | null>();
		const timer = setTimeout(() => {
			this.#replies.delete(id);
			resolve(null);
		}, timeoutMs);
		timer.unref?.();
		this.#replies.set(id, { resolve, timer });
		socket.write(
			encodeFrame({
				type: "request",
				id,
				msg: stampSenderSession(msg, this.#identity),
				targets,
				timeoutMs,
			}) as string,
		);
		return promise;
	}

	/** Register the local handler for broker-relayed peer requests. */
	onRequest(handler: HubRequestHandler | null): void {
		this.#requestSink = handler ?? undefined;
	}

	/** Register (or clear with null) the sink for broker-relayed election
	 *  frames (leader claims, presence heartbeats). */
	onElection(handler: ((frame: HubElectionServerFrame) => void) | null): void {
		this.#electionSink = handler ?? undefined;
	}

	/** Broadcast one election frame to every peer connection. */
	sendElection(frame: HubElectionClientFrame): void {
		const socket = this.#socket;
		if (!socket || this.#closed) return;
		try {
			socket.write(encodeFrame(frame) as string);
		} catch {
			// best-effort broadcast; the next claim/beat retries
		}
	}

	/** Post to a forum channel: fire-and-forget broadcast (no ack semantics —
	 *  forums are lossy by design, unlike addressed publishes). */
	async forumPublish(channel: string, body: string, inReplyTo?: string): Promise<void> {
		const socket = this.#socket;
		assertValidForumChannel(channel);
		if (!socket || this.#closed) return;
		const identity = this.#identity;
		const frame: ForumFrame = {
			kind: "forum",
			channel,
			from: identity?.agentId ?? "",
			...(identity?.sessionId ? { fromSessionId: identity.sessionId } : {}),
			body,
			ts: Date.now(),
			...(inReplyTo ? { inReplyTo } : {}),
		};
		try {
			socket.write(encodeFrame(frame) as string);
		} catch {
			// best-effort broadcast; the caller re-posts if it mattered
		}
	}

	/** Subscribe to forum broadcasts; the returned function unsubscribes.
	 *  The first registrant also receives any frames buffered before any
	 *  handler existed (the broker's hello backlog replay). */
	onForum(handler: (frame: ForumFrame) => void): () => void {
		this.#forumHandlers.add(handler);
		if (this.#forumEarlyBuffer.length > 0) {
			const early = this.#forumEarlyBuffer;
			this.#forumEarlyBuffer = [];
			for (const frame of early) handler(frame);
		}
		return () => this.#forumHandlers.delete(handler);
	}

	/** Update this process's roster status + current-work gist (activity is
	 *  debounced by the caller; the broker overwrites on receipt). */
	async setStatus(status: "running" | "idle", activity?: string): Promise<void> {
		if (!this.#socket) return;
		if (!this.#identity) return;
		this.#identity.status = status;
		if (activity === undefined) delete this.#identity.activity;
		else this.#identity.activity = activity;
		this.#socket.write(
			encodeFrame({
				type: "status",
				agentId: this.#identity.agentId,
				status,
				...(activity !== undefined ? { activity } : {}),
			}) as string,
		);
	}

	/** Register the local sink for broker-relayed deliveries. */
	onDelivery(sink: (msg: IrcMessage) => void): void {
		this.#deliveries = sink;
	}

	/** Invoked when the socket closes (broker death); hub-manager clears its cached client. */
	onClose(handler: () => void): void {
		this.#onClose = handler;
	}

	/** Send bye and detach; safe to call repeatedly. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket && !socket.destroyed) {
			try {
				socket.write(encodeFrame({ type: "bye" }) as string);
			} catch {
				// best-effort farewell
			}
			socket.end();
		}
	}

	async #connectWithSpawn(): Promise<boolean> {
		const deadline = Date.now() + REQUEST_TIMEOUT_MS;
		for (let attempt = 0; ; attempt++) {
			if (await this.#bindSocket()) return true;
			if (attempt === 0 && this.spawnBroker) this.spawnBroker(this.socketPath);
			if (Date.now() >= deadline) return false;
			await Bun.sleep(50);
		}
	}

	async #bindSocket(): Promise<boolean> {
		// No socket file: guaranteed ENOENT; skip the connect dance entirely.
		if (!fs.existsSync(this.socketPath)) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const socket = net.connect(this.socketPath);
		socket.setTimeout(REQUEST_TIMEOUT_MS);
		const finish = (ok: boolean) => {
			socket.setTimeout(0);
			socket.removeListener("connect", onConnect);
			socket.removeListener("error", onError);
			if (ok) resolve(true);
			else {
				socket.destroy();
				resolve(false);
			}
		};
		const onConnect = () => finish(true);
		const onError = () => finish(false);
		socket.once("connect", onConnect);
		socket.once("error", onError);
		socket.once("timeout", () => finish(false));
		if (!(await promise)) return false;

		this.#socket = socket;
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			for (const frame of this.#frames.push(chunk)) this.#onFrame(frame as HubServerFrame);
		});
		socket.on("close", () => {
			if (this.#socket === socket) this.#socket = undefined;
			this.#rejectPending(new Error("hub broker connection closed"));
			this.#onClose?.();
		});
		socket.on("error", () => socket.destroy());
		return true;
	}

	#onFrame(frame: HubServerFrame): void {
		// Forum posts bypass type dispatch entirely: kind-discriminated,
		// type stays undefined on that union member.
		if (frame.type === undefined) {
			if (this.#forumHandlers.size === 0) {
				// Pre-subscriber frame (hello backlog replay): hold for the
				// first onForum registrant instead of dropping it.
				if (this.#forumEarlyBuffer.length < 100) this.#forumEarlyBuffer.push(frame);
				return;
			}
			for (const handler of this.#forumHandlers) handler(frame);
			return;
		}
		switch (frame.type) {
			case "deliver": {
				this.#deliveries?.(frame.msg);
				break;
			}
			case "reply": {
				const waiter = this.#replies.get(frame.id);
				if (!waiter) break; // late/foreign reply: requester already timed out
				this.#replies.delete(frame.id);
				clearTimeout(waiter.timer);
				waiter.resolve({ from: frame.from, msg: frame.msg });
				break;
			}
			case "request": {
				void this.#answerRequest(frame);
				break;
			}
			case "leaderClaim":
			case "leaderAbdicate":
			case "heartbeat": {
				// Election frames are broadcasts: route to the election
				// module's sink; heartbeats also refresh roster lastSeen via
				// the manager-side merge (no waiter semantics).
				this.#electionSink?.(frame);
				break;
			}
			default: {
				const waiters = this.#pending.get(frame.type);
				const waiter = waiters?.shift();
				if (waiters && waiters.length === 0) this.#pending.delete(frame.type);
				waiter?.resolve(frame);
			}
		}
	}

	/** Run the peer-request handler and send its answer back through the
	 *  broker. A null handler declines silently (no reply frame); a THROWING
	 *  handler answers with an error reply so the requester fails fast
	 *  instead of waiting out its whole RPC timeout. */
	async #answerRequest(frame: Extract<HubServerFrame, { type: "request" }>): Promise<void> {
		const handler = this.#requestSink;
		if (!handler) return;
		let answer: IrcMessage | null = null;
		try {
			// Frame-level requester identity (broker-relayed) wins; fall back to
			// any from embedded in the msg payload itself.
			answer = (await handler(frame.msg, frame.from || frame.msg?.from || "")) ?? null;
		} catch (error) {
			answer = {
				id: `rpc-err-${frame.id}`,
				from: this.#identity?.agentId ?? "",
				to: frame.from || (frame.msg?.from ?? ""),
				body: `[rpc-error: peer handler failed — ${error instanceof Error ? error.message : String(error)}]`,
				ts: Date.now(),
				replyTo: frame.id,
			};
		}
		const socket = this.#socket;
		if (!answer || !socket || this.#closed) return;
		try {
			socket.write(
				encodeFrame({
					type: "reply",
					id: frame.id,
					from: this.#identity?.agentId ?? "",
					msg: stampSenderSession(answer, this.#identity),
				}) as string,
			);
		} catch {
			// best-effort answer; the requester times out without it
		}
	}

	/**
	 * Send a request and await the matching response frame. Keyed by response
	 * type: hello→welcome, roster→roster, publish→publishAck, ping→pong.
	 */
	static readonly #RESPONSE_TYPE: Partial<Record<Exclude<HubClientFrame["type"], undefined>, HubServerFrame["type"]>> =
		{
			hello: "welcome",
			roster: "roster",
			publish: "publishAck",
			ping: "pong",
		};

	#request(frame: HubClientFrame): Promise<HubServerFrame | null> {
		const socket = this.#socket;
		if (!socket || this.#closed) return Promise.resolve(null);
		// Forum posts are fire-and-forget broadcasts, never request/response.
		if (frame.type === undefined) return Promise.resolve(null);
		const responseKey = HubClient.#RESPONSE_TYPE[frame.type];
		if (!responseKey) return Promise.resolve(null);
		const { promise, resolve } = Promise.withResolvers<HubServerFrame | null>();
		const timer = setTimeout(() => {
			const waiters = this.#pending.get(responseKey);
			if (waiters) {
				const index = waiters.findIndex(waiter => waiter.resolve === resolveWaiter);
				if (index !== -1) waiters.splice(index, 1);
				if (waiters.length === 0) this.#pending.delete(responseKey);
			}
			resolve(null);
		}, REQUEST_TIMEOUT_MS);
		timer.unref?.();
		const resolveWaiter = (response: HubServerFrame) => {
			clearTimeout(timer);
			resolve(response);
		};
		const waiters = this.#pending.get(responseKey) ?? [];
		waiters.push({ resolve: resolveWaiter });
		this.#pending.set(responseKey, waiters);
		socket.write(encodeFrame(frame) as string);
		return promise;
	}

	#rejectPending(error: Error): void {
		for (const [type, waiters] of this.#pending) {
			for (const waiter of waiters) waiter.resolve({ type: "error", message: error.message });
			this.#pending.delete(type);
		}
		// In-flight RPCs fail open (null) when the broker connection dies.
		for (const [id, waiter] of this.#replies) {
			this.#replies.delete(id);
			clearTimeout(waiter.timer);
			waiter.resolve(null);
		}
	}
}

/** Default spawn: launch the detached hub-broker worker for `socketPath`. */
function spawnHubBrokerDefault(socketPath: string): void {
	const { resolveWorkerSpawnCmd, workerEnvFromParent } =
		require("../../subprocess/worker-client") as typeof import("../../subprocess/worker-client");
	const { HUB_BROKER_WORKER_ARG } = require("../../cli/worker-selectors") as {
		HUB_BROKER_WORKER_ARG: string;
	};
	const spawn = resolveWorkerSpawnCmd(HUB_BROKER_WORKER_ARG);
	const overlay: Record<string, string> = {
		[HUB_SOCKET_PATH_ENV]: socketPath,
		[HUB_IDLE_GRACE_ENV]: String(DEFAULT_HUB_IDLE_GRACE_MS),
	};
	const child = Bun.spawn(spawn.cmd, {
		cwd: spawn.cwd,
		env: workerEnvFromParent(overlay),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	child.unref();
}
