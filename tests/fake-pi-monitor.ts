/**
 * The fake pi-monitor: the `monitor` tool's watch as pi-monitor ≥ aa0f9d5 has it (its watch-core.ts, event-buffer.ts and policy.ts),
 * over a virtual clock — a test spreads a job's lines over minutes without waiting.
 *
 * Every line the job prints is pushed and recorded in the tail ring: the last 15 lines the watch saw, delivered or not.
 * Unless the watch is `untilExit`, the pushed lines are also pending and go out as an events notice (`final: false`) at the
 * first of: 2 s after the last new line, 30 s after the first pending one (the debounce). The exit delivers the ONE final
 * notice with the whole ring, whatever went out before. Under `untilExit` nothing is pending: the final notice is the only one.
 */
export const MONITOR_TAIL_LINES = 15;
/** pi-monitor's debounce: the pending lines go out 2 s after the last new one (the job's pause after a protocol line is longer). */
export const MONITOR_FLUSH_MS = 2_000;
const FLUSH_MS = MONITOR_FLUSH_MS;
const MAX_WAIT_MS = 30_000;
const LINE_CHARS = 500;

export interface FakeNotice {
	final: boolean;
	/** How the job ended — the final notice only. */
	reason?: string;
	/** The notice's lines: its pending events, or the tail ring for the final one. */
	lines: string[];
}

/** What the tool passed to the monitor: the fake reads `untilExit` only — absent since #86. */
export interface MonitorCall {
	untilExit?: boolean;
	[key: string]: unknown;
}

export interface FakeWatch {
	/** Every notice in the order the watch delivered them: the events ones, then the final one. */
	readonly notices: FakeNotice[];
	push(line: string, atMs: number): void;
	finalize(reason: string, atMs: number): void;
}

export function fakeWatch(args: MonitorCall): FakeWatch {
	const notices: FakeNotice[] = [];
	const tail: string[] = [];
	let pending: string[] = [];
	let firstPendingAt = 0;
	let lastPushAt = 0;
	const flush = () => {
		if (pending.length === 0) return;
		notices.push({ final: false, lines: pending });
		pending = [];
	};
	/** The debounce over the clock: the pending lines go out once it reaches the first due time — one flush at most between two pushes (the buffer is empty afterwards). */
	const advance = (atMs: number) => {
		if (pending.length > 0 && atMs >= Math.min(lastPushAt + FLUSH_MS, firstPendingAt + MAX_WAIT_MS)) flush();
	};
	return {
		notices,
		push(line, atMs) {
			advance(atMs);
			if (line.length > LINE_CHARS) line = `${line.slice(0, LINE_CHARS)}…`;
			if (tail.length >= MONITOR_TAIL_LINES) tail.shift();
			tail.push(line);
			if (args.untilExit === true) return;
			if (pending.length === 0) firstPendingAt = atMs;
			pending.push(line);
			lastPushAt = atMs;
		},
		finalize(reason, atMs) {
			advance(atMs);
			notices.push({ final: true, reason, lines: [...tail] });
			pending = [];
		},
	};
}

/** A job's output as its watch delivers it: every non-blank line pushed at `at(line, i)` ms, then the exit 50 ms after the last one. */
export function watchOutput(args: MonitorCall, output: string, at: (line: string, i: number) => number, reason: string): FakeWatch {
	const watch = fakeWatch(args);
	const lines = output.split("\n").filter((l) => l.trim() !== "");
	let lastAt = 0;
	lines.forEach((line, i) => {
		lastAt = at(line, i);
		watch.push(line, lastAt);
	});
	watch.finalize(reason, lastAt + 50);
	return watch;
}
