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
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { looksLikePaneId } from "../herdr-types.ts";
import { barePaneIds, describeAgents } from "./format.ts";

export const KEY_NAMES = ["enter", "return", "esc", "escape", "tab", "backspace", "bs", "space", "up", "down", "left", "right", "minus", "plus", "comma", "period", "semicolon", "slash", "backslash", "quote"] as const;
export const KEY_MODIFIERS = ["ctrl", "control", "shift", "alt", "super", "meta", "cmd"] as const;
/** `C-c`, the one `-` form herdr takes: ctrl+c. */
export const CTRL_C_ALT = "C-c";

export const KEY_SYNTAX =
	`nombres: ${KEY_NAMES.join(", ")}, f1..f99; un carácter (h, 1, +, ñ); ` +
	`mod+…+base con mod ${KEY_MODIFIERS.join("|")} (ctrl+c, shift+tab, alt+x); C-c = ctrl+c; ` +
	`sin guiones: ctrl-c NO vale, es ctrl+c; home/end/insert/delete/pageup NO existen como teclas; texto con espacios o <Esc> NO vale`;

export interface KeysArgs {
	target?: string;
	keys?: string[];
}

export interface KeysDeps {
	/** This pi's environment: `HERDR_PANE_ID` is refused as a target (the model would be typing to itself). */
	env: Record<string, string | undefined>;
}

const NAMED = new Set<string>(KEY_NAMES);
const MODS = new Set<string>(KEY_MODIFIERS);

/**
 * Why `key` is not a key herdr accepts (our wording), or undefined when it is. The
 * same grammar the live server was observed to apply — see the module doc.
 */
export function validateKey(key: string): string | undefined {
	if (key === "") return "vacía";
	const k = key.toLowerCase();
	if (k === CTRL_C_ALT.toLowerCase()) return undefined;
	const chars = [...k];
	if (chars.length === 1) return /\s/.test(k) ? "un espacio no es una tecla (es \"space\")" : undefined;
	if (NAMED.has(k) || /^f\d{1,2}$/.test(k)) return undefined;
	const at = k.lastIndexOf("+");
	if (at <= 0) return "no es un nombre de tecla ni un carácter ni mod+…+base";
	const base = k.slice(at + 1);
	const mods = k.slice(0, at).split("+");
	if (!mods.every((m) => MODS.has(m))) return `"${mods.find((m) => !MODS.has(m)) ?? ""}" no es un modificador (${KEY_MODIFIERS.join("|")})`;
	if (base === "" || base === ",") return `base "${base}" no vale tras el modificador`;
	return [...base].length === 1 ? (/\s/.test(base) ? "un espacio no vale como base" : undefined) : NAMED.has(base) || /^f\d{1,2}$/.test(base) ? undefined : `"${base}" no es un nombre de tecla`;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((k) => typeof k === "string");
}

function parseKeys(raw: unknown): string[] {
	if (!isStringArray(raw)) throw HerdrToolsError.validation("herdr_keys keys", "debe ser una lista de teclas (strings)");
	const keys = raw;
	if (keys.length === 0) throw HerdrToolsError.validation("herdr_keys keys", "vacío — pasa al menos una tecla (enter, esc, ctrl+c, up…)");
	const bad = keys.find((k) => validateKey(k) !== undefined);
	if (bad !== undefined) throw HerdrToolsError.validation("herdr_keys keys", `"${bad}" no es una tecla válida — teclas válidas: ${KEY_SYNTAX}`);
	return keys;
}

export async function sendKeys(client: HerdrClient, args: KeysArgs, deps: KeysDeps): Promise<string> {
	const target = (args.target ?? "").trim();
	const keys = parseKeys(args.keys);
	if (!target) throw HerdrToolsError.validation("herdr_keys target", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	const own = deps.env.HERDR_PANE_ID;
	if (own && target === own) throw HerdrToolsError.validation("herdr_keys target", `es tu propio panel (${own}): no te envías teclas a ti mismo`);
	// Spec §4: every tool fails with `sin herdr` outside herdr.
	await client.ensureAvailable();
	const byPaneId = looksLikePaneId(target);
	if (!byPaneId && own) {
		// The name of THIS session's agent (its pane is `HERDR_PANE_ID`) would reach ourselves the same way.
		const me = (await client.snapshot()).agents.find((a) => a.name === target);
		if (me?.pane_id === own) throw HerdrToolsError.validation("herdr_keys target", `es tu propio panel (${own}, agente "${target}"): no te envías teclas a ti mismo`);
	}
	const what = `herdr_keys target "${target}"`;
	try {
		if (byPaneId) await client.sendKeys(target, keys);
		else await client.sendAgentKeys(target, keys);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) throw await notFound(client, what);
		throw err;
	}
	return `Teclas enviadas a ${target}: ${keys.join(", ")}`;
}

const NOT_FOUND = new Set(["agent_not_found", "pane_not_found"]);

/** Lists what IS there so the model can retry with a valid target. */
async function notFound(client: HerdrClient, what: string): Promise<HerdrToolsError> {
	let listing: string;
	try {
		const snapshot = await client.snapshot();
		const bare = barePaneIds(snapshot);
		listing = `no existe; paneles sin agente: ${bare.length > 0 ? bare.join(", ") : "(ninguno)"}; agentes: ${describeAgents(snapshot.agents)}`;
	} catch (err) {
		listing = `no se pudo listar los disponibles: ${withoutPrefix(err)}`;
	}
	return HerdrToolsError.validation(what, listing);
}
