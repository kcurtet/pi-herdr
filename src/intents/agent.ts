/**
 * `herdr_agent` (#93, spec D26): a launch whose defaults come from a preset — one of the five that ship
 * (`presets/`) or one of the user's (`~/.pi/agent/herdr-tools/presets.json`, read on every call: no reload).
 * The preset is the whole profile; the few fields the call passes explicitly (`worktree`, `timeout`) win.
 * `skills` is the exception (NUT-171): the call's list is ADDED to the preset's — the preset's first, then the call's,
 * a name already there not repeated; a preset that inherits (`true`) keeps inheriting.
 * Everything else — the task, `cwd`, `name`, the result, the rollback — is `herdr_launch`'s, untouched:
 * it is reached only through its argument object.
 */
import { resolve } from "node:path";

import type { HerdrClient } from "../client/herdr.ts";
import { durationError, parseDuration } from "../duration.ts";
import { HerdrToolsError } from "../errors.ts";
import { peek } from "../herdr-types.ts";
import { loadPresets, resolveLabel, type Preset, resolvePreset, userPresetsFile } from "../presets.ts";
import { launch, type LaunchArgs, type LaunchEnv, type LaunchResult } from "./launch.ts";

export interface AgentArgs {
	/** The preset's name: the one required field. */
	preset?: string;
	task?: string;
	taskRef?: string;
	cwd?: string;
	name?: string;
	/** Wins over the preset's `worktree`. */
	worktree?: boolean;
	/** Wins over the preset's `timeout`: a duration string (#88). */
	timeout?: string;
	/** Added to the preset's `skills` (NUT-171): never a replacement. Resolved by the launch, as `herdr_launch`'s. */
	skills?: string[];
}

export interface AgentEnv extends LaunchEnv {
	/** The shipped presets: `presets/` in the package (`presetsDirFor`). */
	presetsDir: string;
}

/** What the launch takes: the preset's defaults with the call's explicit fields on top, `timeout` and `label` included. */
export type AgentLaunchArgs = LaunchArgs;

export async function agent(client: HerdrClient, args: AgentArgs, env: AgentEnv): Promise<LaunchResult> {
	const what = "herdr_agent preset";
	if (typeof args.preset !== "string" || args.preset.trim() === "") throw HerdrToolsError.validation(what, `hace falta el nombre del preset (recibido ${peek(args.preset)})`);
	if (args.timeout !== undefined && parseDuration(args.timeout) === undefined) throw durationError("herdr_agent timeout", args.timeout);
	const preset = resolvePreset(args.preset, loadPresets({ dir: env.presetsDir, userFile: userPresetsFile(env.agentDir) }), what);
	return launch(client, launchArgs(preset, args, env.cwd), env, "herdr_agent");
}

/** The launch's argument object: the preset as defaults, the call's explicit fields on top — `skills` aside, which is added. `$project` resolves against the agent's cwd, as the launch takes it. */
export function launchArgs(preset: Preset, args: AgentArgs, defaultCwd: string): AgentLaunchArgs {
	const cwd = (args.cwd ?? "").trim() || defaultCwd;
	const timeout = args.timeout ?? preset.timeout;
	return {
		task: args.task,
		taskRef: args.taskRef,
		cwd: args.cwd,
		name: args.name,
		// An omitted `extensions` is not a list: the launch's default (the injections, the trailer) applies.
		...(preset.extensions === undefined ? {} : { extensions: preset.extensions }),
		skills: unionSkills(preset.skills, args.skills),
		contextFiles: preset.contextFiles,
		...(preset.model !== undefined ? { model: preset.model } : {}),
		...(preset.thinking !== undefined ? { thinking: preset.thinking } : {}),
		...(preset.appendSystemPrompt !== undefined ? { appendSystemPrompt: preset.appendSystemPrompt } : {}),
		topology: preset.topology,
		worktree: args.worktree ?? preset.worktree,
		...(preset.label === undefined ? {} : { label: resolveLabel(preset.label, resolve(cwd)) }),
		...(timeout === undefined ? {} : { timeout }),
	};
}

/** NUT-171: the preset's skills plus the call's, the preset's first and the call's in the order given; a name already there is not repeated. A preset that inherits (`true`) keeps inheriting: everything installed already includes the named ones. */
function unionSkills(preset: true | string[], call: string[] | undefined): true | string[] {
	if (preset === true || call === undefined) return preset;
	return [...preset, ...call.filter((name) => !preset.includes(name))];
}
