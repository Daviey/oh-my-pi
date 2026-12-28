import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import {
	hubFramesTopic,
	hubPresenceTopic,
	type MqttConnectArgs,
	type MqttConnectResult,
	type MqttLikeClient,
	MqttHubClient,
	setMqttConnectFactory,
} from "@oh-my-pi/pi-coding-agent/irc/remote/mqtt";
import { resolveHubArea } from "@oh-my-pi/pi-coding-agent/hub/settings";
import type { HubAgentIdentity } from "@oh-my-pi/pi-coding-agent/irc/remote/client";
import type { HubClientFrame, HubServerFrame } from "@oh-my-pi/pi-coding-agent/irc/remote/protocol";

/** In-memory fake MQTT broker: independent clients share subscriptions and retained rows. */
class FakeHubBroker {
	#clients = new Map<string, FakeMqttClient>();
	#retained = new Map<string, string>();

	connect(client: FakeMqttClient): void {
		if (this.#clients.has(client.connectArgs.clientId)) throw new Error("duplicate MQTT client id");
		this.#clients.set(client.connectArgs.clientId, client);
	}

	/** Broker-side replacement during the manager's reconnect. */
	disconnect(client: FakeMqttClient): void {
		if (this.#clients.get(client.connectArgs.clientId) === client) this.#clients.delete(client.connectArgs.clientId);
	}

	get clientIds(): string[] {
		return [...this.#clients.keys()];
	}

	subscribe(client: FakeMqttClient): void {
		for (const filter of client.subscribed) {
			for (const [topic, payload] of this.#retained) {
				if (FakeHubBroker.matches(filter.topic, topic)) client.deliver(topic, payload);
			}
		}
	}

	publish(topic: string, payload: string, retain?: boolean): void {
		if (retain) {
			if (payload) this.#retained.set(topic, payload);
			else this.#retained.delete(topic);
		}
		for (const client of this.#clients.values()) {
			if (client.subscribed.some(entry => FakeHubBroker.matches(entry.topic, topic))) {
				client.deliver(topic, `${payload}\n`);
			}
		}
	}

	private static matches(filter: string, topic: string): boolean {
		return filter.endsWith("+") ? topic.startsWith(filter.slice(0, -1)) : filter === topic;
	}
}

class FakeMqttClient implements MqttLikeClient {
	published: { topic: string; payload: string; qos?: number; retain?: boolean }[] = [];
	subscribed: { topic: string; qos?: number }[] = [];
	ended = false;
	endForced: boolean[] = [];
	stream: { writableLength?: number } | undefined = undefined;
	#messageHandlers: ((topic: string, payload: Buffer) => void)[] = [];
	#closeHandlers: (() => void)[] = [];
	#errorHandlers: ((err: Error) => void)[] = [];

	constructor(
		readonly connectArgs: MqttConnectArgs,
		private readonly broker?: FakeHubBroker,
	) {}

	async endAsync(force?: boolean): Promise<void> {
		this.ended = true;
		this.endForced.push(force ?? false);
	}

	async publishAsync(
		topic: string,
		message: string | Buffer,
		opts?: { qos?: number; retain?: boolean },
	): Promise<unknown> {
		this.published.push({
			topic,
			payload: typeof message === "string" ? message : message.toString("utf8"),
			qos: opts?.qos,
			retain: opts?.retain,
		});
		this.broker?.publish(topic, this.published.at(-1)!.payload, opts?.retain);
		return undefined;
	}

	async subscribeAsync(topic: string | string[], opts?: { qos?: number }): Promise<unknown> {
		for (const one of Array.isArray(topic) ? topic : [topic]) {
			this.subscribed.push({ topic: one, qos: opts?.qos });
			this.broker?.subscribe(this);
		}
		return undefined;
	}

	on(event: "message", cb: (topic: string, payload: Buffer) => void): void;
	on(event: "close", cb: () => void): void;
	on(event: "error", cb: (err: Error) => void): void;
	on(
		event: string,
		cb: never | ((topic: string, payload: Buffer) => void) | (() => void) | ((err: Error) => void),
	): void {
		if (event === "message") this.#messageHandlers.push(cb as (topic: string, payload: Buffer) => void);
		else if (event === "close") this.#closeHandlers.push(cb as () => void);
		else if (event === "error") this.#errorHandlers.push(cb as (err: Error) => void);
	}

	/** Test-side injection: deliver a publish from the broker. */
	deliver(topic: string, payload: string | Buffer): void {
		const buffer = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
		for (const handler of this.#messageHandlers) handler(topic, buffer);
	}

	/** Test-side injection: broker dropped the connection. */
	simulateClose(): void {
		for (const handler of this.#closeHandlers) handler();
	}

	lastFrames(): (HubClientFrame | HubServerFrame)[] {
		return this.published
			.filter(entry => entry.topic.startsWith("hub/") && entry.topic.endsWith("/frames"))
			.flatMap(entry => entry.payload.split("\n").filter(Boolean))
			.map(line => JSON.parse(line) as HubClientFrame | HubServerFrame);
	}
}

function connectPeer(broker: FakeHubBroker, overrides: Partial<HubAgentIdentity>): Promise<MqttHubClient | null> {
	installFactory(broker);
	return MqttHubClient.connect({ url: "mqtt://u:p@broker.local:1883", area: "team", identity: identity(overrides) });
}

function endpointId(fake: FakeMqttClient): string {
	const retained = fake.published.find(entry => entry.topic.includes("/presence/") && entry.retain && entry.payload);
	return JSON.parse(retained!.payload).sessionId as string;
}

/** Connected fakes created by the installed factory (for assertions/teardown). */
const fakes: FakeMqttClient[] = [];
/** Factory calls seen (null factory result = broker refusal). */
const connectCalls: (MqttConnectArgs | null)[] = [];
/** Per-test factory result override. */
let nextResult: MqttConnectResult | undefined;

function installFactory(broker?: FakeHubBroker): void {
	setMqttConnectFactory(args => {
		connectCalls.push(args);
		if (nextResult !== undefined) return Promise.resolve(nextResult);
		const fake = new FakeMqttClient(args, broker);
		broker?.connect(fake);
		fakes.push(fake);
		return Promise.resolve(fake);
	});
}

function identity(overrides: Partial<HubAgentIdentity> = {}): HubAgentIdentity {
	return {
		agentId: "Main",
		project: "proj-a",
		status: "running",
		pid: 4242,
		...overrides,
	};
}

const ENV_VARS = ["OMP_HUB_MQTT_USERNAME", "OMP_HUB_MQTT_PASSWORD"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const key of ENV_VARS) savedEnv[key] = process.env[key];
	delete process.env.OMP_HUB_MQTT_USERNAME;
	delete process.env.OMP_HUB_MQTT_PASSWORD;
	installFactory();
});

afterEach(() => {
	setMqttConnectFactory(null);
	nextResult = undefined;
	connectCalls.length = 0;
	fakes.length = 0;
	for (const key of ENV_VARS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

describe("mqtt hub transport", () => {
	it("missing credentials: connect resolves null and never touches the broker", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://broker.local:1883",
			area: "team",
			identity: identity(),
		});
		expect(client).toBeNull();
		expect(connectCalls).toEqual([]);
	});

	it("userinfo URL credentials are accepted (no env vars needed)", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://alice:secret@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		expect(client).not.toBeNull();
		expect(connectCalls.length).toBe(1);
		expect(connectCalls[0]!.username).toBe("alice");
		expect(connectCalls[0]!.password).toBe("secret");
		client!.close();
	});

	it("env-var credentials are accepted", async () => {
		process.env.OMP_HUB_MQTT_USERNAME = "bob";
		process.env.OMP_HUB_MQTT_PASSWORD = "hunter2";
		const client = await MqttHubClient.connect({
			url: "mqtt://broker.local:1883",
			area: "team",
			identity: identity(),
		});
		expect(client).not.toBeNull();
		expect(connectCalls[0]!.username).toBe("bob");
		expect(connectCalls[0]!.password).toBe("hunter2");
		client!.close();
	});

	it("broker refusal resolves null", async () => {
		process.env.OMP_HUB_MQTT_USERNAME = "bob";
		nextResult = null;
		const client = await MqttHubClient.connect({
			url: "mqtt://broker.local:1883",
			area: "team",
			identity: identity(),
		});
		expect(client).toBeNull();
	});

	it("topics are namespaced by area; empty area falls back to default", async () => {
		const explicit = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "  fleet-a  ",
			identity: identity({ sessionId: "abc123" }),
		});
		expect(explicit!.area).toBe("fleet-a");
		const fakeA = fakes[0]!;
		expect(fakeA.subscribed.map(entry => entry.topic)).toContain("hub/fleet-a/frames");
		expect(fakeA.subscribed.map(entry => entry.topic)).toContain("hub/fleet-a/presence/+");
		expect(fakeA.published.some(entry => entry.topic === "hub/fleet-a/presence/Main:abc123" && entry.retain)).toBe(
			true,
		);
		expect(
			fakeA.published.filter(entry => entry.topic === "hub/fleet-a/frames").every(entry => entry.qos === 1),
		).toBe(true);

		const fallback = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "   ",
			identity: identity({ sessionId: "def456" }),
		});
		expect(fallback!.area).toBe("default");
		const fakeB = fakes[1]!;
		expect(fakeB.subscribed.map(entry => entry.topic)).toContain("hub/default/frames");
		expect(fakeB.published.some(entry => entry.topic === "hub/default/presence/Main:def456")).toBe(true);

		explicit!.close();
		fallback!.close();
	});

	it("client id is omp-<area>-<agentId>-<sessionId>", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity({ agentId: "Worker", pid: 99, sessionId: "abc123" }),
		});
		expect(connectCalls[0]!.clientId).toBe("omp-team-Worker-abc123");
		client!.close();
	});

	it("presence is retained on connect and cleared on close", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity({ sessionId: "abc123" }),
		});
		const fake = fakes[0]!;
		const retainedRow = fake.published.find(entry => entry.topic === "hub/team/presence/Main:abc123");
		expect(retainedRow?.retain).toBe(true);
		expect(JSON.parse(retainedRow!.payload).agentId).toBe("Main");

		client!.close();
		await Bun.sleep(10); // close() clears presence asynchronously
		const cleared = fake.published.filter(entry => entry.topic === "hub/team/presence/Main:abc123").pop();
		expect(cleared!.payload).toBe("");
		expect(cleared!.retain).toBe(true);
		expect(fake.ended).toBe(true);
	});

	it("retained presence snapshots seed the roster; clears remove them", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity({ sessionId: "abc123" }),
		});
		const fake = fakes[0]!;
		fake.deliver(
			hubPresenceTopic("team", "Worker", 7),
			JSON.stringify({ agentId: "Worker", project: "proj-b", status: "idle", pid: 7 }),
		);
		let roster = await client!.roster();
		expect(roster.map(entry => entry.agentId)).toEqual(["Worker"]);

		// Self-echo of own registration never enters the roster.
		fake.deliver(hubPresenceTopic("team", "Main", "abc123"), JSON.stringify(identity({ sessionId: "abc123" })));
		roster = await client!.roster();
		expect(roster.map(entry => entry.agentId)).toEqual(["Worker"]);

		fake.deliver(hubPresenceTopic("team", "Worker", 7), Buffer.alloc(0));
		roster = await client!.roster();
		expect(roster).toEqual([]);
		client!.close();
	});

	it("delivery filtering honors agentId but never trusts a cross-host PID alone", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		const fake = fakes[0]!;
		const delivered: string[] = [];
		client!.onDelivery(msg => delivered.push(msg.body));

		fake.deliver(
			hubFramesTopic("team"),
			`${JSON.stringify({ type: "publish", msg: { id: "m1", from: "a", to: "b", body: "nope", ts: 1 }, targets: [{ agentId: "Worker" }] })}\n`,
		);
		expect(delivered).toEqual([]);

		fake.deliver(
			hubFramesTopic("team"),
			`${JSON.stringify({ type: "publish", msg: { id: "m2", from: "a", to: "Main", body: "hello", ts: 2 }, targets: [{ agentId: "Main" }] })}\n`,
		);
		expect(delivered).toEqual(["hello"]);

		for (const [n, pid] of [
			[3, 9999],
			[4, 4242],
		] as const) {
			fake.deliver(
				hubFramesTopic("team"),
				`${JSON.stringify({ type: "publish", msg: { id: `m${n}`, from: "a", to: "Main", body: "unsafe pid", ts: n }, targets: [{ agentId: "Main", pid }] })}\n`,
			);
		}
		expect(delivered).toEqual(["hello"]);
		client!.close();
	});

	it("same agent and PID on two fake hosts remain independently addressable", async () => {
		const broker = new FakeHubBroker();
		const sessionA = "11111111-1111-4111-8111-111111111111";
		const sessionB = "22222222-2222-4222-8222-222222222222";
		const sessionC = "33333333-3333-4333-8333-333333333333";
		const a = await connectPeer(broker, { sessionId: sessionA });
		const b = await connectPeer(broker, { sessionId: sessionB });
		const c = await connectPeer(broker, { sessionId: sessionC, pid: 9000 });
		expect(a).not.toBeNull();
		expect(b).not.toBeNull();
		expect(c).not.toBeNull();
		expect(new Set(broker.clientIds)).toEqual(
			new Set([`omp-team-Main-${sessionA}`, `omp-team-Main-${sessionB}`, `omp-team-Main-${sessionC}`]),
		);
		expect(fakes[1]!.connectArgs.willTopic).toBe(`hub/team/presence/Main:${sessionB}`);

		expect(await a!.roster()).toEqual([
			expect.objectContaining({ sessionId: sessionB, pid: 4242 }),
			expect.objectContaining({ sessionId: sessionC, pid: 9000 }),
		]);
		const deliveryA: string[] = [];
		const deliveryB: string[] = [];
		const deliveryC: string[] = [];
		a!.onDelivery(msg => deliveryA.push(msg.body));
		b!.onDelivery(msg => deliveryB.push(msg.body));
		c!.onDelivery(msg => deliveryC.push(msg.body));

		const result = await a!.publish({ id: "only-b", from: "Main", to: "Main", body: "one host", ts: 1 }, [
			{ project: "proj-a", agentId: "Main", sessionId: sessionB },
		]);
		expect(result).toEqual({ results: [{ to: "Main", ok: true }] });
		expect(deliveryA).toEqual([]);
		expect(deliveryB).toEqual(["one host"]);
		expect(deliveryC).toEqual([]);
		const sent = fakes[0]!
			.lastFrames()
			.find((frame): frame is Extract<HubClientFrame, { type: "publish" }> => frame.type === "publish");
		expect(sent?.msg.fromSessionId).toBe(sessionA);

		const requestsB: string[] = [];
		const requestsC: string[] = [];
		b!.onRequest(async (msg, from) => {
			requestsB.push(`${msg.fromSessionId}:${from}`);
			return { id: "answer-b", from: "Main", to: "Main", body: "reply from B", ts: 3 };
		});
		c!.onRequest(async () => {
			requestsC.push("unexpected");
			return null;
		});
		const response = await a!.request({ id: "rpc-b", from: "Main", to: "Main", body: "question", ts: 2 }, [
			{ project: "proj-a", agentId: "Main", sessionId: sessionB },
		]);
		expect(response?.msg.body).toBe("reply from B");
		expect(response?.msg.fromSessionId).toBe(sessionB);
		expect(requestsB).toEqual([`${sessionA}:Main`]);
		expect(requestsC).toEqual([]);

		// Legacy PID-only addressing cannot be made safe by a momentarily
		// unique-looking roster: both same-PID hosts reject even their own PID.
		for (const pid of [4242, 9000]) {
			const frame = {
				type: "request",
				id: `legacy-${pid}`,
				msg: { id: `legacy-msg-${pid}`, from: "Main", to: "Main", body: "ambiguous", ts: 4 },
				targets: [{ project: "proj-a", agentId: "Main", pid }],
				fromProject: "proj-a",
			};
			await fakes[0]!.publishAsync(hubFramesTopic("team"), `${JSON.stringify(frame)}\n`);
		}
		// Manual peer request handlers are synchronous until their first await;
		// queue a deterministic fallback assertion and flush the microtask queue.
		await Promise.resolve();
		expect(requestsB).toEqual([`${sessionA}:Main`]);
		expect(requestsC).toEqual([]);

		a!.close();
		b!.close();
		c!.close();
	});

	it("missing/invalid session ids retain one process UUID across client recreation", async () => {
		const broker = new FakeHubBroker();
		const a = await connectPeer(broker, {});
		broker.disconnect(fakes[0]!);
		const b = await connectPeer(broker, { sessionId: "not a session!" });
		expect(a).not.toBeNull();
		expect(b).not.toBeNull();
		const tokenA = endpointId(fakes[0]!);
		const tokenB = endpointId(fakes[1]!);
		expect(tokenA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(tokenB).toBe(tokenA);
		expect(fakes[0]!.connectArgs.clientId).toBe(`omp-team-Main-${tokenA}`);
		expect(fakes[1]!.connectArgs.clientId).toBe(`omp-team-Main-${tokenB}`);
		expect(
			JSON.parse(fakes[0]!.published.find(entry => entry.topic.includes("/presence/") && entry.payload)!.payload)
				.pid,
		).toBe(4242);
		await a!.publish({ id: "anon", from: "Main", to: "Main", body: "reply token", ts: 1 }, [
			{ agentId: "Main", sessionId: tokenB },
		]);
		const sent = fakes[0]!
			.lastFrames()
			.find((frame): frame is Extract<HubClientFrame, { type: "publish" }> => frame.type === "publish");
		expect(sent?.msg.fromSessionId).toBe(tokenA);
		a!.close();
		b!.close();
	});

	it("publish fans out on the frames topic and matching peers ack by frame id", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		const fake = fakes[0]!;

		const pending = client!.publish({ id: "req-1", from: "Main", to: "Worker", body: "ping", ts: 1 }, [
			{ agentId: "Worker" },
		]);
		await Bun.sleep(10);
		const publishFrame = fake.lastFrames().find(frame => frame.type === "publish");
		expect(publishFrame).toBeDefined();

		// The Worker peer (not us) answers with an ack correlated by frame id.
		fake.deliver(
			hubFramesTopic("team"),
			`${JSON.stringify({ type: "publishAck", id: "req-1", results: [{ to: "Worker", ok: true }] })}\n`,
		);
		const result = await pending;
		expect(result).toEqual({ results: [{ to: "Worker", ok: true }] });

		// Self-echo of our own publish frame must not deliver to ourselves.
		const delivered: string[] = [];
		client!.onDelivery(msg => delivered.push(msg.body));
		fake.deliver(hubFramesTopic("team"), `${JSON.stringify(publishFrame)}\n`);
		expect(delivered).toEqual([]);
		client!.close();
	});

	it("publish with no matching peer resolves null on timeout", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		const result = await client!.publish({ id: "req-2", from: "Main", to: "Ghost", body: "anyone?", ts: 2 }, [
			{ agentId: "Ghost" },
		]);
		expect(result).toBeNull();
		client!.close();
	}, 5_000);

	it("receive-side matching acks the sender back", async () => {
		const me = identity({ agentId: "Main", pid: 4242 });
		const client = await MqttHubClient.connect({ url: "mqtt://u:p@broker.local:1883", area: "team", identity: me });
		const fake = fakes[0]!;
		client!.onDelivery(() => {});

		// Another peer's publish addressed to us (frame id unknown to us → not self-echo).
		fake.deliver(
			hubFramesTopic("team"),
			`${JSON.stringify({ type: "publish", msg: { id: "peer-1", from: "Worker", to: "Main", body: "hi", ts: 5 }, targets: [{ agentId: "Main" }] })}\n`,
		);
		await Bun.sleep(10);
		const ack = fake.lastFrames().find(frame => frame.type === "publishAck");
		expect(ack).toEqual({ type: "publishAck", id: "peer-1", results: [{ to: "Main", ok: true }] });
		client!.close();
	});

	it("setStatus republishes retained presence with the new status", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		const fake = fakes[0]!;
		await client!.setStatus("idle", "waiting on tests");
		const row = fake.published.filter(entry => entry.topic === `hub/team/presence/Main:${endpointId(fake)}`).pop();
		expect(row!.retain).toBe(true);
		expect(JSON.parse(row!.payload).status).toBe("idle");
		expect(JSON.parse(row!.payload).activity).toBe("waiting on tests");
		client!.close();
	});

	it("broker close invokes the onClose handler", async () => {
		const client = await MqttHubClient.connect({
			url: "mqtt://u:p@broker.local:1883",
			area: "team",
			identity: identity(),
		});
		let closed = 0;
		client!.onClose(() => closed++);
		fakes[0]!.simulateClose();
		expect(closed).toBe(1);
		client!.close();
	});
});

describe("resolveHubArea truth table", () => {
	it("trims whitespace", () => {
		expect(resolveHubArea("  fleet  ")).toBe("fleet");
	});
	it("empty and whitespace-only fall back to default", () => {
		expect(resolveHubArea("")).toBe("default");
		expect(resolveHubArea("   ")).toBe("default");
		expect(resolveHubArea("\t\n")).toBe("default");
	});
	it("explicit value wins over default", () => {
		expect(resolveHubArea("prod")).toBe("prod");
	});
});

describe("topic helpers", () => {
	it("frames topic is area-namespaced", () => {
		expect(hubFramesTopic("fleet")).toBe("hub/fleet/frames");
	});
	it("presence topic is area + agentId namespaced", () => {
		expect(hubPresenceTopic("fleet", "Main", 4242)).toBe("hub/fleet/presence/Main:4242");
	});
});

describe("stuck-socket watchdog", () => {
	beforeEach(() => {
		installFactory();
	});

	it("withholds heartbeats and forces exactly one reconnect on a stuck outbound buffer", async () => {
		jest.useFakeTimers();
		let client: MqttHubClient | null = null;
		try {
			client = await MqttHubClient.connect({
				url: "mqtt://alice:secret@broker.local:1883",
				area: "team",
				identity: identity(),
			});
			expect(client).not.toBeNull();
			const fake = fakes[0]!;
			const presencePublishes = () =>
				fake.published.filter(entry => entry.topic.startsWith("hub/team/presence/")).length;
			const baseline = presencePublishes();
			fake.stream = { writableLength: 128 * 1024 };

			// First stuck heartbeat: no publish, no teardown yet.
			jest.advanceTimersByTime(30_000);
			expect(fake.endForced).toEqual([]);
			expect(presencePublishes()).toBe(baseline);

			// Second stuck heartbeat: forced destroy, interval cleared, no re-fire.
			jest.advanceTimersByTime(30_000);
			expect(fake.endForced).toEqual([true]);
			jest.advanceTimersByTime(90_000);
			expect(fake.endForced).toEqual([true]);
			expect(presencePublishes()).toBe(baseline);
		} finally {
			jest.useRealTimers();
			client?.close();
		}
	});

	it("keeps heartbeating while the buffer stays under the limit", async () => {
		jest.useFakeTimers();
		let client: MqttHubClient | null = null;
		try {
			client = await MqttHubClient.connect({
				url: "mqtt://alice:secret@broker.local:1883",
				area: "team",
				identity: identity(),
			});
			expect(client).not.toBeNull();
			const fake = fakes[0]!;
			fake.stream = { writableLength: 512 };
			jest.advanceTimersByTime(30_000);
			jest.advanceTimersByTime(30_000);
			expect(fake.endForced).toEqual([]);
			const heartbeats = fake.published.filter(entry => entry.topic.startsWith("hub/team/presence/")).length;
			expect(heartbeats).toBe(3); // initial republish + two heartbeats
		} finally {
			jest.useRealTimers();
			client?.close();
		}
	});
});
