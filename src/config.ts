/**
 * Config persistida de pi-dispatch (spec 002 D7/D8; spec 009 D1 rename): defaults de dispatch en
 * $PI_HOME/extensions-config/pi-dispatch.json (spec 009 D3: lectura con
 * fallback del legacy pi-herdr.json, escrituras SIEMPRE al nuevo),
 * jerarquía param > config > builtin.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { TIERS, isThinkingLevel, type Tier, type TierOverrides, type TierSpec } from "./tiers.ts";

export interface DispatchDefaults {
	skills?: boolean | string[];
	extensions?: boolean | string[];
	topology?: "tab" | "pane" | "workspace";
	kind?: string;
	keepOpen?: boolean;
	worktree?: boolean;
	/** Spec 008 D1: context files (AGENTS.md) del agente — false = --no-context-files. */
	contextFiles?: boolean;
	/** Spec 008 D2: append al system prompt del agente (texto o path, passthrough). */
	appendSystemPrompt?: string;
	/** Spec 007 D6: widget de subagentes on|off — viaja por el pipeline de
	 * defaults aunque dispatch no lo consuma (letra de la spec). */
	board?: "on" | "off";
	/** Spec 009 D2: backend de despacho — auto|herdr|local; builtin "auto". */
	backend?: "auto" | "herdr" | "local";
	/** Niveles de agente (tier → model/thinking): override PARCIAL del usuario,
	 * campo a campo sobre el builtin de tiers.ts. */
	tiers?: TierOverrides;
}

/** Resultado del merge: TODOS los keys resueltos (builtin incluido). */
export interface ResolvedDefaults {
	skills: boolean | string[];
	extensions: boolean | string[];
	topology: "tab" | "pane" | "workspace";
	kind: string;
	keepOpen: boolean;
	worktree: boolean;
	contextFiles: boolean;
	/** Ausente por builtin (key EXPLÍCITA abajo: mergeInput itera Object.keys). */
	appendSystemPrompt?: string;
	board: "on" | "off";
	/** Spec 009 D2: resuelto siempre (builtin "auto"). */
	backend: "auto" | "herdr" | "local";
}

export const BUILTIN: ResolvedDefaults = {
	skills: false,
	extensions: false,
	topology: "tab",
	kind: "pi",
	keepOpen: false,
	worktree: false,
	contextFiles: false, // spec 008 D1: limpio por defecto — la task lleva el contexto
	// spec 008 D2: key EXPLÍCITA aunque valga undefined — sin ella mergeInput no
	// iteraría este key y la config persistida jamás aplicaría
	appendSystemPrompt: undefined,
	board: "on",
	backend: "auto", // spec 009 D2: herdr si HERDR_ENV, si no local (010)
};

export const TOPOLOGIES = ["tab", "pane", "workspace"] as const;
export const BACKENDS = ["auto", "herdr", "local"] as const;

function validSkillValue(v: unknown): boolean {
	return v === true || v === false || (Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0));
}

/** tiers: {frontier|standard|fast: {model?, thinking?}} — cada campo inválido se descarta
 * con warning sin tumbar el resto (patrón de los demás keys). */
function validateTiers(raw: unknown, warnings: string[]): TierOverrides | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`tiers: valor no válido (se espera {${TIERS.join("|")}: {model?, thinking?}}) — se ignora`);
		return undefined;
	}
	const out: TierOverrides = {};
	for (const [tier, spec] of Object.entries(raw as Record<string, unknown>)) {
		if (!(TIERS as readonly string[]).includes(tier)) {
			warnings.push(`tiers: tier desconocido "${tier}" (${TIERS.join("|")}) — se ignora`);
			continue;
		}
		if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
			warnings.push(`tiers.${tier}: valor no válido (se espera {model?, thinking?}) — se ignora`);
			continue;
		}
		const s = spec as Record<string, unknown>;
		const v: Partial<TierSpec> = {};
		if (s.model !== undefined) {
			if (typeof s.model === "string" && s.model.trim().length > 0) v.model = s.model;
			else warnings.push(`tiers.${tier}.model: valor no válido (${JSON.stringify(s.model)}) — se ignora`);
		}
		if (s.thinking !== undefined) {
			if (isThinkingLevel(s.thinking)) v.thinking = s.thinking;
			else warnings.push(`tiers.${tier}.thinking: valor no válido (${JSON.stringify(s.thinking)}) — se ignora`);
		}
		out[tier as Tier] = v;
	}
	return out;
}

function validate(raw: unknown): { defaults: DispatchDefaults; warnings: string[] } {
	const warnings: string[] = [];
	const out: DispatchDefaults = {};
	if (!raw || typeof raw !== "object") return { defaults: out, warnings };
	const d = raw as Record<string, unknown>;
	for (const key of ["skills", "extensions"] as const) {
		const v = d[key];
		if (v === undefined) continue;
		if (validSkillValue(v)) out[key] = v as boolean | string[];
		else warnings.push(`skills/extensions: valor no válido (${JSON.stringify(v)}) — se ignora`);
	}
	if (typeof d.topology === "string" && (TOPOLOGIES as readonly string[]).includes(d.topology)) {
		out.topology = d.topology as "tab" | "pane" | "workspace";
	} else if (d.topology !== undefined) warnings.push(`topology: "${String(d.topology)}" no válido (${TOPOLOGIES.join("|")}) — se ignora`);
	if (typeof d.kind === "string" && d.kind.length > 0) out.kind = d.kind;
	else if (d.kind !== undefined) warnings.push(`kind: valor no válido — se ignora`);
	for (const key of ["keepOpen", "worktree", "contextFiles"] as const) {
		const v = d[key];
		if (v === undefined) continue;
		if (typeof v === "boolean") out[key] = v;
		else warnings.push(`${key}: valor no válido (${JSON.stringify(v)}) — se ignora`);
	}
	// spec 008 D2: string no vacío; vacío/whitespace en config → warning y descarte
	// (en PARAM es error temprano en dispatch; aquí el fichero no puede romper el arranque)
	if (d.appendSystemPrompt !== undefined) {
		if (typeof d.appendSystemPrompt === "string" && d.appendSystemPrompt.trim().length > 0) out.appendSystemPrompt = d.appendSystemPrompt;
		else warnings.push(`appendSystemPrompt: valor no válido (${JSON.stringify(d.appendSystemPrompt)}) — se ignora`);
	}
	// spec 007 D6: board on|off (mismo patrón que worktree, parse on/off)
	if (d.board === "on" || d.board === "off") out.board = d.board;
	else if (d.board !== undefined) warnings.push(`board: valor no válido (${JSON.stringify(d.board)}) — se ignora`);
	// spec 009 D2: enum propio (patrón board on|off) — inválido → warning y builtin
	if ((BACKENDS as readonly string[]).includes(d.backend as string)) {
		out.backend = d.backend as "auto" | "herdr" | "local";
	} else if (d.backend !== undefined) {
		warnings.push(`backend: valor no válido (${JSON.stringify(d.backend)}) — se ignora`);
	}
	if (d.tiers !== undefined) {
		const tiers = validateTiers(d.tiers, warnings);
		if (tiers && Object.keys(tiers).length > 0) out.tiers = tiers;
	}
	return { defaults: out, warnings };
}

/** Flags del auto-grafo (spec 005 D5): on por defecto, top-level del JSON. */
export interface DagrFlags {
	enabled: boolean;
	children: boolean;
	/** Origen de cada flag para /dispatch ("config" si se fijó explícitamente). */
	origin: { enabled: "config" | "builtin"; children: "config" | "builtin" };
}

export function loadDefaults(path: string): { defaults: DispatchDefaults; warnings: string[]; dagr: DagrFlags } {
	if (!existsSync(path)) return { defaults: {}, warnings: [], dagr: { enabled: true, children: true, origin: { enabled: "builtin", children: "builtin" } } };
	let parsed: { defaults?: unknown; herdr_dagr?: unknown; herdr_dagr_children?: unknown };
	try {
		parsed = JSON.parse(readFileSync(path, "utf8")) as typeof parsed;
	} catch {
		return {
			defaults: {},
			warnings: [`config ilegible (${path}) — se ignora`],
			dagr: { enabled: true, children: true, origin: { enabled: "builtin", children: "builtin" } },
		};
	}
	const { defaults, warnings } = validate(parsed?.defaults ?? {});
	const flag = (v: unknown, key: string): { value: boolean; origin: "config" | "builtin" } => {
		if (v === undefined) return { value: true, origin: "builtin" };
		if (typeof v === "boolean") return { value: v, origin: "config" };
		warnings.push(`${key}: valor no válido (${JSON.stringify(v)}) — se ignora`);
		return { value: true, origin: "builtin" };
	};
	const enabled = flag(parsed?.herdr_dagr, "herdr_dagr");
	const children = flag(parsed?.herdr_dagr_children, "herdr_dagr_children");
	return {
		defaults,
		warnings,
		dagr: {
			enabled: enabled.value,
			children: children.value,
			origin: { enabled: enabled.origin, children: children.origin },
		},
	};
}

/**
 * Migración de config (spec 009 D3): lectura con fallback del legacy
 * pi-herdr.json SOLO si el nuevo no existe (mismos defaults/warnings/dagr,
 * cero escritura — no se auto-escribe el nuevo); ambos → nuevo gana + warning
 * informativo; ninguno → loadDefaults(new) ({}).
 */
export function loadConfigWithFallback(newPath: string, legacyPath: string): {
	defaults: DispatchDefaults;
	warnings: string[];
	dagr: DagrFlags;
} {
	if (existsSync(newPath)) {
		const r = loadDefaults(newPath);
		if (!existsSync(legacyPath)) return r;
		return { ...r, warnings: [...r.warnings, "config legacy pi-herdr.json ignorada"] };
	}
	if (existsSync(legacyPath)) return loadDefaults(legacyPath);
	return loadDefaults(newPath);
}

/**
 * Defaults CRUDOS del fichero, sin filtrar (M2): lo que hay en disco, incluidas
 * claves inválidas o desconocidas que loadDefaults descarta al cargar. Base
 * para reescribir el fichero sin mutar claves ajenas al cambio pedido.
 * Fichero inexistente, ilegible o sin objeto `defaults` → {}.
 */
export function loadRawDefaults(path: string): DispatchDefaults {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { defaults?: unknown };
		const d = parsed?.defaults;
		return d && typeof d === "object" && !Array.isArray(d) ? (d as DispatchDefaults) : {};
	} catch {
		return {};
	}
}

export function saveDefaults(path: string, d: DispatchDefaults): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ defaults: d }, null, "\t") + "\n");
}

/** param explícito (por key) > config > builtin. `[]` cuenta como explícito. */
export function mergeInput(
	param: Partial<Record<keyof ResolvedDefaults, unknown>>,
	config: DispatchDefaults,
): ResolvedDefaults {
	const merged: ResolvedDefaults = { ...BUILTIN };
	for (const key of Object.keys(BUILTIN) as (keyof ResolvedDefaults)[]) {
		const p = param[key];
		const target = merged as unknown as Record<string, unknown>;
		if (p !== undefined) {
			// el param ya viene validado por el schema de la tool; cast controlado
			target[key] = p;
		} else if (config[key] !== undefined) {
			target[key] = config[key];
		}
	}
	return merged;
}
