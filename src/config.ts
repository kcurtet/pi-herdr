/**
 * Defaults of `herdr_dispatch` (spec #32 §8), persisted in
 * `<agentDir>/extensions-config/herdr-tools.json` — flat JSON, one key per
 * default: skills, extensions, topology, kind, keepOpen, worktree, contextFiles,
 * appendSystemPrompt, tiers. Hierarchy: param > config > builtin.
 *
 * The file is read again on every dispatch (no cache: it is tiny and a dispatch
 * takes seconds, so there is nothing to gain and a stale config to lose). Keys
 * outside the list are dropped with a warning — the file can never break a
 * dispatch — and the legacy `pi-dispatch.json` (the old extension's file, with
 * its `defaults` wrapper and its dagr flags) is read ONCE and migrated: the new
 * file is written from whatever valid keys the legacy held and the legacy is
 * renamed to `pi-dispatch.json.migrada` (kept, never read again).
 *
 * Also the pure half of the `/herdr` command: key/value parsing, set/reset on the
 * raw file (set and reset of one key never wipe the unknown keys the user keeps on
 * disk; a total reset empties the file on purpose), the status text and argument
 * completions. index.ts only wires them to pi.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { BUILTIN_TIERS, isThinkingLevel, isTier, TIERS, THINKING_LEVELS, type TierOverrides, type TierSpec } from "./tiers.ts";

export const TOPOLOGIES = ["tab", "pane", "workspace"] as const;
export type Topology = (typeof TOPOLOGIES)[number];

/** What the user may write in the file: every key optional. */
export interface DispatchDefaults {
	/** false = `--no-skills`; true = pi's native discovery; list = only those (names or paths). */
	skills?: boolean | string[];
	/** false = `--no-extensions`; true = native; list = only those. The herdr integrations are injected anyway. */
	extensions?: boolean | string[];
	topology?: Topology;
	kind?: string;
	keepOpen?: boolean;
	/** Consumed by the worktree ticket (#38); it can be set already and travels untouched. */
	worktree?: boolean;
	contextFiles?: boolean;
	/** Text or path handed to `--append-system-prompt` (pi decides which). */
	appendSystemPrompt?: string;
	/** Field-by-field override of the builtin tiers. */
	tiers?: TierOverrides;
}

/** Once the builtin fills every gap. `appendSystemPrompt` is an explicit key: absent = builtin (none). */
export interface ResolvedDefaults {
	skills: boolean | string[];
	extensions: boolean | string[];
	topology: Topology;
	kind: string;
	keepOpen: boolean;
	worktree: boolean;
	contextFiles: boolean;
	appendSystemPrompt: string | undefined;
}

export const BUILTIN: ResolvedDefaults = {
	skills: false,
	extensions: false,
	topology: "tab",
	kind: "pi",
	keepOpen: false,
	worktree: false,
	contextFiles: false, // clean by default: the task carries the context
	appendSystemPrompt: undefined,
};

export const CONFIG_DIR_NAME = "extensions-config";
export const CONFIG_FILENAME = "herdr-tools.json";
export const LEGACY_CONFIG_FILENAME = "pi-dispatch.json";
/** What the legacy is renamed to once migrated: kept for the user, read by nothing. */
export const MIGRATED_LEGACY_SUFFIX = ".migrada";

/** The same directory the old extension used (spec §8: "mismo fichero y mecanismo que hoy"), new name. */
export function configPaths(agentDir: string): { path: string; legacyPath: string } {
	const dir = join(agentDir, CONFIG_DIR_NAME);
	return { path: join(dir, CONFIG_FILENAME), legacyPath: join(dir, LEGACY_CONFIG_FILENAME) };
}

export const CONFIG_KEYS = ["skills", "extensions", "topology", "kind", "keepOpen", "worktree", "contextFiles", "appendSystemPrompt", "tiers"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export interface LoadedConfig {
	/** Valid keys found on disk (empty = all builtin). */
	defaults: DispatchDefaults;
	/** Everything the user should know about the file, once: unknown/invalid keys, migration. */
	warnings: string[];
	/** The new file's path (where `/herdr` writes). */
	path: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
	return typeof v === "string" && v.trim().length > 0;
}

function validList(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => nonEmptyString(x));
}

export function isTopology(v: unknown): v is Topology {
	return (TOPOLOGIES as readonly string[]).includes(v as string);
}

/** Tiers as the user may write them: each invalid field is dropped with a warning, the rest stands. */
function validateTiers(raw: unknown, warnings: string[]): TierOverrides | undefined {
	if (!isRecord(raw)) {
		warnings.push(`tiers: valor no válido (se espera {${TIERS.join("|")}: {model?, thinking?}}) — se ignora`);
		return undefined;
	}
	const out: TierOverrides = {};
	for (const [tier, spec] of Object.entries(raw)) {
		if (!isTier(tier)) {
			warnings.push(`tiers: tier desconocido "${tier}" (${TIERS.join("|")}) — se ignora`);
			continue;
		}
		if (!isRecord(spec)) {
			warnings.push(`tiers.${tier}: valor no válido (se espera {model?, thinking?}) — se ignora`);
			continue;
		}
		const v: Partial<TierSpec> = {};
		if (spec.model !== undefined) {
			if (nonEmptyString(spec.model)) v.model = spec.model;
			else warnings.push(`tiers.${tier}.model: valor no válido (${JSON.stringify(spec.model)}) — se ignora`);
		}
		if (spec.thinking !== undefined) {
			if (isThinkingLevel(spec.thinking)) v.thinking = spec.thinking;
			else warnings.push(`tiers.${tier}.thinking: valor no válido (${JSON.stringify(spec.thinking)}; ${THINKING_LEVELS.join("|")}) — se ignora`);
		}
		out[tier] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validates a flat config object. Every invalid value is dropped with a
 * warning and the rest stands: a broken file must never break a dispatch.
 * `unknown` says how a key outside the list is reported (ignored in the new
 * file, discarded by the legacy migration).
 */
export function validateConfig(raw: unknown, unknown: (key: string) => string): { defaults: DispatchDefaults; warnings: string[] } {
	const warnings: string[] = [];
	const out: DispatchDefaults = {};
	if (!isRecord(raw)) {
		if (raw !== undefined) warnings.push("config: no es un objeto JSON — se ignora");
		return { defaults: out, warnings };
	}
	for (const key of ["skills", "extensions"] as const) {
		const v = raw[key];
		if (v === undefined) continue;
		if (v === true || v === false || validList(v)) out[key] = v;
		else warnings.push(`${key}: valor no válido (${JSON.stringify(v)}; true | false | lista de nombres) — se ignora`);
	}
	if (raw.topology !== undefined) {
		if (isTopology(raw.topology)) out.topology = raw.topology;
		else warnings.push(`topology: "${String(raw.topology)}" no válido (${TOPOLOGIES.join("|")}) — se ignora`);
	}
	if (raw.kind !== undefined) {
		if (nonEmptyString(raw.kind)) out.kind = raw.kind;
		else warnings.push(`kind: valor no válido (${JSON.stringify(raw.kind)}) — se ignora`);
	}
	for (const key of ["keepOpen", "worktree", "contextFiles"] as const) {
		const v = raw[key];
		if (v === undefined) continue;
		if (typeof v === "boolean") out[key] = v;
		else warnings.push(`${key}: valor no válido (${JSON.stringify(v)}; true | false) — se ignora`);
	}
	// Empty in the file = warning and dropped (as a PARAM it is an early error in dispatch).
	if (raw.appendSystemPrompt !== undefined) {
		if (nonEmptyString(raw.appendSystemPrompt)) out.appendSystemPrompt = raw.appendSystemPrompt;
		else warnings.push(`appendSystemPrompt: valor no válido (${JSON.stringify(raw.appendSystemPrompt)}) — se ignora`);
	}
	if (raw.tiers !== undefined) {
		const tiers = validateTiers(raw.tiers, warnings);
		if (tiers) out.tiers = tiers;
	}
	const known = new Set<string>(CONFIG_KEYS);
	for (const key of Object.keys(raw)) if (!known.has(key)) warnings.push(unknown(key));
	return { defaults: out, warnings };
}

function readJsonObject(path: string, warnings: string[]): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed)) {
			warnings.push(`config ilegible (${path}): no es un objeto JSON — se ignora`);
			return undefined;
		}
		return parsed;
	} catch (err) {
		warnings.push(`config ilegible (${path}) — se ignora: ${err instanceof Error ? err.message : String(err)}`);
		return undefined;
	}
}

/**
 * Reads the config afresh (every dispatch, every `/herdr`). With the new file
 * present the legacy is only reported (a migration that could not finish left
 * it there); without it, the legacy is read and migrated at once.
 */
export function loadConfig(opts: { agentDir: string }): LoadedConfig {
	const { path, legacyPath } = configPaths(opts.agentDir);
	if (existsSync(path)) {
		const warnings: string[] = [];
		const raw = readJsonObject(path, warnings);
		const loaded = raw ? validateConfig(raw, (key) => `${key}: clave desconocida — se ignora`) : { defaults: {}, warnings: [] };
		if (existsSync(legacyPath)) warnings.push(`config legacy ${LEGACY_CONFIG_FILENAME} ignorada (gana ${CONFIG_FILENAME}) — bórrala o renómbrala para que deje de avisar`);
		return { defaults: loaded.defaults, warnings: [...warnings, ...loaded.warnings], path };
	}
	if (!existsSync(legacyPath)) return { defaults: {}, warnings: [], path };
	return migrateLegacy(legacyPath, path);
}

const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The old extension's file: `{defaults: {...}, herdr_dagr?, ...}` (a flat
 * object is tolerated too). Valid keys move to the new file; `backend`,
 * `board`, the dagr flags and anything else are dropped. Then the legacy is
 * renamed, not deleted. A failed write keeps the legacy values for this read
 * and leaves everything for the next one; a failed rename leaves a new file
 * that works and a legacy that keeps being reported until the user removes it.
 */
function migrateLegacy(legacyPath: string, path: string): LoadedConfig {
	const warnings: string[] = [];
	const parsed = readJsonObject(legacyPath, warnings);
	if (!parsed) return { defaults: {}, warnings, path };
	const source = isRecord(parsed.defaults) ? parsed.defaults : parsed;
	const discarded = (key: string) => `${key}: clave fuera de la spec — descartada al migrar ${LEGACY_CONFIG_FILENAME}`;
	const { defaults, warnings: validation } = validateConfig(source, discarded);
	warnings.push(...validation);
	if (source !== parsed) {
		for (const key of Object.keys(parsed)) if (key !== "defaults") warnings.push(discarded(key));
	}
	try {
		saveConfig(path, defaults);
	} catch (err) {
		warnings.push(`config legacy ${LEGACY_CONFIG_FILENAME} leída, pero NO se pudo escribir ${path} (${why(err)}) — sus valores se usan igualmente`);
		return { defaults, warnings, path };
	}
	const renamed = `${legacyPath}${MIGRATED_LEGACY_SUFFIX}`;
	try {
		renameSync(legacyPath, renamed);
	} catch (err) {
		warnings.push(`config legacy ${LEGACY_CONFIG_FILENAME} migrada a ${path}, pero NO se pudo renombrar (${why(err)}) — bórrala o renómbrala a mano: seguirá avisando`);
		return { defaults, warnings, path };
	}
	warnings.push(`config legacy ${LEGACY_CONFIG_FILENAME} migrada a ${path} (el legacy queda como ${LEGACY_CONFIG_FILENAME}${MIGRATED_LEGACY_SUFFIX})`);
	return { defaults, warnings, path };
}

/** Atomic write (tmp + rename in the same directory): a crash never leaves a half-written file. `contents` may carry unknown keys the user keeps on disk. */
export function saveConfig(path: string, contents: object): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, JSON.stringify(contents, null, "\t") + "\n");
	renameSync(tmp, path);
}

/** The file as it is on disk, unknown keys included — base of set/reset so nothing foreign is wiped. */
export function readRawConfig(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	return readJsonObject(path, []) ?? {};
}

/** Keys param > config > builtin, one by one. Values are validated where they are consumed. */
export const MERGED_KEYS = ["skills", "extensions", "topology", "kind", "keepOpen", "contextFiles", "appendSystemPrompt"] as const;
export type MergedKey = (typeof MERGED_KEYS)[number];
export type MergedInput = Record<MergedKey, unknown>;

export function mergeInput<P extends Partial<Record<MergedKey, unknown>>>(param: P, config: DispatchDefaults): MergedInput {
	const merged = {} as MergedInput;
	for (const key of MERGED_KEYS) {
		const p = param[key];
		merged[key] = p !== undefined ? p : config[key] !== undefined ? config[key] : BUILTIN[key];
	}
	return merged;
}

// ---- /herdr: keys, values, set/reset, status, completions (pure; index.ts wires them) ----

/** Kinds offered to completions (herdr's agents); any other non-empty kind is accepted. */
export const KINDS = ["pi", "claude", "codex", "gemini", "cursor"] as const;

/** A key the command accepts: a top-level one, `tiers.<tier>` or `tiers.<tier>.<field>`. */
export interface ConfigKeyPath {
	/** What the user typed, normalised (`tiers.fast.model`). */
	key: string;
	/** Path in the file's object (`["tiers", "fast", "model"]`). */
	path: string[];
}

/** `tiers.fast.model` → the leaf; `tiers` / `tiers.fast` → whole objects; anything else → undefined. */
export function parseConfigKey(raw: string): ConfigKeyPath | undefined {
	const parts = raw.split(".");
	if (parts.length === 1) {
		if (raw === "tiers") return { key: raw, path: parts };
		return (CONFIG_KEYS as readonly string[]).includes(raw) ? { key: raw, path: parts } : undefined;
	}
	if (parts[0] !== "tiers" || parts.length > 3 || !isTier(parts[1])) return undefined;
	if (parts.length === 3 && parts[2] !== "model" && parts[2] !== "thinking") return undefined;
	return { key: parts.join("."), path: parts };
}

/** Every key the command accepts as a value target, for messages and completions. */
export function allConfigKeys(): string[] {
	return [...CONFIG_KEYS.filter((k) => k !== "tiers"), ...TIERS.flatMap((tier) => [`tiers.${tier}.model`, `tiers.${tier}.thinking`])];
}

export interface ResourceNames {
	skillNames: string[];
	extensionNames: string[];
}

/** Valid values for a key as the command spells them; empty = free text. */
export function configValueOptions(key: ConfigKeyPath, names: ResourceNames): string[] {
	const [root, , field] = key.path;
	switch (root) {
		case "skills":
			return ["true", "false", ...names.skillNames];
		case "extensions":
			return ["true", "false", ...names.extensionNames];
		case "topology":
			return [...TOPOLOGIES];
		case "kind":
			return [...KINDS];
		case "keepOpen":
		case "worktree":
		case "contextFiles":
			return ["true", "false"];
		case "tiers":
			return field === "thinking" ? [...THINKING_LEVELS] : [];
		default:
			return [];
	}
}

export type ParsedConfigValue = { ok: true; value: boolean | string | string[] } | { ok: false; why: string };

function parseBool(raw: string): boolean | undefined {
	return raw === "true" ? true : raw === "false" ? false : undefined;
}

/** The textual value of `/herdr config <key> <valor>`, typed — or why it is not valid. */
export function parseConfigValue(key: ConfigKeyPath, raw: string): ParsedConfigValue {
	const [root, tier, field] = key.path;
	if (root === "tiers") {
		if (tier === undefined) return { ok: false, why: "es un objeto: fija sus campos (tiers.<tier>.model | tiers.<tier>.thinking)" };
		if (field === undefined) return { ok: false, why: `es un objeto: fija tiers.${tier}.model o tiers.${tier}.thinking` };
	}
	if (!nonEmptyString(raw)) return { ok: false, why: "vacío" };
	if (root === "skills" || root === "extensions") {
		const b = parseBool(raw);
		if (b !== undefined) return { ok: true, value: b };
		return { ok: true, value: raw.split(/[,\s]+/).filter(Boolean) };
	}
	if (root === "topology") {
		return isTopology(raw) ? { ok: true, value: raw } : { ok: false, why: `debe ser uno de ${TOPOLOGIES.join("|")}` };
	}
	if (root === "keepOpen" || root === "worktree" || root === "contextFiles") {
		const b = parseBool(raw);
		return b === undefined ? { ok: false, why: "debe ser true o false" } : { ok: true, value: b };
	}
	if (root === "tiers" && field === "thinking") {
		return isThinkingLevel(raw) ? { ok: true, value: raw } : { ok: false, why: `debe ser uno de ${THINKING_LEVELS.join("|")}` };
	}
	// kind, appendSystemPrompt, tiers.<tier>.model: any non-empty text
	return { ok: true, value: raw };
}

/** The raw file with `key` set to `value` (a copy: the input is never mutated). */
export function withConfigValue(raw: Record<string, unknown>, key: ConfigKeyPath, value: boolean | string | string[]): Record<string, unknown> {
	const next: Record<string, unknown> = structuredClone(raw);
	let node = next;
	for (const step of key.path.slice(0, -1)) {
		const child: Record<string, unknown> = isRecord(node[step]) ? node[step] : {};
		node[step] = child;
		node = child;
	}
	node[key.path[key.path.length - 1]] = value;
	return next;
}

/**
 * The raw file without `key` (a copy): builtin again for that key. An object
 * left empty by the removal goes too (`tiers.fast` without fields, `tiers` without tiers).
 */
export function withoutConfigKey(raw: Record<string, unknown>, key: ConfigKeyPath): Record<string, unknown> {
	const next: Record<string, unknown> = structuredClone(raw);
	const ancestors: [Record<string, unknown>, string][] = [];
	let node = next;
	for (const step of key.path.slice(0, -1)) {
		ancestors.push([node, step]);
		const child = node[step];
		if (!isRecord(child)) return next;
		node = child;
	}
	delete node[key.path[key.path.length - 1]];
	for (const [parent, step] of ancestors.reverse()) {
		const child = parent[step];
		if (!isRecord(child) || Object.keys(child).length > 0) break;
		delete parent[step];
	}
	return next;
}

/** A config value as the command shows it: lists bracketed, absent = `(ausente)`. */
export function formatValue(v: unknown): string {
	if (v === undefined) return "(ausente)";
	return Array.isArray(v) ? `[${v.join(", ")}]` : String(v);
}

function withOrigin(fromConfig: unknown, builtin: unknown): string {
	return fromConfig !== undefined ? `${formatValue(fromConfig)} (config)` : `${formatValue(builtin)} (builtin)`;
}

/** The `/herdr` text: every default with its origin (config | builtin), the tiers, the warnings, the path. */
export function formatConfigStatus(loaded: LoadedConfig): string {
	const { defaults, warnings, path } = loaded;
	const lines: string[] = ["herdr-tools — defaults de herdr_dispatch (param de la tool > config > builtin):"];
	for (const key of CONFIG_KEYS) {
		if (key === "tiers") continue;
		// Honest about the one default nobody reads yet (worktree/setup arrive with #38)
		lines.push(`  ${key.padEnd(19)} ${withOrigin(defaults[key], BUILTIN[key])}${key === "worktree" ? " · sin efecto hasta #38" : ""}`);
	}
	for (const tier of TIERS) {
		const fields = (["model", "thinking"] as const).map((field) => `${field} ${withOrigin(defaults.tiers?.[tier]?.[field], BUILTIN_TIERS[tier][field])}`);
		lines.push(`  ${`tiers.${tier}`.padEnd(19)} ${fields.join(" · ")}`);
	}
	lines.push("", `  fichero             ${path}`);
	if (warnings.length > 0) lines.push("", "⚠ config: " + warnings.join(" · "));
	lines.push(
		"",
		"Comandos:",
		"  /herdr config <key> <valor>    e.g. /herdr config topology pane · /herdr config skills a,b · /herdr config tiers.fast.model provider/id",
		"  /herdr config reset [key]      vuelve a builtin (todo, si no hay key)",
	);
	return lines.join("\n");
}

/** What the command offers at each position (`AutocompleteItem`-shaped, no pi import here). */
export interface Completion {
	value: string;
	label: string;
	description?: string;
}

const complete = (values: string[], partial: string, trailingSpace: boolean): Completion[] | null => {
	const items = values.map((v) => ({ value: trailingSpace ? `${v} ` : v, label: v }));
	const filtered = items.filter((i) => i.value.startsWith(partial));
	return filtered.length > 0 ? filtered : null;
};

/** `/herdr <tab>`: the subcommand; keys; values of the key being typed. `null` = nothing to offer. */
export function configCompletions(argumentPrefix: string, names: ResourceNames): Completion[] | null {
	const endsInSpace = /\s$/.test(argumentPrefix);
	const tokens = argumentPrefix.trim().split(/\s+/).filter(Boolean);
	// The token being typed: the next one after a trailing space, else the last real one.
	const position = Math.max(0, endsInSpace ? tokens.length : tokens.length - 1);
	const partial = endsInSpace ? "" : (tokens.at(-1) ?? "");
	if (position === 0) return complete(["config"], partial, true);
	const sub = tokens[0];
	if (sub !== "config") return null;
	// After `config` come the value targets and `reset`; after `config reset`, the keys again.
	if (position === 1) return complete([...allConfigKeys(), "reset"], partial, true);
	const target = tokens[1] ?? "";
	if (position === 2 && target === "reset") return complete(allConfigKeys(), partial, false);
	const key = parseConfigKey(target);
	if (!key) return null;
	if (position === 2) return complete(configValueOptions(key, names), partial, false);
	return null;
}
