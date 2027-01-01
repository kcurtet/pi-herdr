/**
 * `herdr_keys` (#37, spec §4): key presses to a pane (by pane_id: `pane.send_keys`)
 * or to a named agent (`agent.send_keys`). Only that.
 *
 * Key syntax — verified live against herdr 0.9.5 (Fase 0, #37):
 *   - names (case-insensitive): enter return esc escape tab backspace bs space up down left right
 *     minus plus comma period semicolon slash backslash quote, and f1..f99
 *   - one character: h, 1, +, ñ … (not a space or a tab)
 *   - `mod+…+base` with mod ∈ ctrl|control|shift|alt|super|meta|cmd and base = a name,
 *     an f-key or one character (not `,`); `C-c` is ctrl+c
 *   - `-` is NOT a separator: `ctrl-c`, `ctrl-shift-up` are `invalid_key` (it is `ctrl+c`)
 *   - NOT names: home, end, insert, delete, pageup, pgup, del, cr, lf …
 *   - raw text ("texto crudo", "<Esc>") is `invalid_key`
 * `keys` is always an array on the wire (a bare string is `invalid_request`).
 * herdr stays the last word: what this grammar lets through and herdr refuses
 * travels as `herdr … send_keys: invalid_key — unsupported key X`.
 *
 * NUT-193 (spec NUT-61): before anything is typed, the admission question of src/session/admission.ts — this session
 * launched or opened the target (a pane counts), or it is seated in this session's cwd; nobody else, and no `force`.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { looksLikePaneId } from "../herdr-types.ts";
import { mayReach, readSessionRecords, reachTargetOf } from "../session/admission.ts";
import { describeAvailable } from "./format.ts";

export const KEY_NAMES = ["enter", "return", "esc", "escape", "tab", "backspace", "bs", "space", "up", "down", "left", "right", "minus", "plus", "comma", "period", "semicolon", "slash", "backslash", "quote"] as const;
export const KEY_MODIFIERS = ["ctrl", "control", "shift", "alt", "super", "meta", "cmd"] as const;
/** `C-c`, the one `-` form herdr takes: ctrl+c. */
export const CTRL_C_ALT = "C-c";

export const KEY_SYNTAX =
	`names: ${KEY_NAMES.join(", ")}, f1..f99; a character (h, 1, +, ñ); ` +
	`mod+…+base with mod ${KEY_MODIFIERS.join("|")} (ctrl+c, shift+tab, alt+x); C-c = ctrl+c; ` +
	`no hyphens: ctrl-c is NOT valid, it is ctrl+c; home/end/insert/delete/pageup do NOT exist as keys; text with spaces or <Esc> is NOT valid`;

export interface KeysArgs {
	target?: string;
	keys?: string[];
}

export interface KeysDeps {
	/** This pi's environment: `HERDR_PANE_ID` is refused as a target (the model would be typing to itself), and is the caller the admission answers for. */
	env: Record<string, string | undefined>;
	/** NUT-193: this session's cwd — the admission's rule (2) compares it with the target's (default: the process cwd). */
	cwd?: string;
	/** NUT-193: the cache root the session files live under; absent → no file is read, only the cwd rule and `ownPanes` admit. */
	cacheRoot?: string;
	/** NUT-193: the panes this session created that no file holds (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
}

const NAMED = new Set<string>(KEY_NAMES);
const MODS = new Set<string>(KEY_MODIFIERS);

/**
 * Why `key` is not a key herdr accepts (our wording), or undefined when it is. The
 * same grammar the live server was observed to apply — see the module doc.
 */
export function validateKey(key: string): string | undefined {
	if (key === "") return "empty";
	const k = key.toLowerCase();
	if (k === CTRL_C_ALT.toLowerCase()) return undefined;
	const chars = [...k];
	if (chars.length === 1) return /\s/.test(k) ? "a space is not a key (it is \"space\")" : undefined;
	if (NAMED.has(k) || /^f\d{1,2}$/.test(k)) return undefined;
	const at = k.lastIndexOf("+");
	if (at <= 0) return "not a key name, a character or mod+…+base";
	const base = k.slice(at + 1);
	const mods = k.slice(0, at).split("+");
	if (!mods.every((m) => MODS.has(m))) return `"${mods.find((m) => !MODS.has(m)) ?? ""}" is not a modifier (${KEY_MODIFIERS.join("|")})`;
	if (base === "" || base === ",") return `base "${base}" is not valid after the modifier`;
	return [...base].length === 1 ? (/\s/.test(base) ? "a space is not valid as a base" : undefined) : NAMED.has(base) || /^f\d{1,2}$/.test(base) ? undefined : `"${base}" is not a key name`;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((k) => typeof k === "string");
}

function parseKeys(raw: unknown): string[] {
	if (!isStringArray(raw)) throw HerdrToolsError.validation("herdr_keys keys", "must be a list of keys (strings)");
	const keys = raw;
	if (keys.length === 0) throw HerdrToolsError.validation("herdr_keys keys", "empty — pass at least one key (enter, esc, ctrl+c, up…)");
	const bad = keys.find((k) => validateKey(k) !== undefined);
	if (bad !== undefined) throw HerdrToolsError.validation("herdr_keys keys", `"${bad}" is not a valid key — valid keys: ${KEY_SYNTAX}`);
	return keys;
}

export async function sendKeys(client: HerdrClient, args: KeysArgs, deps: KeysDeps): Promise<string> {
	const target = (args.target ?? "").trim();
	const keys = parseKeys(args.keys);
	if (!target) throw HerdrToolsError.validation("herdr_keys target", "empty — pass an agent name or a pane_id (w1:p2)");
	const own = deps.env.HERDR_PANE_ID;
	if (own && target === own) throw HerdrToolsError.validation("herdr_keys target", `it is your own pane (${own}): you do not send keys to yourself`);
	// Spec §4: every tool fails with `no herdr` outside herdr.
	await client.ensureAvailable();
	const byPaneId = looksLikePaneId(target);
	const snapshot = await client.snapshot();
	if (!byPaneId && own) {
		// The name of THIS session's agent (its pane is `HERDR_PANE_ID`) would reach ourselves the same way.
		const me = snapshot.agents.find((a) => a.name === target);
		if (me?.pane_id === own) throw HerdrToolsError.validation("herdr_keys target", `it is your own pane (${own}, agent "${target}"): you do not send keys to yourself`);
	}
	const what = `herdr_keys target "${target}"`;
	// NUT-193: who may reach whom, before anything is typed — a pane counts the same as an agent. What the tree does not have is «does not exist», below, as before.
	const reached = reachTargetOf(snapshot, target);
	if (reached) {
		const admission = mayReach({ paneId: (deps.env.HERDR_PANE_ID ?? "").trim(), cwd: deps.cwd ?? process.cwd(), ownPanes: deps.ownPanes }, reached, readSessionRecords(deps.cacheRoot), snapshot);
		if (!admission.admitted) throw HerdrToolsError.validation(what, admission.refusal);
	}
	try {
		if (byPaneId) await client.sendKeys(target, keys);
		else await client.sendAgentKeys(target, keys);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) throw await notFound(client, what);
		throw err;
	}
	return `Keys sent to ${target}: ${keys.join(", ")}`;
}

const NOT_FOUND = new Set(["agent_not_found", "pane_not_found"]);

/** Lists what IS there so the model can retry with a valid target. */
async function notFound(client: HerdrClient, what: string): Promise<HerdrToolsError> {
	let listing: string;
	try {
		const snapshot = await client.snapshot();
		listing = `does not exist; ${describeAvailable(snapshot)}`;
	} catch (err) {
		listing = `the available ones could not be listed: ${withoutPrefix(err)}`;
	}
	return HerdrToolsError.validation(what, listing);
}
