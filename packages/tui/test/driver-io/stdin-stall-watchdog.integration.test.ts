import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { ProcessTerminalInput } from "../../src/driver/process";
import {
	StdinStallRecovery,
	TtyInputQueue,
	type StdinQueueNative,
} from "../../src/driver/process/stdin-stall-watchdog";
import { FakeClock } from "./fake-clock";

class Stdin extends EventEmitter {
	readonly isTTY = true;
	readonly fd = 42;
	isRaw = false;
	paused = true;
	resumeError: unknown;
	pauseError: unknown;
	resumes = 0;
	pauses = 0;

	setRawMode(mode: boolean): this {
		this.isRaw = mode;
		return this;
	}

	resume(): this {
		if (this.resumeError) throw this.resumeError;
		this.paused = false;
		this.resumes++;
		return this;
	}

	pause(): this {
		if (this.pauseError) throw this.pauseError;
		this.paused = true;
		this.pauses++;
		return this;
	}
}

class NativeFixture {
	data = Buffer.from("x");
	probeResult = 1;
	readResult = 1n;
	readError: unknown;
	probeError: unknown;
	drain = true;
	reads = 0;
	probes = 0;
	readonly native: StdinQueueNative = {
		ioctl: (_fd, _request, out): number => {
			this.probes++;
			if (this.probeError) throw this.probeError;
			out[0] = this.probeResult;
			return 0;
		},
		read: (_fd, buffer): bigint => {
			this.reads++;
			if (this.readError) throw this.readError;
			buffer.set(this.data);
			const result = this.readResult;
			if (this.drain && result > 0n) this.probeResult = 0;
			return result;
		},
	};
}

function recoveryFixture(stdin: Stdin, native = new NativeFixture(), onData?: (chunk: Buffer | string) => void) {
	const clock = new FakeClock();
	const queue = new TtyInputQueue({ fd: 42, platform: "linux", native: native.native });
	const delivered: (Buffer | string)[] = [];
	const disconnects: string[] = [];
	const recovery = new StdinStallRecovery({
		queue,
		clock,
		stdin,
		onData: chunk => {
			delivered.push(chunk);
			onData?.(chunk);
		},
		isStarted: () => true,
		onDisconnect: reason => disconnects.push(reason),
	});
	return { clock, native, queue, recovery, delivered, disconnects };
}

describe("stdin watchdog direct recovery", () => {
	it("stops a synchronous application stop without queued leftovers", async () => {
		const clock = new FakeClock();
		const stdin = new Stdin();
		const native = new NativeFixture();
		native.drain = false;
		const queue = new TtyInputQueue({ fd: 42, platform: "linux", native: native.native });
		const input = new ProcessTerminalInput(
			{ write: () => {} },
			{
				stdin,
				stdout: Object.assign(new EventEmitter(), { columns: 80, rows: 24 }),
				events: new EventEmitter(),
				clock,
				env: {},
				platform: "linux",
				stdinStallQueue: () => queue,
			},
		);
		let stopped = false;
		input.onInput(() => {
			stopped = true;
			input.stop();
		});
		const starting = input.start();
		stdin.emit("data", Buffer.from("\x1b[?62;22c\x1b[?62;22c\x1b[?62;22c"));
		await starting;
		for (let i = 0; i < 60 && !stopped; i++) clock.advance(150);
		expect(stopped).toBe(true);
		expect(native.reads).toBe(1);
		clock.advance(10000);
		expect(native.reads).toBe(1);
		expect(stdin.paused).toBe(true);
		expect(stdin.listenerCount("data")).toBe(0);
	});

	it("returns EOF, errors and negative reads without consuming a second chunk", () => {
		const native = new NativeFixture();
		const queue = new TtyInputQueue({ fd: 42, platform: "linux", native: native.native });
		native.readResult = 0n;
		expect(
			queue.read(
				() => {},
				() => true,
			),
		).toEqual({ status: "eof", bytes: 0 });
		native.readResult = -1n;
		expect(
			queue.read(
				() => {},
				() => true,
			).status,
		).toBe("read-error");
		native.readError = new Error("EIO");
		expect(
			queue.read(
				() => {},
				() => true,
			),
		).toEqual({ status: "read-error", bytes: 0, error: native.readError });
		native.readError = undefined;
		native.readResult = 1n;
		expect(
			queue.read(
				() => {
					throw new Error("listener");
				},
				() => true,
			).status,
		).toBe("delivery-error");
		native.probeError = new Error("ENXIO");
		expect(
			queue.read(
				() => {},
				() => true,
			),
		).toEqual({ status: "read-error", bytes: 0, error: native.probeError });
		expect(
			queue.read(
				() => {},
				() => false,
			),
		).toEqual({ status: "stopped", bytes: 0 });
	});

	it("preserves split UTF-8 across native reads", () => {
		const native = new NativeFixture();
		native.data = Buffer.from([0xe2]);
		const queue = new TtyInputQueue({ fd: 42, platform: "linux", native: native.native });
		const chunks: string[] = [];
		expect(
			queue.read(
				chunk => chunks.push(chunk),
				() => true,
			),
		).toEqual({ status: "ok", bytes: 1 });
		expect(chunks).toEqual([]);
		native.probeResult = 2;
		native.data = Buffer.from([0x82, 0xac]);
		native.readResult = 2n;
		queue.read(
			chunk => chunks.push(chunk),
			() => true,
		);
		expect(chunks.join("")).toBe("€");
	});

	it("keeps ordinary recovery reattach exceptions inside the timer and owns rescheduling", () => {
		const stdin = new Stdin();
		const native = new NativeFixture();
		const { clock, recovery, disconnects } = recoveryFixture(stdin, native);
		recovery.arm();
		native.probeResult = 2;
		const oldListener = () => {};
		stdin.on("data", oldListener);
		const failingOff = stdin.off.bind(stdin);
		stdin.off = function (event, listener) {
			if (event === "data" && listener === oldListener) return this;
			throw new Error("reattach failed");
		};
		for (let i = 0; i < 20 && disconnects.length === 0; i++) clock.advance(150);
		expect(disconnects.length).toBeLessThanOrEqual(1);
		recovery.disarm();
		stdin.off = failingOff;
		stdin.off("data", oldListener);
		expect(native.reads).toBe(0);
	});

	it("does no native reads when normal input resets the poll, and all later ticks stop", () => {
		const stdin = new Stdin();
		const native = new NativeFixture();
		const { clock, recovery } = recoveryFixture(stdin, native);
		const onData = (chunk: Buffer | string) => recovery.onData(chunk);
		stdin.on("data", onData);
		recovery.arm();
		stdin.emit("data", "ordinary");
		clock.advance(150);
		expect(native.probes).toBe(1);
		expect(native.reads).toBe(0);
		recovery.disarm();
		stdin.off("data", onData);
		clock.advance(10000);
		expect(native.probes).toBe(1);
		expect(native.reads).toBe(0);
	});

	it("preserves a direct stream application stop and never reattaches it", () => {
		const stdin = new Stdin();
		const native = new NativeFixture();
		const { clock, recovery, delivered, disconnects } = recoveryFixture(stdin, native, () => {
			recovery.disarm();
		});
		recovery.arm();
		native.probeResult = 2;
		for (let i = 0; i < 50 && native.reads === 0; i++) clock.advance(150);
		expect(native.reads).toBe(1);
		expect(delivered).toEqual(["x"]);
		expect(disconnects).toEqual([]);
		clock.advance(10000);
		expect(native.reads).toBe(1);
		expect(stdin.paused).toBe(true);
	});
});
