/**
 * `herdr_ask({to, text, timeoutMs?, lines?})` (spec §4, §7): ask another agent and
 * get its answer. Honest contract — it is not RPC: the framed question is typed into
 * the receiver's pane and the answer is its LAST TURN, approximated by its last clean
 * lines after the echo of the question. The timeout only cuts deadlocks.
 *
 *   - receiver already `blocked` → error at once (no queue: nobody would answer);
 *   - `working` → the question enters as steering (`agent.prompt` without wait) and
 *     `agent.wait {until:[idle,done,blocked]}` rides its settlement;
 *   - `idle|done` → `agent.prompt {wait:{until:[idle,done,blocked], timeout_ms}}`,
 *     server-side (verified live: it answers the agent as it is when the wait is over);
 *   - then one `agent.get` (the authority) and a clean read: `answered` | `blocked`
 *     (it got blocked while waiting) | `timeout` (its state and last lines).
 *
 * No «one question in flight per receiver» (dropped with #63, the mailbox as jobs): two questions to
 * the same receiver are both accepted; herdr queues the second as steering behind the first.
 *
 * NUT-192 (spec NUT-61): before any of that, the admission question `herdr_send` asks since NUT-191 — *may this caller
 * reach this target?* (src/session/admission.ts, its refusals unchanged) — answered live from the session files under
 * the cache root and the tree. A refusal is the ask's answer at once: an error of the call, nothing typed, no turn
 * started on the other side, no wait. There is no `force`.
 *
 * NUT-190: an optional `requestId` (`<caller pane>:<slug>`, the caller generates it) makes the ask idempotent: the caller pane's
 * delivery ledger (src/session/deliveries.ts) keeps the last ids delivered; a repeated one is answered `duplicate` with the time of
 * the first delivery — at once, no wait — nothing typed, and a gone target `not_found`. Without one nothing changes.
 */
import { readWithWorkingFallback, type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentStatus } from "../herdr-types.ts";
import { admitOrThrow } from "../session/admission.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";
import { WORKING_MARKER } from "./format.ts";
import { duplicateText, parseRequestId, requestKey, typedNothing, type Delivery } from "./request.ts";
import { QUESTION_FRAME_PREFIX, orchestratorIdentity, questionFrame } from "./identity.ts";
import { renderCleanRead } from "./read.ts";
import { describeState, resolveReceiver, type Receiver } from "./receiver.ts";
import type { Deliveries } from "../session/deliveries.ts";

/** Default wait for an answer (a question should be brief; the timeout only cuts deadlocks). */
export const ASK_TIMEOUT_MS = 120_000;
/** Longest wait herdr accepts in `agent.wait` / `agent.prompt {wait}` (schema: 300000). */
export const ASK_TIMEOUT_MAX_MS = 300_000;
/** Clean lines of the answer returned by default. */
export const ASK_LINES = 40;
/** What an ask waits for: the receiver settles, or it gets blocked. */
export const ASK_UNTIL: AgentStatus[] = ["idle", "done", "blocked"];
/** herdr's codes for "the wait is over without an answer": the caller's deadline, or a receiver that never started working. */
const NO_ANSWER = new Set(["timeout", "agent_prompt_stalled"]);

export interface AskArgs {
	to?: string;
	text?: string;
	timeoutMs?: number;
	lines?: number;
	/** NUT-190: makes the ask idempotent for this caller pane (see the module's doc). */
	requestId?: string;
}

export interface AskEnv {
	/** This pi's environment: `HERDR_PANE_ID` is who asks. */
	env: Record<string, string | undefined>;
	/** NUT-192: this session's cwd — the admission's rule (2) compares it with the receiver's (default: the process cwd). */
	cwd?: string;
	/** NUT-192: the cache root the session files live under (`XDG_CACHE_HOME`, else `~/.cache`). Absent → no file is read, as on `herdr_send`. */
	cacheRoot?: string;
	/** NUT-192: the panes this session created that no file holds (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
	/** NUT-190: the caller pane's delivery ledger. Absent → a `requestId` is refused: this call has no ledger to be idempotent against. */
	deliveries?: Deliveries;
}

export interface AskResult {
	/** `duplicate` (NUT-190, only with a `requestId`): the question was typed once before, not again; `text` says when. */
	outcome: "answered" | "blocked" | "timeout" | "duplicate";
	target: string;
	paneId: string;
	/** The receiver's state when the ask ended (`agent.get`). */
	state: AgentStatus;
	/** What the model reads. */
	text: string;
	/** The answer alone (answered), else the last lines shown. */
	answer: string;
	/** Only when `answered`: whether the echo of THIS question was found in the read. Absent otherwise (no echo was looked for); false = the answer may be the previous turn, and `text` says so. */
	echoFound?: boolean;
	/** NUT-190: only with a `requestId`: `delivered` (typed now) or `duplicate`. */
	delivery?: Delivery;
	/** NUT-190: with a `requestId`, the ISO time of the first delivery. */
	deliveredAt?: string;
}

export async function ask(client: HerdrClient, args: AskArgs, env: AskEnv): Promise<AskResult> {
	// Spec §4: outside herdr every tool fails with `no herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_ask to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_ask to", "empty — pass an agent name or a pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_ask text", "empty — pass the question");
	const timeoutMs = parseTimeout(args.timeoutMs);
	const lines = parseAnswerLines(args.lines);
	const requestId = parseRequestId(args.requestId, "herdr_ask");
	if (requestId !== undefined && env.deliveries === undefined) throw HerdrToolsError.validation("herdr_ask requestId", "not supported: this call has no delivery ledger");
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_ask", env: env.env, requestId });
	// NUT-192: who may reach whom, asked before anything else — the refusal is the answer at once, nothing typed, nothing asked of the receiver.
	admitOrThrow(env, receiver.agent, snapshot, what);
	// NUT-192: the admission refused a caller without a pane already — the identity here always has one.
	const question = questionFrame(orchestratorIdentity(snapshot, env.env), args.text.trim());
	const { paneId, target } = { paneId: receiver.agent.pane_id, target: receiver.target };
	// NUT-190: a question already delivered is answered so, at once: nothing typed, no wait, no read.
	const key = requestKey(requestId, target);
	let deliveredAt = key === undefined ? undefined : env.deliveries!.deliveredAt(key);
	if (deliveredAt !== undefined) return { outcome: "duplicate", target, paneId, state: receiver.agent.agent_status, answer: "", text: duplicateText(receiver, deliveredAt), delivery: "duplicate", deliveredAt };
	const before = await client.getAgent(target);
	const shown = (): Promise<string> => lastLines(client, receiver, lines);
	if (before.agent_status === "blocked") {
		throw HerdrToolsError.validation(what, `is blocked (waiting for a human's approval or input): no question is asked or queued. Its last lines:\n${await shown()}`);
	}
	if (before.launch_pending === true || before.interactive_ready === false) {
		throw HerdrToolsError.validation(what, "is starting (does not take prompts yet): ask again in a few seconds");
	}
	if (key !== undefined) deliveredAt = env.deliveries!.record(key);
	// herdr's word when the wait ended without an answer (the deadline, or a receiver that never started).
	let noAnswer: string | undefined;
	try {
		if (before.agent_status === "working") {
			await prompt(client, { target, text: question }, key, env.deliveries);
			await client.waitAgent({ target, until: ASK_UNTIL, timeoutMs });
		} else {
			await prompt(client, { target, text: question, wait: { until: ASK_UNTIL, timeoutMs } }, key, env.deliveries);
		}
	} catch (err) {
		if (err instanceof HerdrMethodError && NO_ANSWER.has(err.code)) noAnswer = err.code;
		else throw err; // NUT-190: only a prompt herdr answered with "typed nothing" released the claim (in `prompt`); a wait that fails keeps it.
	}
	// The authority after the wait: what herdr says now (a wait answer is never acted upon).
	const state = await currentState(client, before.agent_status, target);
	const last = await shown();
	const base = { target, paneId, state, answer: last, ...(key === undefined ? {} : { delivery: "delivered" as const, deliveredAt }) };
	if (state === "blocked") {
		return { ...base, outcome: "blocked", text: `${describeState(receiver, state)} is blocked — it did not answer: it waits for a human's approval or input in its pane. Its last lines:\n\n${last}` };
	}
	if (noAnswer !== undefined) {
		return { ...base, outcome: "timeout", text: `${describeState(receiver, state)} did not settle within ${timeoutMs} ms (current state: ${state}). Its last lines:\n\n${last}\n\nThe question stays in its turn.` };
	}
	const { answer, echoFound } = turnAfter(last, question);
	// The echo missing, or nothing after it (seen live once: the read at `done` did not carry the answer yet): what
	// follows is not sold as the answer — the previous turn at best, nothing at worst — and the text says so.
	const head = !echoFound
		? `⚠ ${describeState(receiver, state)}: no echo of the question in its read — what follows may be the PREVIOUS turn, not the answer (the turn the question started may not have settled before this read; check it with herdr_read).`
		: answer.trim() === ""
			? `⚠ ${describeState(receiver, state)}: the question is in its read but there is nothing after its echo — its turn may not have finished painting when it was read: check it with herdr_read or ask again.`
			: `Answer from ${describeState(receiver, state)}:`;
	return { ...base, outcome: "answered", answer, echoFound, text: answer.trim() === "" ? head : `${head}\n\n${answer}` };
}

/** The prompt, with the claim's rule (NUT-190): released only when herdr typed nothing. */
async function prompt(client: HerdrClient, params: { target: string; text: string; wait?: { until: AgentStatus[]; timeoutMs: number } }, key: string | undefined, deliveries: Deliveries | undefined): Promise<void> {
	try {
		await client.promptAgent(params);
	} catch (err) {
		if (key !== undefined && typedNothing(err)) deliveries!.release(key);
		throw err;
	}
}

/** `lines` of the answer: integer ≥ 1 (0 would ask for no answer at all); omitted = ASK_LINES. */
function parseAnswerLines(raw: unknown): number {
	if (raw === undefined || raw === null) return ASK_LINES;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		throw HerdrToolsError.validation("herdr_ask lines", `must be an integer ≥ 1 (received ${typeof raw === "object" ? JSON.stringify(raw) : String(raw)})`);
	}
	return raw;
}

/** `timeoutMs`: integer 1..ASK_TIMEOUT_MAX_MS; omitted = ASK_TIMEOUT_MS. */
function parseTimeout(raw: unknown): number {
	if (raw === undefined || raw === null) return ASK_TIMEOUT_MS;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > ASK_TIMEOUT_MAX_MS) {
		throw HerdrToolsError.validation("herdr_ask timeoutMs", `must be an integer between 1 and ${ASK_TIMEOUT_MAX_MS} (received ${typeof raw === "object" ? JSON.stringify(raw) : String(raw)})`);
	}
	return raw;
}

/**
 * The receiver's state after the wait. herdr refusing by code (e.g. the agent just vanished) keeps the state the
 * ask started from; anything else (a malformed answer, a wire timeout) is a real failure and travels.
 */
async function currentState(client: HerdrClient, fallback: AgentStatus, target: string): Promise<AgentStatus> {
	try {
		return (await client.getAgent(target)).agent_status;
	} catch (err) {
		if (err instanceof HerdrMethodError) return fallback;
		throw err;
	}
}

/** The receiver's last `lines` clean lines, rendered like `herdr_read` (same dedent: a code block keeps its indentation): its history, or its visible screen while it works (behind the marker). */
async function lastLines(client: HerdrClient, receiver: Receiver, lines: number): Promise<string> {
	const rawLines = rawWindowFor(lines);
	const read = await readWithWorkingFallback(client, { rawLines, paneId: receiver.agent.pane_id }, () => client.readAgent(receiver.target, { rawLines }));
	return renderCleanRead(lastCleanLines(read.text, lines), read.kind === "visible");
}

/**
 * The answer: what the receiver printed AFTER the echo of the question. The echo is found by the
 * frame and rebuilt line by line against the question itself, so a frame the pane wrapped is
 * consumed whole. `echoFound` false when no echo of THIS question is in the window (none at all,
 * or one that cannot be rebuilt): the whole read is the best approximation — the contract says
 * "last turn", not "exact turn" — and the caller says it may be the previous turn.
 */
export function turnAfter(shown: string, question: string): { answer: string; echoFound: boolean } {
	const lines = shown.split("\n");
	if (lines[0] === WORKING_MARKER) lines.shift();
	const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
	const want = squash(question);
	const at = lines.findLastIndex((l) => l.trimStart().startsWith(QUESTION_FRAME_PREFIX));
	if (at < 0) return { answer: lines.join("\n"), echoFound: false };
	let got = "";
	for (let i = at; i < lines.length; i++) {
		got = squash([got, lines[i]].join(" "));
		if (got === want) return { answer: lines.slice(i + 1).join("\n"), echoFound: true };
		if (!want.startsWith(got)) break;
	}
	return { answer: lines.slice(at + 1).join("\n"), echoFound: false };
}
