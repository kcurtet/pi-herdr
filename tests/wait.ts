/**
 * Waiting on a condition in the tests (was tests/feed-harness.ts; the feed itself is gone since #65): never a fixed sleep for
 * «it probably advanced» — the condition is polled, and the bound only turns a hang into a clear failure.
 */

/** Polls `check` every `stepMs` until it is true, for at most `timeoutMs`; then throws naming `what`. */
export async function waitUntil(check: () => boolean, what = "condition", timeoutMs = 2000, stepMs = 10): Promise<void> {
	if (!(await pollUntil(check, timeoutMs, stepMs))) throw new Error(`timeout waiting for ${what}`);
}

/** Like `waitUntil` but answers `false` at the bound instead of throwing: for a caller that reports its own evidence. */
export async function pollUntil(check: () => boolean, timeoutMs: number, stepMs = 5): Promise<boolean> {
	const until = Date.now() + timeoutMs;
	while (!check() && Date.now() < until) await tick(stepMs);
	return check();
}

/** One timer turn of the event loop (a macrotask `stepMs` later): what a fake needs to answer «a macrotask later», and what a test
 * asserts «nothing more arrives» on — the only unconditional waits left in the tests. */
export function tick(stepMs = 0): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, stepMs));
}
