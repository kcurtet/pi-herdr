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
 * At most ONE question in flight per receiver (memory): another to the same one,
 * by name or by pane_id, is an error at once.
 */
import { readWithWorkingFallback, type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentStatus } from "../herdr-types.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";
import { WORKING_MARKER } from "./format.ts";
import { QUESTION_FRAME_PREFIX, questionFrame } from "./identity.ts";
import { renderCleanRead } from "./read.ts";
import { describeState, resolveReceiver, type Receiver } from "./receiver.ts";
import { senderOf } from "./send.ts";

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
}

export interface AskEnv {
	/** This pi's environment: `HERDR_PANE_ID` is who asks. */
	env: Record<string, string | undefined>;
	lifecycle: DispatchLifecycle;
}

export interface AskResult {
	outcome: "answered" | "blocked" | "timeout";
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
}

/** Receivers with a question in flight, by pane. Memory only: a restart forgets them, like the queue. */
const inFlight = new Set<string>();

export async function ask(client: HerdrClient, args: AskArgs, env: AskEnv): Promise<AskResult> {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_ask to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_ask to", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_ask text", "vacío — pasa la pregunta");
	const timeoutMs = parseTimeout(args.timeoutMs);
	const lines = parseAnswerLines(args.lines);
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_ask", env: env.env });
	const question = questionFrame(senderOf(snapshot, env.env, what), args.text.trim());
	const { paneId, target } = { paneId: receiver.agent.pane_id, target: receiver.target };
	if (inFlight.has(paneId)) throw HerdrToolsError.validation(what, `ya hay una pregunta en vuelo para ese receptor (${receiver.label}): espera su respuesta`);
	inFlight.add(paneId);
	try {
		const before = await client.getAgent(target);
		const shown = (): Promise<string> => lastLines(client, receiver, lines);
		if (before.agent_status === "blocked") {
			throw HerdrToolsError.validation(what, `está blocked (espera aprobación o input de un humano): no se pregunta ni se encola. Sus últimas líneas:\n${await shown()}`);
		}
		if (before.launch_pending === true || before.interactive_ready === false) {
			throw HerdrToolsError.validation(what, "está arrancando (aún no acepta prompts): pregunta en unos segundos");
		}
		// What waited for this receiver goes first, in order: it is free now.
		await env.lifecycle.deliverQueued(paneId);
		// herdr's word when the wait ended without an answer (the deadline, or a receiver that never started).
		let noAnswer: string | undefined;
		try {
			if (before.agent_status === "working") {
				await client.promptAgent({ target, text: question });
				await client.waitAgent({ target, until: ASK_UNTIL, timeoutMs });
			} else {
				await client.promptAgent({ target, text: question, wait: { until: ASK_UNTIL, timeoutMs } });
			}
		} catch (err) {
			if (err instanceof HerdrMethodError && NO_ANSWER.has(err.code)) noAnswer = err.code;
			else throw err;
		}
		// The authority after the wait: what herdr says now (a wait answer is never acted upon).
		const state = await currentState(client, before.agent_status, target);
		const last = await shown();
		const base = { target, paneId, state, answer: last };
		if (state === "blocked") {
			return { ...base, outcome: "blocked", text: `${describeState(receiver, state)} está blocked — no respondió: espera aprobación o input de un humano en su pane. Sus últimas líneas:\n\n${last}` };
		}
		if (noAnswer !== undefined) {
			return { ...base, outcome: "timeout", text: `${describeState(receiver, state)} no asentó en ${timeoutMs} ms (estado actual: ${state}). Sus últimas líneas:\n\n${last}\n\nLa pregunta sigue en su turno; no queda ninguna pregunta en vuelo.` };
		}
		const { answer, echoFound } = turnAfter(last, question);
		// The echo missing, or nothing after it (seen live once: the read at `done` did not carry the answer yet): what
		// follows is not sold as the answer — the previous turn at best, nothing at worst — and the text says so.
		const head = !echoFound
			? `⚠ ${describeState(receiver, state)}: sin eco de la pregunta en su lectura — lo que sigue puede ser el turno ANTERIOR, no la respuesta (el turno que la pregunta arrancó puede no haber asentado antes de esta lectura; compruébalo con herdr_read).`
			: answer.trim() === ""
				? `⚠ ${describeState(receiver, state)}: la pregunta está en su lectura pero no hay nada tras su eco — su turno puede no haber terminado de pintarse al leerlo: compruébalo con herdr_read o pregunta de nuevo.`
				: `Respuesta de ${describeState(receiver, state)}:`;
		return { ...base, outcome: "answered", answer, echoFound, text: answer.trim() === "" ? head : `${head}\n\n${answer}` };
	} finally {
		inFlight.delete(paneId);
	}
}

/** `lines` of the answer: integer ≥ 1 (0 would ask for no answer at all); omitted = ASK_LINES. */
function parseAnswerLines(raw: unknown): number {
	if (raw === undefined || raw === null) return ASK_LINES;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		throw HerdrToolsError.validation("herdr_ask lines", `debe ser un entero ≥ 1 (recibido ${typeof raw === "object" ? JSON.stringify(raw) : String(raw)})`);
	}
	return raw;
}

/** `timeoutMs`: integer 1..ASK_TIMEOUT_MAX_MS; omitted = ASK_TIMEOUT_MS. */
function parseTimeout(raw: unknown): number {
	if (raw === undefined || raw === null) return ASK_TIMEOUT_MS;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > ASK_TIMEOUT_MAX_MS) {
		throw HerdrToolsError.validation("herdr_ask timeoutMs", `debe ser un entero entre 1 y ${ASK_TIMEOUT_MAX_MS} (recibido ${typeof raw === "object" ? JSON.stringify(raw) : String(raw)})`);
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
