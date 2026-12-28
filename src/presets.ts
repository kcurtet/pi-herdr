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

import { DURATION_FORMS, parseDuration } from "./duration.ts";
import { HerdrToolsError } from "./errors.ts";
import { isRecord, peek, type Topology } from "./herdr-types.ts";
import { isThinkingLevel } from "./tiers.ts";

/** A preset, after the schema: every optional field is present only when it was given. */
export interface Preset {
	description: string;
	/** `true`: pi's own inheritance (every installed package and the local extensions of its settings). A list: closed — `[]` loads none (the herdr integration and this extension are injected regardless). */
	extensions: true | string[];
	/** `true`: pi's own skills. A list: closed — `[]` loads none. */
	skills: true | string[];
	contextFiles: boolean;
	model?: string;
	thinking?: string;
	appendSystemPrompt?: string;
	worktree: boolean;
	topology: Topology;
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
/** A preset name: like an agent's, so it can be one. */
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const KEYS = ["description", "extensions", "skills", "contextFiles", "model", "thinking", "appendSystemPrompt", "worktree", "topology", "label", "timeout"];
const TOPOLOGIES: Topology[] = ["tab", "pane", "workspace"];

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

function readJson(path: string, what: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		throw invalid(what, undefined, `no se puede leer (${(err as NodeJS.ErrnoException).code ?? err})`);
	}
	try {
		return JSON.parse(text);
	} catch (err) {
		throw invalid(what, undefined, `no es JSON: ${(err as Error).message}`);
	}
}

/** An optional string: `undefined` when absent, a non-empty string otherwise. */
function optionalString(raw: Record<string, unknown>, key: string, what: string, at: (key: string) => string): string | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "") throw invalid(what, at(key), `debe ser un texto no vacío (recibido ${peek(value)})`);
	return value;
}

/** An optional closed list of names, or `true` to inherit: `undefined` when absent, else every entry a non-empty string (`[]` allowed). */
function nameList(raw: Record<string, unknown>, key: string, what: string, at: (key: string) => string): true | string[] | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (value === true) return true;
	if (!Array.isArray(value)) throw invalid(what, at(key), `debe ser true (heredar) o una lista de nombres (recibido ${peek(value)})`);
	return value.map((item, i) => {
		if (typeof item !== "string" || item.trim() === "") throw invalid(what, `${at(key)}[${i}]`, `debe ser un nombre no vacío (recibido ${peek(item)})`);
		return item;
	});
}

function optionalBoolean(raw: Record<string, unknown>, key: string, what: string, at: (key: string) => string): boolean | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw invalid(what, at(key), `debe ser true o false (recibido ${peek(value)})`);
	return value;
}

/** The one schema: a preset as JSON (a shipped file, or one entry of the user's file). `where` is the path inside the file already seen (`worker` in the user's). */
export function parsePreset(raw: unknown, what: string, where?: string): Preset {
	if (!isRecord(raw)) throw invalid(what, where, `debe ser un objeto (recibido ${peek(raw)})`);
	const at = (key: string): string => (where === undefined ? key : `${where}.${key}`);
	for (const key of Object.keys(raw)) if (!KEYS.includes(key)) throw invalid(what, at(key), `clave desconocida (válidas: ${KEYS.join(", ")})`);
	const description = optionalString(raw, "description", what, at);
	const extensions = nameList(raw, "extensions", what, at);
	const skills = nameList(raw, "skills", what, at);
	const contextFiles = optionalBoolean(raw, "contextFiles", what, at);
	const worktree = optionalBoolean(raw, "worktree", what, at);
	const model = optionalString(raw, "model", what, at);
	const thinking = raw.thinking;
	if (thinking !== undefined && !isThinkingLevel(thinking)) throw invalid(what, at("thinking"), `debe ser un nivel de thinking (recibido ${peek(thinking)})`);
	const appendSystemPrompt = optionalString(raw, "appendSystemPrompt", what, at);
	const topology = raw.topology === undefined ? "tab" : raw.topology;
	if (!TOPOLOGIES.includes(topology as Topology)) throw invalid(what, at("topology"), `debe ser tab, pane o workspace (recibido ${peek(topology)})`);
	const label = optionalString(raw, "label", what, at);
	const timeout = raw.timeout;
	if (timeout !== undefined && (typeof timeout !== "string" || parseDuration(timeout) === undefined)) {
		throw invalid(what, at("timeout"), `debe ser una duración: ${DURATION_FORMS} (un número entero son segundos) (recibido ${peek(timeout)})`);
	}
	return {
		description: description ?? "",
		extensions: extensions ?? [],
		skills: skills ?? [],
		contextFiles: contextFiles ?? false,
		worktree: worktree ?? false,
		topology: topology as Topology,
		...(model !== undefined ? { model } : {}),
		...(thinking !== undefined ? { thinking } : {}),
		...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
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
		throw invalid("presets", undefined, `no se puede leer ${source.dir} (${(err as NodeJS.ErrnoException).code ?? err})`);
	}
	for (const file of files) {
		const path = join(source.dir, file);
		presets.set(file.slice(0, -".json".length), parsePreset(readJson(path, path), path));
	}
	if (!existsSync(source.userFile)) return presets;
	const what = source.userFile;
	const parsed = readJson(what, what);
	if (!isRecord(parsed)) throw invalid(what, undefined, `debe ser un objeto: un preset por nombre (recibido ${peek(parsed)})`);
	for (const [name, raw] of Object.entries(parsed)) {
		if (!NAME.test(name)) throw invalid(what, name, `nombre de preset inválido (${NAME})`);
		presets.set(name, parsePreset(raw, what, name));
	}
	return presets;
}

/** The preset by name; an unknown one is an error listing every available name, before anything is created. */
export function resolvePreset(name: string, presets: Map<string, Preset>, what: string): Preset {
	const preset = presets.get(name);
	if (preset === undefined) throw HerdrToolsError.validation(`${what} "${name}"`, `desconocido; disponibles: ${[...presets.keys()].join(", ")}`);
	return preset;
}
