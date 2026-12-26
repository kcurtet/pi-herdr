/**
 * `herdr_ask({to, text, timeoutMs?, lines?})` (spec §4, §7): ask another agent and
 * get its answer. Honest contract: it is not RPC — the question is typed into the
 * receiver's pane and the answer is its LAST TURN, approximated by its last clean
 * lines after the echo of the question.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError } from "../errors.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import { resolveReceiver } from "./receiver.ts";

/** Default wait for an answer (a question should be brief; the timeout only cuts deadlocks). */
export const ASK_TIMEOUT_MS = 120_000;
/** Longest wait herdr accepts in `agent.wait` / `agent.prompt {wait}` (schema: 300000). */
export const ASK_TIMEOUT_MAX_MS = 300_000;
/** Clean lines of the answer returned by default. */
export const ASK_LINES = 40;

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

export async function ask(client: HerdrClient, args: AskArgs, env: AskEnv): Promise<void> {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_ask to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_ask to", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	const snapshot = await client.snapshot();
	resolveReceiver(snapshot, to, "herdr_ask", env.env);
}
