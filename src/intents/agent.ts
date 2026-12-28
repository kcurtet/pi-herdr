/**
 * `herdr_agent` (#93, spec D26): a launch whose defaults come from a preset — one of the five that ship
 * (`presets/`) or one of the user's (`~/.pi/agent/herdr-tools/presets.json`, read on every call: no reload).
 * The preset is the whole profile; the few fields the call passes explicitly (`worktree`, `timeout`) win.
 * Everything else — the task, `cwd`, `name`, the result, the rollback — is `herdr_launch`'s, untouched:
 * it is reached only through its argument object.
 */
import { basename, resolve } from "node:path";

import type { HerdrClient } from "../client/herdr.ts";
import { DURATION_FORMS, parseDuration } from "../duration.ts";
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
}

export interface AgentEnv extends LaunchEnv {
	/** The shipped presets: `presets/` in the package (`presetsDirFor`). */
	presetsDir: string;
}

/**
 * What `herdr_launch` takes, plus `timeout` and `label` — the two a preset carries that its argument object is
 * given in parallel (#92). Passed through here, so they apply the moment the launch reads them; until then the
 * launch names the workspace after the agent and runs without a clock.
 */
export type AgentLaunchArgs = LaunchArgs & { timeout?: string; label?: string };

export async function agent(client: HerdrClient, args: AgentArgs, env: AgentEnv): Promise<LaunchResult> {
	const what = "herdr_agent preset";
	if (typeof args.preset !== "string" || args.preset.trim() === "") throw HerdrToolsError.validation(what, `hace falta el nombre del preset (recibido ${peek(args.preset)})`);
	if (args.timeout !== undefined && parseDuration(args.timeout) === undefined) {
		throw HerdrToolsError.validation("herdr_agent timeout", `debe ser una duración: ${DURATION_FORMS} (un número entero son segundos); recibido ${peek(args.timeout)}`);
	}
	const preset = resolvePreset(args.preset, loadPresets({ dir: env.presetsDir, userFile: userPresetsFile(env.agentDir) }), what);
	return launch(client, launchArgs(preset, args, env.cwd), env);
}

/** The launch's argument object: the preset as defaults, the call's explicit fields on top. `$project` resolves against the agent's cwd, as the launch takes it. */
export function launchArgs(preset: Preset, args: AgentArgs, defaultCwd: string): AgentLaunchArgs {
	const cwd = (args.cwd ?? "").trim() || defaultCwd;
	const timeout = args.timeout ?? preset.timeout;
	return {
		task: args.task,
		taskRef: args.taskRef,
		cwd: args.cwd,
		name: args.name,
		extensions: preset.extensions,
		skills: preset.skills,
		contextFiles: preset.contextFiles,
		...(preset.model !== undefined ? { model: preset.model } : {}),
		...(preset.thinking !== undefined ? { thinking: preset.thinking } : {}),
		...(preset.appendSystemPrompt !== undefined ? { appendSystemPrompt: preset.appendSystemPrompt } : {}),
		topology: preset.topology,
		worktree: args.worktree ?? preset.worktree,
		...(preset.label === undefined ? {} : { label: resolveLabel(preset.label, basename(resolve(cwd))) }),
		...(timeout === undefined ? {} : { timeout }),
	};
}
