import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { logger } from "@oh-my-pi/pi-utils";

/**
 * FIONREAD ioctl request per Unix platform: number of bytes readable in the
 * tty input queue without consuming them.
 */
const FIONREAD_REQUEST: Partial<Record<NodeJS.Platform, bigint>> = {
	darwin: 0x4004_667fn,
	linux: 0x541bn,
};

type TtyIoctl = (fd: number, request: bigint, out: Pointer) => number;
type FdRead = (fd: number, buf: Pointer, count: bigint) => bigint;
interface TtyNative {
	ioctl: TtyIoctl;
	read: FdRead;
}

let ttyNative: TtyNative | null | undefined;

function loadTtyNative(platform: NodeJS.Platform): TtyNative | null {
	const request = FIONREAD_REQUEST[platform];
	if (!request) return null;
	if (ttyNative === undefined) {
		try {
			const libc = dlopen(platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
				ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
				// POSIX read(2) takes a size_t and returns a signed ssize_t. Bun
				// represents both 64-bit arguments and results as bigint.
				read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
			});
			ttyNative = {
				ioctl: libc.symbols.ioctl as TtyIoctl,
				read: libc.symbols.read as unknown as FdRead,
			};
		} catch {
			ttyNative = null;
		}
	}
	return ttyNative;
}

export type StdinQueueProbe =
	| { readonly bytes: number; readonly error?: unknown }
	| { readonly bytes: -1; readonly error: unknown };
export type StdinQueueRead = {
	readonly status: "ok" | "stopped" | "eof" | "read-error" | "delivery-error";
	readonly bytes: number;
	readonly error?: unknown;
};

/** Injectable syscall surface; tests exercise the real queue/drain implementation without libc. */
export interface StdinQueueNative {
	ioctl(fd: number, request: bigint, out: Int32Array): number;
	read(fd: number, buffer: Uint8Array): bigint;
}

export interface StdinQueue {
	probe(): StdinQueueProbe;
	read(handler: (data: string) => void, canContinue: () => boolean): StdinQueueRead;
	reset(): void;
}

/**
 * Per-owner kernel queue access. Decoder state, buffers, and the descriptor
 * never leak between ProcessTerminalInput instances or lifecycle epochs.
 */
export class TtyInputQueue implements StdinQueue {
	readonly #fd: number;
	readonly #platform: NodeJS.Platform;
	readonly #native: StdinQueueNative | undefined;
	readonly #queueSize = new Int32Array(1);
	readonly #buffer = new Uint8Array(4096);
	#decoder = new TextDecoder();

	constructor(options: { fd: number; platform: NodeJS.Platform; native?: StdinQueueNative }) {
		this.#fd = options.fd;
		this.#platform = options.platform;
		this.#native = options.native;
	}

	#syscalls(): StdinQueueNative | null {
		if (this.#fd < 0 || !FIONREAD_REQUEST[this.#platform]) return null;
		if (this.#native) return this.#native;
		const native = loadTtyNative(this.#platform);
		if (!native) return null;
		return {
			ioctl: (fd, request, out) => {
				const outPtr = ptr(out);
				if (!outPtr) throw new Error("could not allocate FIONREAD result pointer");
				return native.ioctl(fd, request, outPtr);
			},
			read: (fd, buffer) => {
				const bufferPtr = ptr(buffer);
				if (!bufferPtr) throw new Error("could not allocate direct-read buffer pointer");
				return native.read(fd, bufferPtr, BigInt(buffer.length));
			},
		};
	}

	probe(): StdinQueueProbe {
		try {
			const native = this.#syscalls();
			if (!native) return { bytes: -1, error: new Error("FIONREAD is unavailable") };
			const request = FIONREAD_REQUEST[this.#platform]!;
			if (native.ioctl(this.#fd, request, this.#queueSize) !== 0) {
				return { bytes: -1, error: new Error("FIONREAD failed") };
			}
			return { bytes: this.#queueSize[0] ?? 0 };
		} catch (error) {
			return { bytes: -1, error };
		}
	}

	/**
	 * Drain without blocking, delivering incrementally decoded UTF-8. The
	 * ownership callback is checked before reading and immediately after each
	 * synchronous application delivery, so stop/start invalidates this drain.
	 */
	read(handler: (data: string) => void, canContinue: () => boolean): StdinQueueRead {
		let delivered = 0;
		while (canContinue()) {
			const queued = this.probe();
			if (queued.bytes < 0) return { status: "read-error", bytes: delivered, error: queued.error };
			if (queued.bytes === 0) return { status: "ok", bytes: delivered };
			let n: number;
			try {
				const native = this.#syscalls();
				if (!native) return { status: "read-error", bytes: delivered, error: new Error("read(2) is unavailable") };
				// Convert only after checking the signed result: never feed a
				// negative bigint to Uint8Array.subarray or claim it as delivery.
				const result = native.read(this.#fd, this.#buffer.subarray(0, Math.min(queued.bytes, this.#buffer.length)));
				if (result < 0n) {
					return { status: "read-error", bytes: delivered, error: new Error(`read(2) failed (${result})`) };
				}
				if (result === 0n) return { status: "eof", bytes: delivered };
				n = Number(result);
				if (!Number.isSafeInteger(n) || n > this.#buffer.length) {
					return {
						status: "read-error",
						bytes: delivered,
						error: new Error(`invalid read(2) result (${result})`),
					};
				}
			} catch (error) {
				return { status: "read-error", bytes: delivered, error };
			}
			delivered += n;
			let text: string;
			try {
				text = this.#decoder.decode(this.#buffer.subarray(0, n), { stream: true });
			} catch (error) {
				return { status: "delivery-error", bytes: delivered, error };
			}
			if (!text) continue;
			try {
				handler(text);
			} catch (error) {
				return { status: "delivery-error", bytes: delivered, error };
			}
			if (!canContinue()) return { status: "stopped", bytes: delivered };
		}
		return { status: "stopped", bytes: delivered };
	}

	reset(): void {
		this.#decoder = new TextDecoder();
	}
}

/** Optional stdin recovery wiring, injectable for deterministic lifecycle tests. */
export interface StdinStallOptions {
	readonly queue: StdinQueue;
	readonly clock: {
		now(): number;
		schedule(ms: number, fn: () => void): () => void;
	};
	readonly stdin: {
		on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
		off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
		resume(): unknown;
		pause(): unknown;
	};
	readonly onData: (chunk: Buffer | string) => void;
	readonly isStarted: () => boolean;
	readonly onDisconnect: (reason: string) => void;
	readonly log?: {
		warn(message: string, context?: Record<string, unknown>): void;
		error(message: string, context?: Record<string, unknown>): void;
	};
}

/**
 * One self-rescheduling recovery poll per input lifecycle. A generation is
 * bumped before every cancellation, including cancellation from synchronous
 * direct delivery. Old ticks can therefore never reattach, resume, schedule,
 * or cancel work belonging to a later start.
 */
export class StdinStallRecovery {
	readonly #options: StdinStallOptions;
	readonly #state = new StdinStallWatchdog();
	readonly #log: NonNullable<StdinStallOptions["log"]>;
	#generation = 0;
	#cancel: (() => void) | undefined;
	#lastDataMs = 0;
	#adopted = false;
	#failedProbes = 0;
	#failedReads = 0;
	#recoveryFailed = false;

	constructor(options: StdinStallOptions) {
		this.#options = options;
		this.#log = options.log ?? { warn: logger.warn, error: logger.error };
	}

	readonly onData = (chunk: Buffer | string): void => {
		this.#lastDataMs = this.#options.clock.now();
		this.#options.onData(chunk);
	};

	arm(): void {
		this.disarm();
		if (!this.#options.isStarted()) return;
		const generation = this.#generation;
		this.#lastDataMs = this.#options.clock.now();
		this.#schedule(generation, STDIN_STALL_POLL_MS);
	}

	disarm(): void {
		++this.#generation;
		const cancel = this.#cancel;
		this.#cancel = undefined;
		cancel?.();
		this.#state.reset();
		this.#options.queue.reset();
		this.#adopted = false;
		this.#failedProbes = 0;
		this.#failedReads = 0;
		this.#recoveryFailed = false;
	}

	#live(generation: number): boolean {
		return generation === this.#generation && this.#options.isStarted();
	}

	#schedule(generation: number, delay: number): void {
		if (!this.#live(generation) || this.#cancel) return;
		let fired = false;
		const cancel = this.#options.clock.schedule(delay, () => {
			if (fired || this.#cancel !== cancel || !this.#live(generation)) return;
			fired = true;
			this.#cancel = undefined;
			try {
				this.#tick(generation);
			} catch (error) {
				this.#log.error("stdin stall watchdog tick failed", { error: String(error) });
				// A stream-listener exception must not silently kill subsequent
				// polling or make a recovery failure escape its tick.
				if (this.#live(generation)) this.#disarmPoll(generation);
			} finally {
				// One timer per generation, but continuously rescheduled while
				// that generation owns the input. #tick returns during synchronous
				// stop/restart; the generation check blocks stale rescheduling.
				if (this.#live(generation)) {
					this.#schedule(generation, this.#adopted ? STDIN_ADOPTED_POLL_MS : STDIN_STALL_POLL_MS);
				}
			}
		});
		this.#cancel = cancel;
	}

	#disarmPoll(generation: number): void {
		if (!this.#live(generation)) return;
		++this.#generation;
		this.#cancel?.();
		this.#cancel = undefined;
	}

	#tick(generation: number): void {
		if (!this.#live(generation)) return;
		if (this.#adopted || this.#recoveryFailed) {
			if (this.#adopted) this.#delivery(generation);
			return;
		}
		const queued = this.#options.queue.probe();
		if (!this.#live(generation)) return;
		if (queued.bytes < 0) {
			this.#failedProbes++;
			this.#log.warn("stdin stall watchdog: queue probe failed", { error: String(queued.error) });
			if (this.#failedProbes >= 3) this.#disarmPoll(generation);
			return;
		}
		const action = this.#state.sample(queued.bytes, this.#lastDataMs, this.#options.clock.now());
		if (action === "none") {
			this.#failedProbes = 0;
			return;
		}
		this.#log.warn("stdin stall watchdog: reader stopped consuming; re-arming", {
			action,
			queued: queued.bytes,
		});
		if (action === "resume") {
			this.#softRecover(generation);
			return;
		}
		// Delivery can synchronously stop/drain/restart the input. Never touch
		// the stream again unless this generation still owns it.
		try {
			this.#options.stdin.pause();
			this.#options.stdin.off("data", this.#options.onData);
			if (!this.#live(generation)) return;
			const direct = this.#delivery(generation);
			if (!this.#live(generation)) return;
			if (action === "adopt" && direct && !this.#recoveryFailed) {
				this.#adopted = true;
			} else {
				this.#options.stdin.on("data", this.#options.onData);
				this.#options.stdin.resume();
			}
		} catch (error) {
			this.#failRecovery(error);
		}
	}

	#softRecover(generation: number): void {
		if (!this.#live(generation)) return;
		try {
			this.#options.stdin.pause();
			this.#options.stdin.resume();
		} catch (error) {
			this.#failRecovery(error);
		}
	}

	#delivery(generation: number): boolean {
		if (!this.#live(generation)) return false;
		const result = this.#options.queue.read(this.onData, () => this.#live(generation));
		if (!this.#live(generation)) return false;
		if (result.bytes > 0) {
			this.#log.warn("stdin stall watchdog: delivered queued input directly", { delivered: result.bytes });
		}
		if (result.status === "stopped") return false;
		if (result.status === "eof") {
			this.#options.onDisconnect("stdin ended");
			return false;
		}
		if (result.status === "delivery-error") {
			this.#failRecovery(result.error);
			return false;
		}
		if (result.status === "read-error") {
			this.#failedReads++;
			this.#log.error("stdin stall watchdog: direct read failed", {
				error: String(result.error),
				delivered: result.bytes,
				failures: this.#failedReads,
			});
			if (this.#failedReads >= 3 || !this.#adopted) this.#adopted = false;
			return false;
		}
		this.#failedReads = 0;
		return true;
	}

	#failRecovery(error: unknown): void {
		this.#recoveryFailed = true;
		this.#log.error("stdin stall watchdog recovery failed", { error: String(error) });
	}
}

/**
 * Liveness window for {@link StdinStallWatchdog}: no data event and no queue
 * progress for this long with bytes readable means a dead stream pump.
 */
const STDIN_STALL_TIMEOUT_MS = 1_500;
/**
 * Liveness window once an episode has opened: a pump that died once gets
 * re-detected at this tightened window so each keystroke batch costs at most
 * this much lag even if recovery never fully takes.
 */
const STDIN_STALL_FAST_TIMEOUT_MS = 300;
/** Stalls within one episode before escalating to a listener re-attach. */
const STDIN_STALL_SOFT_REARMS = 2;
/**
 * Stalls within one episode before the watchdog stops trusting the stream
 * entirely and adopts the input pump itself (direct read(2) polling).
 */
const STDIN_STALL_ADOPT_AFTER = 4;
/**
 * Sustained liveness required to close an episode. A single drained sample
 * must NOT close it: bun's `resume()` performs exactly one catch-up read
 * (verified by strace: `read(fd, …) = 1; read(fd, …) = -1 EAGAIN` with no
 * epoll re-registration), so a broken pump alternates stall→one drain→stall —
 * resetting on the drain would cap the response at soft re-arms forever and
 * the escalation would never run.
 */
const STDIN_STALL_EPISODE_COOLDOWN_MS = 30_000;
/**
 * Cadence at which ProcessTerminal samples the kernel tty input queue. One
 * ioctl per tick; sized for the fast window above.
 */
const STDIN_STALL_POLL_MS = 150;
/**
 * Cadence of the adopted direct pump: once the stream has proven unusable,
 * input latency is one tick.
 */
const STDIN_ADOPTED_POLL_MS = 50;

/**
 * Bounds how long bytes may sit readable in the kernel tty input queue with
 * the JS stream emitting no `data` events before the stream pump is declared
 * dead, and escalates recovery: pause+resume first, then dropping and
 * re-adding the data listener.
 *
 * Heavyweight `omp --resume` sessions have frozen under real multiplexer
 * panes with exactly this signature: keystrokes queued in the kernel,
 * `process.stdin` reporting healthy (not paused, listener attached, not
 * ended/destroyed), and no disconnect logged — the read pump simply stopped
 * consuming. strace of a live corpse showed the real stdin fd (a read-only
 * pty dup, not fd 0) with no epoll registration at all in the dead state:
 * `pause()` never deregisters, `resume()` performs one speculative read and
 * stops, so each keystroke batch wedges until something re-arms the pump.
 *
 * Stalls are grouped into episodes: the first stalls answer with soft
 * `pause()+resume()` re-arms, repeated stalls escalate to a listener
 * re-attach, and an episode only closes after `cooldownMs` of *sustained*
 * liveness — a single drained sample deliberately does not close it (the
 * catch-up read always produces one). While an episode is open the detection
 * window tightens to `fastStallMs` so a pump that keeps dying costs the user
 * sub-second keystroke lag instead of `stallMs` per batch. Unlike
 * {@link StdoutStallWatchdog} this never tears the terminal down: input loss
 * is recoverable by re-arming, and the kernel queue preserves every byte the
 * user typed meanwhile.
 */
export class StdinStallWatchdog {
	#prevQueued = 0;
	#stalledSinceMs = Number.NaN;
	#healthySinceMs = Number.NaN;
	#stallsInEpisode = 0;
	#inEpisode = false;

	/**
	 * @param stallMs liveness window without queue progress or a data event.
	 * @param softRearms stalls within an episode answered with pause+resume
	 * before escalating to a listener re-attach.
	 * @param fastStallMs tightened liveness window while an episode is open.
	 * @param cooldownMs sustained liveness required to close an episode.
	 */
	constructor(
		private readonly stallMs: number = STDIN_STALL_TIMEOUT_MS,
		private readonly softRearms: number = STDIN_STALL_SOFT_REARMS,
		private readonly fastStallMs: number = STDIN_STALL_FAST_TIMEOUT_MS,
		private readonly cooldownMs: number = STDIN_STALL_EPISODE_COOLDOWN_MS,
	) {}

	/**
	 * Feed the kernel-queue byte count, the timestamp of the last `data`
	 * event, and the clock. Returns the recovery action: "none" while any
	 * liveness signal holds (queue empty, queue draining, or data flowing),
	 * "resume" for the first soft re-arms of an episode, "reattach" once
	 * stalls repeat within one, and "adopt" when the episode proves the
	 * stream unusable — the caller then becomes the input pump itself.
	 */
	sample(queued: number, lastDataMs: number, nowMs: number): "none" | "resume" | "reattach" | "adopt" {
		const windowMs = this.#inEpisode ? this.fastStallMs : this.stallMs;
		const alive = queued <= 0 || queued < this.#prevQueued || nowMs - lastDataMs < windowMs;
		this.#prevQueued = Math.max(queued, 0);
		if (alive) {
			// Outside an episode the observation window restarts on liveness;
			// inside one it deliberately persists, so a re-stall fires at the
			// fast window (the catch-up read only ever yields one drain).
			if (!this.#inEpisode) this.#stalledSinceMs = Number.NaN;
			if (Number.isNaN(this.#healthySinceMs)) this.#healthySinceMs = nowMs;
			if (this.#inEpisode && queued <= 0 && nowMs - this.#healthySinceMs >= this.cooldownMs) {
				this.#inEpisode = false;
				this.#stallsInEpisode = 0;
				// The next stall must open its own observation window; leaving
				// the old clock would fire it on the first stalled sample.
				this.#stalledSinceMs = Number.NaN;
			}
			return "none";
		}
		this.#healthySinceMs = Number.NaN;
		if (Number.isNaN(this.#stalledSinceMs)) this.#stalledSinceMs = nowMs;
		if (nowMs - this.#stalledSinceMs < windowMs) return "none";
		this.#stalledSinceMs = nowMs;
		this.#inEpisode = true;
		this.#stallsInEpisode++;
		if (this.#stallsInEpisode <= this.softRearms) return "resume";
		return this.#stallsInEpisode < STDIN_STALL_ADOPT_AFTER ? "reattach" : "adopt";
	}
	/** Reader healthy again or terminal torn down: forget the episode. */
	reset(): void {
		this.#prevQueued = 0;
		this.#stalledSinceMs = Number.NaN;
		this.#healthySinceMs = Number.NaN;
		this.#stallsInEpisode = 0;
		this.#inEpisode = false;
	}
}

export { STDIN_ADOPTED_POLL_MS, STDIN_STALL_POLL_MS };
