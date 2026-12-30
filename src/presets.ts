/**
 * Presets (#93, spec D26): what a kind of agent loads by default — its extensions, skills, context files,
 * model, thinking, appended system prompt, worktree, topology, workspace label and timeout. Five ship with
 * the package (`presets/*.json`, named by their file) and the user replaces or adds to them by name in
 * `~/.pi/agent/herdr-tools/presets.json` (an object keyed by name). Both are read on every call — no reload —
 * and validated with the one schema below: a malformed file is an error naming the file and the path inside
 * it, never a silent fallback. A preset exists to cut context, not to restrict (D26b): no preset is read-only
 * and none restricts tools — it only lists what its layer needs.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { durationError, parseDuration } from "./duration.ts";
import { HerdrToolsError } from "./errors.ts";
import { AGENT_NAME_RE, isRecord, isTopology, peek, type Topology } from "./herdr-types.ts";
import { isThinkingLevel } from "./tiers.ts";

/** A preset, after the schema: every optional field is present only when it was given. */
export interface Preset {
	description: string;
	/** `true`: pi's own inheritance (every installed package and the local extensions of its settings). A list: closed — `[]` loads none — and it owns the list (D1, NUT-63): nothing is injected behind it, so it names `pi-herdr` itself when the role uses the herdr tools, as the shipped presets do. Absent: not a list — the launch's default applies (`extensions: false`: the herdr integrations injected, the mailbox trailer). */
	extensions?: true | string[];
	/** `true`: pi's own skills. A list: closed — `[]` loads none. */
	skills: true | string[];
	contextFiles: boolean;
	model?: string;
	thinking?: string;
	appendSystemPrompt?: string;
	/** NUT-205: the role the preset launches with (`profiles/<role>.md`), when it has one — the call's `profile` wins over it (`launchArgs`). With a role, what the role declares is the role file's, the preset's prompt included. Absent: the preset as it stands. */
	profile?: string;
	worktree: boolean;
	/** Absent → the launch decides (D28 / NUT-234: a tab of the launcher's workspace, or of the builder's when the cwd is its linked worktree) — the preset is the role, not the placement. */
	topology?: Topology;
	/** The workspace/tab label: a literal, or `"$project"` for the basename of the agent's cwd. */
	label?: string;
	timeout?: string;
}

export interface PresetsSource {
	/** The shipped presets: one `<name>.json` per preset. */
	dir: string;
	/** The user's file; absent → the shipped ones only. */
	userFile: string;
}

/** The value of `label` that means «the basename of cwd». */
export const PROJECT_LABEL = "$project";
const KEYS = ["description", "extensions", "skills", "contextFiles", "model", "thinking", "appendSystemPrompt", "profile", "worktree", "topology", "label", "timeout"];

/** The shipped presets: `presets/` next to the extension's entry file. */
export function presetsDirFor(entryFile: string): string {
	return join(dirname(entryFile), "presets");
}

/** The user's file: `<agentDir>/herdr-tools/presets.json`. */
export function userPresetsFile(agentDir: string): string {
	return join(agentDir, "herdr-tools", "presets.json");
}

/** The label as the launch takes it: `"$project"` becomes the basename of `cwd`; anything else is the literal. */
export function resolveLabel(label: string | undefined, cwd: string): string | undefined {
	if (label !== PROJECT_LABEL) return label;
	return basename(cwd) || undefined;
}

function invalid(what: string, where: string | undefined, why: string): HerdrToolsError {
	return HerdrToolsError.validation(where === undefined ? what : `${what}: ${where}`, why);
}

/** The code of a failed read (`ENOENT`, `EISDIR`…), or the error itself when it carries none. */
function errno(err: unknown): string {
	return err instanceof Error && "code" in err ? String(err.code) : String(err);
}

function readJson(path: string, what: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		throw invalid(what, undefined, `cannot be read (${errno(err)})`);
	}
	try {
		return JSON.parse(text);
	} catch (err) {
		throw invalid(what, undefined, `not JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Reads the fields of one raw preset, each reported where it sits: `worktree` in a shipped file,
 * `mine.timeout` in the user's. A bad value is a validation error that names the file and the path inside it.
 */
class PresetFields {
	constructor(
		private readonly raw: Record<string, unknown>,
		private readonly what: string,
		private readonly where: string | undefined,
	) {}

	/** Refuses a key the schema does not have — a typo is never a silent default. */
	knownKeys(): void {
		for (const key of Object.keys(this.raw)) {
			if (!KEYS.includes(key)) throw this.invalid(key, `unknown key (valid: ${KEYS.join(", ")})`);
		}
	}

	/** An optional non-empty string: `undefined` when absent. */
	string(key: string): string | undefined {
		const value = this.raw[key];
		if (value === undefined) return undefined;
		if (typeof value !== "string" || value.trim() === "") throw this.invalid(key, `must be a non-empty string (received ${peek(value)})`);
		return value;
	}

	/** An optional closed list of names, or `true` to inherit: `undefined` when absent, else every entry a non-empty string (`[]` allowed). */
	nameList(key: string): true | string[] | undefined {
		const value = this.raw[key];
		if (value === undefined) return undefined;
		if (value === true) return true;
		if (!Array.isArray(value)) throw this.invalid(key, `must be true (inherit) or a list of names (received ${peek(value)})`);
		return value.map((item, i) => {
			if (typeof item !== "string" || item.trim() === "") throw this.invalid(`${key}[${i}]`, `must be a non-empty name (received ${peek(item)})`);
			return item;
		});
	}

	/** An optional boolean: `undefined` when absent. */
	boolean(key: string): boolean | undefined {
		const value = this.raw[key];
		if (value === undefined) return undefined;
		if (typeof value !== "boolean") throw this.invalid(key, `must be true or false (received ${peek(value)})`);
		return value;
	}

	/** An optional thinking level: `undefined` when absent. */
	thinking(): string | undefined {
		const value = this.raw.thinking;
		if (value !== undefined && !isThinkingLevel(value)) throw this.invalid("thinking", `must be a thinking level (received ${peek(value)})`);
		return value;
	}

	/** The topology; absent → `undefined`: the launch decides (D28's tab — the launcher's, or the builder's workspace by the cwd, NUT-234) — not the preset's business. */
	topology(): Topology | undefined {
		const value = this.raw.topology;
		if (value === undefined) return undefined;
		if (!isTopology(value)) throw this.invalid("topology", `must be tab, pane or workspace (received ${peek(value)})`);
		return value;
	}

	/** An optional duration string; absent → `undefined`. */
	timeout(): string | undefined {
		const value = this.raw.timeout;
		if (value !== undefined && (typeof value !== "string" || parseDuration(value) === undefined)) throw durationError(`${this.what}: ${this.at("timeout")}`, value);
		return value;
	}

	private at(key: string): string {
		return this.where === undefined ? key : `${this.where}.${key}`;
	}

	private invalid(key: string, why: string): HerdrToolsError {
		return invalid(this.what, this.at(key), why);
	}
}

/** The one schema: a preset as JSON (a shipped file, or one entry of the user's file). `where` is the path inside the file already seen (`worker` in the user's). */
export function parsePreset(raw: unknown, what: string, where?: string): Preset {
	if (!isRecord(raw)) throw invalid(what, where, `must be an object (received ${peek(raw)})`);
	const fields = new PresetFields(raw, what, where);
	fields.knownKeys();
	const description = fields.string("description");
	const extensions = fields.nameList("extensions");
	const skills = fields.nameList("skills");
	const contextFiles = fields.boolean("contextFiles");
	const worktree = fields.boolean("worktree");
	const model = fields.string("model");
	const thinking = fields.thinking();
	const appendSystemPrompt = fields.string("appendSystemPrompt");
	const profile = fields.string("profile");
	const topology = fields.topology();
	const label = fields.string("label");
	const timeout = fields.timeout();
	return {
		description: description ?? "",
		// Not `?? []`: an omitted key is not a closed list — the launch's default (the injections, the trailer) applies, as before NUT-63.
		...(extensions !== undefined ? { extensions } : {}),
		skills: skills ?? [],
		contextFiles: contextFiles ?? false,
		worktree: worktree ?? false,
		...(topology !== undefined ? { topology } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinking !== undefined ? { thinking } : {}),
		...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
		...(profile !== undefined ? { profile } : {}),
		...(label !== undefined ? { label } : {}),
		...(timeout !== undefined ? { timeout } : {}),
	};
}

/**
 * Every preset by name: the shipped ones, in file order, then the user's — an entry with a shipped name replaces
 * that preset whole (and keeps its place in the order), any other is added. Read from disk on every call.
 */
export function loadPresets(source: PresetsSource): Map<string, Preset> {
	const presets = new Map<string, Preset>();
	let files: string[];
	try {
		files = readdirSync(source.dir).filter((file) => file.endsWith(".json")).sort();
	} catch (err) {
		throw invalid("presets", undefined, `cannot read ${source.dir} (${errno(err)})`);
	}
	for (const file of files) {
		const path = join(source.dir, file);
		presets.set(file.slice(0, -".json".length), parsePreset(readJson(path, path), path));
	}
	if (!existsSync(source.userFile)) return presets;
	const what = source.userFile;
	const parsed = readJson(what, what);
	if (!isRecord(parsed)) throw invalid(what, undefined, `must be an object: one preset per name (received ${peek(parsed)})`);
	for (const [name, raw] of Object.entries(parsed)) {
		if (!AGENT_NAME_RE.test(name)) throw invalid(what, name, `invalid preset name (${AGENT_NAME_RE})`);
		presets.set(name, parsePreset(raw, what, name));
	}
	return presets;
}

/**
 * The preset by name; an unknown one is an error listing every available preset with its description,
 * one per line, before anything is created.
 */
export function resolvePreset(name: string, presets: Map<string, Preset>, what: string): Preset {
	const preset = presets.get(name);
	if (preset !== undefined) return preset;
	const available = [...presets].map(([presetName, { description }]) => `  ${presetName} — ${description}`);
	throw HerdrToolsError.validation(`${what} "${name}"`, `unknown; available:\n${available.join("\n")}`);
}
