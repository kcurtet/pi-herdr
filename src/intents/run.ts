/**
 * `herdr_run` (#37, spec §4.1): a command typed into a pane — one given, or a
 * throwaway pane split from THIS session's pane — with an optional wait for a
 * line of its output.
 *
 *   no `waitOutput`  → `pane.send_text` + `pane.send_keys ["enter"]`, fire-and-forget
 *   `waitOutput`     → … then `pane.wait_for_output {source:"recent", match, timeout_ms, lines, strip_ansi:true}`
 *
 * Verified live (Fase 0, #37): when nothing matches before `timeout_ms`, herdr
 * answers the ERROR `code:"timeout"` — no result without `matched_line`. That
 * error is this tool's `timedOut:true`: the command WAS sent, so the answer says
 * timeout, how long it waited and what the pane shows (`pane.read`); nothing throws.
 *
 * A pane this call opened is closed when the call is over (success, timeout or a
 * failed wait), unless `keep:true`; a failed close is reported and the pane stays
 * registered as this session's so `herdr_close` can retry.
 */
import { basename } from "node:path";
import type { HerdrClient } from "../client/herdr.ts";
import { RUN_WAIT_DEFAULT_MS, RUN_WAIT_MAX_MS } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { isRecord, type OutputMatch } from "../herdr-types.ts";
import { OwnedRegistry } from "../lifecycle/owned.ts";
import { barePaneIds, describeAgents, parseLines } from "./format.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";

export const RUN_WAIT_DEFAULT_LINES = 40;

export interface RunArgs {
	command?: string;
	pane?: string;
	cwd?: string;
	waitOutput?: { match?: string; regex?: string; timeoutMs?: number; lines?: number };
	keep?: boolean;
}

export interface RunDeps {
	/** This pi's environment: `HERDR_PANE_ID` is where a throwaway pane is split from. */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd: default `cwd` of the throwaway pane. */
	cwd: string;
	owned: OwnedRegistry;
	/** Clock of `waitedMs` (default `Date.now`): tests inject one. */
	now?: () => number;
}

export interface RunResult {
	paneId: string;
	/** The pane was opened by this call. */
	own: boolean;
	/** An own pane, closed at the end of the call. */
	closed: boolean;
	timedOut: boolean;
	/** How long `pane.wait_for_output` took, by `now`. */
	waitedMs: number;
	matchedLine: string | null;
	/** Clean lines (readclean) of the pane after the wait: the `lines` requested. */
	output: string[];
	text: string;
}

interface Wait {
	match: OutputMatch;
	timeoutMs: number;
	lines: number;
}

/** herdr's error code when `pane.wait_for_output` ran out of time (verified live). */
export const WAIT_TIMEOUT_CODE = "timeout";

export function planRun(args: RunArgs): { command: string; pane: string | undefined; wait: Wait | undefined; keep: boolean } {
	const command = (args.command ?? "").trim();
	if (!command) throw HerdrToolsError.validation("herdr_run command", "vacío — pasa el comando a ejecutar");
	const pane = (args.pane ?? "").trim() || undefined;
	if (args.waitOutput !== undefined && args.waitOutput !== null && !isRecord(args.waitOutput)) {
		throw HerdrToolsError.validation("herdr_run waitOutput", "debe ser un objeto {match | regex, timeoutMs?, lines?}");
	}
	const raw = isRecord(args.waitOutput) ? args.waitOutput : undefined;
	const match = text(raw?.match);
	const regex = text(raw?.regex);
	if (raw && match !== undefined && regex !== undefined) throw HerdrToolsError.validation("herdr_run waitOutput", "exactamente uno de match o regex (recibido ambos)");
	if (raw && match === undefined && regex === undefined) throw HerdrToolsError.validation("herdr_run waitOutput", "exactamente uno de match o regex (recibido ninguno)");
	const wanted: OutputMatch | undefined = match !== undefined ? { type: "substring", value: match } : regex !== undefined ? { type: "regex", value: regex } : undefined;
	// Validated here, before anything is typed: herdr would answer `invalid_regex` with the command already running.
	if (regex !== undefined) {
		try {
			void new RegExp(regex);
		} catch (err) {
			throw HerdrToolsError.validation("herdr_run waitOutput.regex", `regex inválida: ${withoutPrefix(err)}`);
		}
	}
	const timeoutMs = parseTimeout(raw?.timeoutMs);
	const lines = parseLines(raw?.lines, RUN_WAIT_DEFAULT_LINES, "herdr_run waitOutput.lines");
	// 0 would make `wait_for_output {lines:0}` search nothing: never a match, always a spurious timeout.
	if (lines < 1) throw HerdrToolsError.validation("herdr_run waitOutput.lines", `debe ser un entero ≥ 1 (recibido ${lines})`);
	const keep = args.keep === true;
	if (keep && pane) throw HerdrToolsError.validation("herdr_run keep", "solo sin pane — un pane dado nunca se cierra");
	return { command, pane, wait: wanted ? { match: wanted, timeoutMs, lines } : undefined, keep };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function parseTimeout(value: unknown): number {
	if (value === undefined || value === null) return RUN_WAIT_DEFAULT_MS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw HerdrToolsError.validation("herdr_run waitOutput.timeoutMs", `debe ser un entero ≥ 0 (recibido ${String(value)})`);
	}
	if (value > RUN_WAIT_MAX_MS) throw HerdrToolsError.validation("herdr_run waitOutput.timeoutMs", `como máximo ${RUN_WAIT_MAX_MS} (recibido ${value})`);
	return value;
}

export async function runCommand(client: HerdrClient, args: RunArgs, deps: RunDeps): Promise<RunResult> {
	const plan = planRun(args);
	const now = deps.now ?? Date.now;
	// Spec §4: every tool fails with `sin herdr` outside herdr.
	await client.ensureAvailable();

	let paneId: string;
	let own = false;
	let record: ReturnType<OwnedRegistry["add"]> | undefined;
	if (plan.pane) {
		// The orchestrator's own pane is a pi: a command typed there is a prompt to itself (keys.ts refuses it too).
		if (deps.env.HERDR_PANE_ID && plan.pane === deps.env.HERDR_PANE_ID) {
			throw HerdrToolsError.validation("herdr_run pane", `es tu propio panel (${plan.pane}): no recibe comandos — se teclearía dentro de tu propio pi`);
		}
		const snapshot = await client.snapshot();
		if (!snapshot.panes.some((p) => p.pane_id === plan.pane)) {
			throw HerdrToolsError.validation(
				`herdr_run pane "${plan.pane}"`,
				`no existe; paneles sin agente: ${listOrNone(barePaneIds(snapshot))}; agentes: ${describeAgents(snapshot.agents)}`,
			);
		}
		paneId = plan.pane;
	} else {
		if (!deps.env.HERDR_PANE_ID) throw HerdrToolsError.validation("herdr_run", "HERDR_PANE_ID ausente — no se sabe de qué panel hacer el split del pane propio");
		const cwd = (args.cwd ?? "").trim() || deps.cwd;
		const ids = await client.splitPane({ cwd, targetPaneId: deps.env.HERDR_PANE_ID, direction: "right" });
		paneId = ids.paneId;
		own = true;
		record = deps.owned.add({
			kind: "run",
			topology: "pane",
			targetId: ids.paneId,
			paneId: ids.paneId,
			tabId: ids.tabId,
			workspaceId: ids.workspaceId,
			label: `run ${basename(cwd)}`,
			cwd,
			createdAt: now(),
		});
	}

	await client.sendText(paneId, plan.command);
	await client.sendKeys(paneId, ["enter"]);

	const matchedLine: string | null = null;
	const output: string[] = [];
	const base = { paneId, own, matchedLine, waitedMs: 0, output };
	if (!plan.wait) {
		const text = `Ejecutado en ${paneId}: ${plan.command} (fire-and-forget; usa waitOutput si necesitas su salida).${own ? ` Pane propio ${paneId}: queda abierto — ciérralo con herdr_close.` : ""}`;
		return { ...base, closed: false, timedOut: false, text };
	}

	const started = now();
	let matched;
	let timedOut = false;
	try {
		matched = await client.waitForOutput(paneId, { match: plan.wait.match, timeoutMs: plan.wait.timeoutMs, lines: plan.wait.lines });
	} catch (err) {
		if (!(err instanceof HerdrMethodError) || err.code !== WAIT_TIMEOUT_CODE) {
			// The pane is ours and the command is in it: the pane goes, the original error travels (plus the close's, if any).
			// The original error travels with its `code`; the close is a note on its message, never a second ` — `.
			const closedPane = own && !plan.keep ? await closeOwn(client, deps.owned, record) : undefined;
			if (err instanceof HerdrMethodError && closedPane) throw new HerdrMethodError(err.method, err.code, `${err.herdrMessage}; ${closedPane.note}`);
			throw err;
		}
		timedOut = true;
	}
	const waitedMs = Math.max(0, now() - started);
	const rawLines = rawWindowFor(plan.wait.lines);
	const lines = lastCleanLines(timedOut ? (await client.readPane(paneId, { rawLines, source: "recent" })).text : matched?.read.text ?? "", plan.wait.lines);
	const notes: string[] = [];
	let closedPane: { ok: boolean; note: string } | undefined;
	if (own) {
		if (plan.keep) notes.push(`pane propio ${paneId} conservado: ciérralo con herdr_close`);
		else notes.push((closedPane = await closeOwn(client, deps.owned, record)).note);
	}
	const what = `${plan.wait.match.type} "${plan.wait.match.value}"`;
	const head = timedOut
		? `Ejecutado en ${paneId}: ${plan.command}\nTIMEOUT tras ${waitedMs} ms esperando ${what} — salida hasta ese momento:`
		: `Ejecutado en ${paneId}: ${plan.command}\nCoincidió en ${waitedMs} ms (${what}): ${matched?.matched_line ?? ""}`;
	return {
		...base,
		closed: closedPane?.ok ?? false,
		timedOut,
		waitedMs,
		matchedLine: timedOut ? null : (matched?.matched_line ?? null),
		output: lines,
		text: [head, "", ...(lines.length > 0 ? lines : ["(sin salida capturada)"]), ...(notes.length > 0 ? ["", ...notes.map((n) => `(${n})`)] : [])].join("\n"),
	};
}

/** Closes an own run pane; the record is closed only when the pane IS closed (a failure leaves it live for `herdr_close`). */
async function closeOwn(client: HerdrClient, owned: OwnedRegistry, record: ReturnType<OwnedRegistry["add"]> | undefined): Promise<{ ok: boolean; note: string }> {
	const paneId = record?.targetId ?? "";
	try {
		await client.closePane(paneId);
		if (record) owned.markClosed(record);
		return { ok: true, note: `pane propio ${paneId} cerrado` };
	} catch (err) {
		return { ok: false, note: `⚠ el pane propio ${paneId} NO se cerró — ${withoutPrefix(err)}; sigue siendo de esta sesión: ciérralo con herdr_close` };
	}
}

function listOrNone(items: string[]): string {
	return items.length > 0 ? items.join(", ") : "(ninguno)";
}
