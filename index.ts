/**
 * herdr-tools — pi extension to operate herdr over its unix socket (spec #32).
 *
 * This file is the ONLY place that imports pi. Everything it uses lives below
 * in `src/` (transport ← client ← intents/session) and is tested without pi.
 *
 * Tool contract for the model (§4): every tool returns text meant to be read
 * by the model and fails by throwing `Error` with the `herdr-tools:` prefix.
 * Outside herdr the tools are registered all the same and fail with a clear
 * `no herdr (…)` error.
 *
 * Stateless (#65) as to config: nothing is read from a config file and no job
 * re-arms at `session_start`. The session keeps two registries — the panes without an
 * agent that the model opened (#37: herdr_open, herdr_run's own) and the agents it
 * launched with herdr_launch (#56). Both outlive the instance (NUT-169, NUT-150): their
 * live records are written to the session's launch file
 * (`~/.cache/herdr-tools/launches/<pane>.json`, launch-store.ts — the launches under
 * `records`, the openings with the panes this session created inside them under
 * `openings`; the run panes stay in memory only) and the instance that replaces this
 * one after a `/reload` re-adopts them (readopt.ts): `herdr_close` still owns them —
 * an opened workspace by its id, one of its panes by its pane id — the agents still
 * listed are watched again and the gone ones are kept `gone`; the watcher (#92: one timer
 * over the live records, started only while there is something to watch) is re-armed on
 * the remainder of their clocks. Its notices (SETTLED/BLOCKED/GONE/TIMEOUT) are messages that
 * start this session's turn. The extension starts no pi-monitor job (D28, #94): the
 * mailbox is direct.
 *
 * Who may reach whom (the spec NUT-61): a mutating tool asks `src/session/admission.ts` whether its caller —
 * the session's pane, `HERDR_PANE_ID` — may reach its target, read live at every call from the session files under
 * the cache root and the herdr tree: what this session launched or opened, and who is seated in its cwd; nobody
 * else, and no `force`. `herdr_send` asks it since NUT-191, `herdr_ask` since NUT-192, `herdr_keys` and `herdr_run` (with a `pane`) since NUT-193; `herdr_close` keeps its own rule.
 */
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createClient, type HerdrClient } from "./src/client/herdr.ts";
import { machineReadClientFor } from "./src/client/machine.ts";
import { listSavedMachines, type MachineLister } from "./src/machine.ts";
import type { ModelLookup } from "./src/models.ts";
import type { Transport } from "./src/transport/socket.ts";
import { closeTargets } from "./src/intents/close.ts";
import { sendKeys } from "./src/intents/keys.ts";
import type { ReachEnv } from "./src/session/admission.ts";
import { ASK_LINES, ASK_TIMEOUT_MAX_MS, ASK_TIMEOUT_MS, ask } from "./src/intents/ask.ts";
import { send } from "./src/intents/send.ts";
import { deliveriesFor } from "./src/session/deliveries.ts";
import { openPanel } from "./src/intents/open.ts";
import { launch, type LaunchResult } from "./src/intents/launch.ts";
import { agent } from "./src/intents/agent.ts";
import { revive } from "./src/intents/revive.ts";
import { DURATION_FORMS } from "./src/duration.ts";
import { presetsDirFor } from "./src/presets.ts";
import { runCommand } from "./src/intents/run.ts";
import { layout } from "./src/intents/layout.ts";
import { readAgentOutput } from "./src/intents/read.ts";
import { READ_DEFAULT_LINES } from "./src/readclean.ts";
import { STATUS_DEFAULT_LINES, STATUS_MAX_AGENT_READS, status } from "./src/intents/status.ts";
import { gitRunner } from "./src/git.ts";
import { OwnedRegistry } from "./src/session/owned.ts";
import { LaunchRegistry } from "./src/session/launches.ts";
import { defaultCacheRoot, fileLaunchStore, launchFileFor, PROMPTS_DIR } from "./src/session/launch-store.ts";
import { readopt, readoptOpenings } from "./src/session/readopt.ts";
import { createWatcher } from "./src/watcher/watcher.ts";

const MACHINE_DESCRIPTION =
	"Saved herdr machine (label or id from `herdr machine list`): the result is that machine's, read through `herdr --machine` without touching the local one. " +
	"Unknown or disabled → an error with the saved ones; unreachable → an explicit error with the reason, never the local tree.";
const machineParam = () => Type.Optional(Type.String({ description: MACHINE_DESCRIPTION }));

const StatusParams = Type.Object(
	{
		scope: Type.Optional(
			Type.String({
				description:
					"Narrows to one branch: workspace_id (w1), tab_id (w1:t2), pane_id (w1:p2) or an agent name. Omitted = everything. With scope you see the element's detail and its last lines.",
			}),
		),
		lines: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: `Last N clean lines per agent (default ${STATUS_DEFAULT_LINES}; 0 = the tree only, no output read).`,
			}),
		),
		machine: machineParam(),
	},
	{ $id: "HerdrStatusParams" },
);

const ReadParams = Type.Object(
	{
		target: Type.String({ description: "Agent name or pane_id (w1:p2), as herdr_status prints them." }),
		lines: Type.Optional(
			Type.Integer({ minimum: 0, description: `Last N clean lines (default ${READ_DEFAULT_LINES}; 0 = nothing, no request).` }),
		),
		source: Type.Optional(
			Type.String({
				description: "Valid for agent names and pane_ids (default recent_unwrapped; visible = the visible screen). Values: visible|recent|recent_unwrapped|detection.",
			}),
		),
		machine: machineParam(),
	},
	{ $id: "HerdrReadParams" },
);

/** NUT-48: the rule of a `model`, said once wherever the model reads about it (the parameter and the descriptions of both launch tools): the check comes before the launch. */
const MODEL_RULE =
	"A `model` is resolved through pi's model registry before anything is created (the call's, the role's or the preset's): an unknown provider, an id its provider does not carry or a bare id is refused naming the known models — nothing is launched, no pane, no worktree, no record. ";

/**
 * NUT-148, NUT-179: how a builder is launched — the rule, said once wherever the model reads about the worktree (herdr_launch's
 * parameter and description, herdr_agent's parameter and description). The presets are the rule (D7 of the decision log); a raw
 * `herdr_launch` is the exception and creates a worktree only when the call says so.
 */
export const BUILDER_RECIPE =
	"Builders are launched with the `worker` preset of `herdr_agent` from the main checkout (own worktree, nested workspace); worktrees are never created by hand";

/**
 * A role by name (NUT-196, NUT-199): the rule, said once wherever the model reads about a `profile` (the parameter of both launch
 * tools). The role's file is the base; an explicit list only narrows it.
 */
export const PROFILE_RULE =
	"The profile is the base: an explicit `skills`/`extensions`/`tools` list may only narrow it (a name the role does not carry is refused, naming the role's), `thinking` must equal the role's (a different one is refused naming it), an explicit `model` overrides and an explicit `appendSystemPrompt` goes after the role's prompt; `tier` does not apply with a profile.";
const PROFILE_WHERE =
	"A role by name: its file (`profiles/<role>.md` under the agent directory — YAML front matter + the role's prompt) is read on this call and is the base of the child's flags: `thinking` as the role fixes it, `tools` as `--tools` when it declares an allowlist, `model` when it declares one, its skills and extensions, and its body as the appended system prompt. ";
const PROFILE_REFUSALS =
	" An unknown role is an error listing the known ones with their descriptions; a missing `profiles/` directory or a malformed file is an error naming the file — nothing is launched.";

/**
 * What `herdr_launch` (#56) and `herdr_agent` (#93) take with the same meaning: the task and its
 * file, where the agent works, and the pi CLI flags (#39) with their tiers. The tiers are the builtin three
 * (R3): nothing is read from a config file (#65).
 */
const CWD_TEXT = "The agent's working directory (default: your cwd).";
const AGENT_PARAMS = {
	task: Type.Optional(
		Type.String({
			description:
				"Text of the task. Mutually exclusive with taskRef unless you want both: then taskRef is the task and task is the «notes of this run» appended at the end.",
		}),
	),
	taskRef: Type.Optional(
		Type.String({ description: "Path to a reusable task file (~ expanded; relative to YOUR cwd, not the agent's). Its content IS the task; task may add notes. Readable UTF-8 text only, at most 64 KiB: a larger or a binary file is refused, nothing launched." }),
	),
	cwd: Type.Optional(Type.String({ description: CWD_TEXT })),
	kind: Type.Optional(Type.String({ description: "Agent kind (default pi). With kind ≠ pi, the pi CLI flags are an error." })),
	skills: Type.Optional(
		Type.Union([Type.Boolean(), Type.Array(Type.String(), { minItems: 1 })], {
			description:
				"Solo kind pi. false (default): `--no-skills`. true: pi inherits its skills natively. A list of names or paths: only those (`--no-skills --skill …`), resolved to paths BEFORE anything is created (an unknown name is an error). With a `profile`, a list may only narrow the role's.",
		}),
	),
	extensions: Type.Optional(
		Type.Union([Type.Boolean(), Type.Array(Type.String(), { minItems: 1 })], {
			description:
				"Solo kind pi. false (default): `--no-extensions` with herdr's state integration and this very extension injected: the child can use the herdr tools. true: pi inherits its extensions. A list of names, `owner/repo` or paths: only those, nothing is injected behind (the list rules, NUT-63): the child is left without the mailbox trailer unless the list names this very extension; the watcher still reports its settling; close it with herdr_close by its name. With a `profile`, a list may only narrow the role's.",
		}),
	),
	contextFiles: Type.Optional(
		Type.Boolean({ description: "Only for kind pi. false (default): `--no-context-files` (the task carries the context). true: pi discovers AGENTS.md/CLAUDE.md natively." }),
	),
	appendSystemPrompt: Type.Optional(
		Type.String({ description: "Only for kind pi. Text or path pi appends to the agent's system prompt (`--append-system-prompt`; when the path exists, its content). A text is written to a file under the cache and the child receives its path (NUT-187: herdr refuses a multi-line argument in a worktree pane); an existing path — absolute, or existing from the child's cwd, as pi judges it — passes as it came and is never touched; a file: readable text, at most 64 KiB (NUT-247: a larger or binary one is refused naming the path, nothing launched)." }),
	),
	tier: Type.Optional(
		Type.Union([Type.Literal("frontier"), Type.Literal("standard"), Type.Literal("fast")], {
			description:
				"Only for kind pi. The agent's tier: frontier = thinking high (architecture, research), standard = no flags (execution), fast = thinking low (mechanical tasks). Builtin tiers only — nothing is read from a config file; explicit `model`/`thinking` win field by field.",
		}),
	),
	model: Type.Optional(Type.String({ description: "Only for kind pi. Explicit `provider/id` (wins over the tier's model, and over a role's). " + MODEL_RULE })),
	thinking: Type.Optional(
		Type.Union(
			[Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")],
			{ description: "Only for kind pi. Explicit thinking level (wins over the tier's thinking). With a `profile`, it must equal the role's." },
		),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description:
				"Only for kind pi. A list of tool names or patterns (`read`, `bash`, `herdr_*`) — pi's `--tools` allowlist: the child gets those only (MCP tools stay unless an entry starts with `mcp__`). Absent: untouched, pi's own selection. With a `profile`, it may only narrow the role's.",
		}),
	),
	profile: Type.Optional(
		Type.String({
			description: PROFILE_WHERE + PROFILE_RULE + PROFILE_REFUSALS,
		}),
	),
};

const OpenParams = Type.Object(
	{
		cwd: Type.Optional(Type.String({ description: "Directory of the pane (default: your cwd). Must exist." })),
		label: Type.Optional(Type.String({ description: "Label of the tab or workspace (default: basename of the cwd). A pane carries no label." })),
		topology: Type.Optional(
			Type.Union([Type.Literal("tab"), Type.Literal("pane"), Type.Literal("workspace")], {
				description: "tab (default; a new tab in this session's workspace) | pane (split to the right of this session's pane) | workspace (new; refused when a live workspace already sits in `cwd` — a folder holds one workspace: launch a tab there or close it first).",
			}),
		),
		direction: Type.Optional(Type.Union([Type.Literal("right"), Type.Literal("down")], { description: "Only with topology pane (default right)." })),
	},
	{ $id: "HerdrOpenParams" },
);

const LayoutParams = Type.Object(
	{
		action: Type.Union(
			[Type.Literal("move"), Type.Literal("swap"), Type.Literal("resize"), Type.Literal("zoom"), Type.Literal("split"), Type.Literal("rename"), Type.Literal("focus")],
			{ description: "What to do with the target (one herdr command per action)." },
		),
		pane: Type.Optional(Type.String({ description: "Target: pane_id (w1:p2) or agent name (its pane) where a pane is expected." })),
		tab: Type.Optional(Type.String({ description: "Destination tab of move (the pane enters as a split in that tab; without newTab/workspace/label), or the tab of rename/focus (w1:t2)." })),
		workspace: Type.Optional(Type.String({ description: "Workspace (w3) where move's newTab goes, or the workspace of rename/focus." })),
		newTab: Type.Optional(Type.Boolean({ description: "move: into a new tab (in `workspace`, else in the pane's workspace; without tab/targetPane/direction/ratio). With `label` as its label." })),
		targetPane: Type.Optional(
			Type.String({ description: "move: beside which pane of the destination tab (requires tab). swap: the other pane of an explicit pair (instead of direction). In both: pane id or agent name." }),
		),
		direction: Type.Optional(
			Type.Union(
				[Type.Literal("left"), Type.Literal("right"), Type.Literal("up"), Type.Literal("down")],
				{ description: "move/split: right|down (default right). swap/resize: left|right|up|down (required)." },
			),
		),
		ratio: Type.Optional(Type.Number({ description: "move/split: size of the new pane, between 0 and 1 (herdr's default)." })),
		amount: Type.Optional(Type.Number({ description: "resize: how much (herdr's default)." })),
		mode: Type.Optional(Type.Union([Type.Literal("on"), Type.Literal("off"), Type.Literal("toggle")], { description: "zoom (default toggle)." })),
		label: Type.Optional(Type.String({ description: "rename: the new label (required). move + newTab: the new tab's label." })),
		cwd: Type.Optional(Type.String({ description: "split: cwd of the new pane (default: the split pane's)." })),
	},
	// NUT-194: closed on purpose, as herdr_keys's — there is no `force` on layout (spec NUT-61, D-B), and pi rejects an unknown argument only when the schema says so.
	{ $id: "HerdrLayoutParams", additionalProperties: false },
);

/** What both launch tools return as `details`: the ids and the outcome of a launch. */
function launchDetails(result: LaunchResult) {
	return {
		name: result.name,
		paneId: result.paneId,
		tabId: result.tabId,
		workspaceId: result.workspaceId,
		cwd: result.cwd,
		...(result.branch ? { branch: result.branch } : {}),
		...(result.setup ? { setup: result.setup } : {}),
		...(result.profile ? { profile: result.profile } : {}),
		...(result.inWorkspaceOf ? { inWorkspaceOf: result.inWorkspaceOf } : {}),
		...(result.note ? { note: result.note } : {}),
		blocked: result.blocked,
	};
}

/** `herdr_launch` (#56): the shared params, with its own task (optional), name, topology (default: tab, D28) and tier text (R3: builtin tiers only). */
const LaunchParams = Type.Object(
	{
		...AGENT_PARAMS,
		// NUT-234: the shared `cwd` text plus the one clause of this tool — without a `topology`, whose workspace the tab opens in follows the cwd.
		cwd: Type.Optional(Type.String({ description: `${CWD_TEXT} Without topology and without a worktree: in a linked worktree where a live agent (its builder) works, the new one opens a tab in that agent's workspace; anywhere else, in a tab of this session's workspace.` })),
		task: Type.Optional(
			Type.String({
				description:
					"Text of the task. Mutually exclusive with taskRef unless you want both: then taskRef is the task and task is the «notes of this run» appended at the end. Without a task the agent starts idle.",
			}),
		),
		name: Type.Optional(
			Type.String({
				description:
					"Agent name (^[a-z][a-z0-9_-]{0,31}$). By default a slug of the task; without a task, `pi`. An explicit name that collides with a live agent is an error and suggests -2.",
			}),
		),
		topology: Type.Optional(
			Type.Union([Type.Literal("workspace"), Type.Literal("tab"), Type.Literal("pane")], {
				description:
					"tab (default; a new tab in this session's workspace — without a topology, rather in the workspace of the live agent whose linked worktree is the cwd, said (the builder's) in the result) | workspace (a new workspace with label = agent name; refused when a live workspace already sits in `cwd` — a folder holds one workspace) | pane (split to the right of this session's pane, at 0.45). An explicit topology always wins.",
			}),
		),
		worktree: Type.Optional(
			Type.Boolean({
				description:
					"`false` by default — a tab of this session's workspace; builders are launched with the `worker` preset of `herdr_agent`, which turns it on. " +
					"`true` gives the agent its own worktree (branch <name> = directory = label = agent name, under ~/.local/share/herdr/worktrees/<repo>/<name>, created from the default branch) inside a herdr workspace of its own; `topology` does not apply and is ignored. " +
					BUILDER_RECIPE +
					" — with `true`, a cwd that is already a linked worktree is refused before anything is created (linked_worktree_source) — unless this session launched that workspace and its record is still live: then the agent joins that worktree (a tab of its workspace, with that cwd, without its own worktree or setup; one workspace per feature, NUT-149) — and the same from any checkout, the main one included, when `name` (or the task's slug) is the branch of a live launch of this session: it joins its worktree and the agent takes the first free name over it (name-2 if the owner lives, said in the note), never a second worktree, and herdr_close of the owner never removes a worktree another live record still uses. " +
					"`true` outside a repo → validation error. The setup runs in its pane BEFORE the agent starts; if it fails, everything is undone and the agent never starts.",
			}),
		),
		setupCommand: Type.Optional(
			Type.String({
				description:
					"Only with worktree. A ONE-line preparation command that runs in the worktree's pane before the agent starts (the user's interactive shell types it as is). Absent or \"auto\": detected by the lockfile (pnpm-lock.yaml → pnpm install --frozen-lockfile, bun.lock/bun.lockb → bun install, yarn.lock → yarn install --immutable, uv.lock → uv sync --locked, package-lock.json → npm ci; without a known lockfile, nothing — the result says so). \"none\": no setup. No `;` (an earlier command could fail and still say OK), no leading `#` (a comment), and no background `&`: a background command cannot be certified (`&&`, `>&` and `&>` are fine). At most 10 min and no unclosed quotes; if it fails or does not finish, everything is undone and the agent does not start.",
			}),
		),
		timeout: Type.Optional(
			Type.String({
				description: "The watcher's clock while the agent works: a duration — 30s, 45m, 2h, 1h30m, or a lone integer (seconds). When it runs out you get TIMEOUT <name> <pane> with its last lines; what was launched STAYS in herdr (not closed). Without it, no clock; without a task (neither task nor taskRef) it does nothing.",
			}),
		),
		close: Type.Optional(
			Type.Boolean({
				description: "True → on a clean settle (idle|done) the watcher closes what was launched (CLOSED in the notice). Never on BLOCKED, GONE or TIMEOUT: there you close it yourself with herdr_close. Default false; without a task (neither task nor taskRef) it does nothing.",
			}),
		),
		label: Type.Optional(
			Type.String({
				description: "The label of the workspace (or tab) being created; default = agent name. No effect with a worktree (there the label is the agent name).",
			}),
		),
	},
	{ $id: "HerdrLaunchParams" },
);

/** `herdr_agent` (#93, D26): a preset by name, plus the few fields the call may pass on top of it — `worktree` and `timeout` winning, `skills` added (NUT-171); and a role by name (`profile`, NUT-199), to which the preset yields what the role declares — the preset's own role by default (NUT-205), the call's when given. The rest comes from the preset. */
const AgentParams = Type.Object(
	{
		preset: Type.String({
			description:
				"Preset name: master | orchestrator | worker | reviewer | scratch, or one from the user's file ~/.pi/agent/herdr-tools/presets.json (read on every call: no reload). Unknown → an error with the available ones, and nothing is launched.",
		}),
		task: AGENT_PARAMS.task,
		taskRef: AGENT_PARAMS.taskRef,
		cwd: AGENT_PARAMS.cwd,
		name: LaunchParams.properties.name,
		worktree: Type.Optional(Type.Boolean({ description: "Wins over the preset's: true → own worktree (as in herdr_launch), false → a normal launch (the launch decides the tab's workspace: the launcher's, or the builder's when the cwd is its linked worktree). " + BUILDER_RECIPE + " (the worker preset carries it on)." })),
		timeout: Type.Optional(Type.String({ description: `Wins over the preset's. A duration: ${DURATION_FORMS} (a lone integer is seconds).` })),
		skills: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description:
					"List of names or paths ADDED to the preset's skills (never replacing them): the preset's first, then these in the order given, without repeating one already present; a preset that inherits keeps inheriting. They are resolved at launch as in herdr_launch (an unknown name is an error and nothing is created). With a role (the preset's or the one you pass), the list narrows the role's instead of being added.",
			}),
		),
	profile: Type.Optional(
		Type.String({
			description:
				PROFILE_WHERE +
				"With herdr_agent the preset keeps the launch shape (worktree, topology, label, timeout) and yields to the role what the role declares; this param defaults to the preset's own role (`profile` in its file — every shipped one has one) and wins over it when given. " +
				PROFILE_RULE +
				PROFILE_REFUSALS,
		}),
	),
	},
	{ $id: "HerdrAgentParams" },
);

const RunParams = Type.Object(
	{
		command: Type.String({ description: "Command typed into the pane (as is, with enter at the end)." }),
		pane: Type.Optional(
			Type.String({
				description: "pane_id (w1:p2) of an existing pane to run it in (nothing is created or closed). Omitted: an own pane opens (a split to the right of this session's pane).",
			}),
		),
		cwd: Type.Optional(Type.String({ description: "Only without pane: directory of the own pane (default: your cwd)." })),
		waitOutput: Type.Optional(
			Type.Object(
				{
					match: Type.Optional(Type.String({ description: "Substring that must appear in an output line (exclusive with regex)." })),
					regex: Type.Optional(Type.String({ description: "Regular expression (Rust regex syntax) that must match a whole line by anywhere-match (exclusive with match)." })),
					timeoutMs: Type.Optional(Type.Integer({ minimum: 0, description: "How long to wait at most (default 600000 = 10 min; max 600000)." })),
					lines: Type.Optional(Type.Integer({ minimum: 1, description: "Clean output lines returned and search window (default 40; min 1)." })),
				},
				{ description: "Wait for an output line: exactly one of match or regex. Without waitOutput the call is fire-and-forget." },
			),
		),
		keep: Type.Optional(Type.Boolean({ description: "Only without pane: true keeps the own pane when done (default: closed by itself after the wait or the timeout)." })),
	},
	// NUT-193: closed on purpose — there is no `force` on run (spec NUT-61, D-B), and pi rejects an unknown argument only when the schema says so.
	{ $id: "HerdrRunParams", additionalProperties: false },
);

const KeysParams = Type.Object(
	{
		target: Type.String({ description: "Agent name or pane_id (w1:p2), as herdr_status prints them." }),
		keys: Type.Array(Type.String(), {
			minItems: 1,
			description:
				"Keys in herdr's syntax (verified): names enter, return, esc, escape, tab, backspace, space, up, down, left, right, minus, plus…, f1..f99; a character (h, 7, +); mod+…+base with ctrl|control|shift|alt|super|meta|cmd (ctrl+c, shift+tab, alt+x); C-c = ctrl+c. NO hyphens: ctrl-c is not valid, it is ctrl+c. home/end/insert/delete/pageup do not exist. For text use herdr_run.",
		}),
	},
	// NUT-193: closed on purpose — there is no `force` on keys (spec NUT-61, D-B).
	{ $id: "HerdrKeysParams", additionalProperties: false },
);

const SendParams = Type.Object(
	{
		to: Type.String({ description: "Agent name or pane_id (w1:p2) of the receiver, as herdr_status prints them." }),
		text: Type.String({ description: "The message. It arrives with the frame `[Message from <you> <your pane>]` in front: the receiver knows who is talking." }),
		requestId: Type.Optional(
			Type.String({
				description:
					"NUT-190: makes the call idempotent — generate it (`<your pane>:<slug>`) and reuse it on a retry. The result says `delivered` (typed now) or `duplicate` (typed once before: nothing is typed a second time, the time of the first delivery is named); a target that is gone is `not_found`. Without it nothing changes.",
			}),
		),
	},
	// NUT-191: closed on purpose — there is no `force` on send (spec NUT-61, D-B), and pi rejects an unknown argument only when the schema says so.
	{ $id: "HerdrSendParams", additionalProperties: false },
);

/** `herdr_revive` (NUT-237): the dead agent's name, the orchestrator's text, the new clock and whether the session resumes. */
const ReviveParams = Type.Object(
	{
		name: Type.String({ description: "Agent name of the launch to revive, as herdr_status prints it (^[a-z][a-z0-9_-]{0,31}$) — this session's record of it is the source (cwd, workspace, session); the revived agent keeps the name." }),
		text: Type.String({ description: "What happened and where to continue (required): the agent's task on return, e.g. «a 429 cut you at …; continue NUT-215 from `git status --short` and `git log main..HEAD`; the brief at …». One line goes in front: `[revived by <you> — your previous run stopped; your context is the session's]` when a session resumes, `[revived by <you> — your previous run stopped; you start without your previous context]` when none does (a record without `sessionId`, or `session: false`) — then say in the text what the agent must know." }),
		timeout: Type.Optional(Type.String({ description: "The watcher's clock while the revived agent works: a duration — 30s, 45m, 2h, 1h30m, or a lone integer in a string (seconds). When it runs out you get TIMEOUT <name> <pane> with its last lines; what was launched STAYS in herdr. Default none; the old record's clock does not carry over (a revive is a new run)." })),
		session: Type.Optional(Type.Boolean({ description: "Default true: the record's session is resumed exactly (`--session <sessionId>`) and the agent comes back with its context; a record without one (launched before sessions were recorded) starts fresh and the result says so. `false`: a fresh session in the same checkout, when a clean start is wanted. `--continue` is never used: two sessions can share a worktree." })),
	},
	{ $id: "HerdrReviveParams", additionalProperties: false },
);

const AskParams = Type.Object(
	{
		to: Type.String({ description: "Agent name or pane_id (w1:p2) you ask, as herdr_status prints them." }),
		text: Type.String({ description: "The question, brief. It arrives with the frame `[Question from <you> <your pane> — answer briefly now; your answer is delivered to <you>]` in front." }),
		timeoutMs: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: ASK_TIMEOUT_MAX_MS,
				description: `How long to wait at most for the receiver to settle (default ${ASK_TIMEOUT_MS}; max ${ASK_TIMEOUT_MAX_MS}). Running out is NOT an error: a timeout result with its state and last lines.`,
			}),
		),
		lines: Type.Optional(Type.Integer({ minimum: 1, description: `The last N clean lines of its answer (default ${ASK_LINES}; min 1).` })),
		requestId: Type.Optional(
			Type.String({
				description:
					"NUT-190: makes the ask idempotent — generate it (`<your pane>:<slug>`) and reuse it on a retry (a timeout, a reloaded session). A repeated one is answered at once with outcome `duplicate` and the time of the first delivery: nothing is typed or waited a second time; read the answer with herdr_read. A target that is gone is `not_found`. Without it nothing changes.",
			}),
		),
	},
	// NUT-192: closed on purpose, as herdr_send's — there is no `force` on ask (spec NUT-61, D-B), and pi rejects an unknown argument only when the schema says so.
	{ $id: "HerdrAskParams", additionalProperties: false },
);

const CloseParams = Type.Object(
	{
		targets: Type.Array(Type.String(), {
			description:
				"Agents launched by this session (name or pane_id) or panes/tabs/workspaces by id or label: those this session created (herdr_agent, herdr_launch, herdr_open, herdr_run) close without more; anything else requires force. A launch with a branch loses its worktree only if the checkout is clean and the branch is at its base; otherwise it stays open with the reason and the record stays live (… NOT closed — worktree kept: …); it also stays while another agent lives there, whatever its state — see «When the workspace closes» in the README. The launch's own agent moved out of the worktree's workspace (idle or done) closes first — the reply says «pane <id> closed in <workspaceId>» before the worktree line; a working or blocked one refuses the close, nothing closed.",
		}),
		force: Type.Optional(
			Type.Boolean({
				description: "Closes also what this session did NOT create and what has a live agent inside. Without force, the reply says what lives there and closes nothing alien.",
			}),
		),
	},
	{ $id: "HerdrCloseParams" },
);

/** The injection seam: what the default export may take instead of the process — env, cwd, agent dir, the entry file, the presets dir, the transport. */
export interface HerdrToolsDeps {
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd: the default cwd of launched agents, the base of relative taskRef paths, and — since NUT-191 — the admission's rule 2 (a target seated in it is reachable). */
	cwd?: string;
	/** pi's agent dir (default: pi's own `getAgentDir()`): the skills/extensions a list names, the state integration. */
	agentDir?: string;
	/** This extension's entry file as it was loaded (default: this very file): injected into every launched pi that does not name its extensions (a list names it itself). */
	selfExtension?: string;
	/** The shipped presets (default: `presets/` next to this extension's entry file). */
	presetsDir?: string;
	/** NUT-169: the cache root the launch file lives under (default: `XDG_CACHE_HOME`, else `~/.cache`). Every test passes a temporary one: the real `~` is never read. */
	cacheRoot?: string;
	/** NUT-187: where a launch writes a prompt text for the child (default: `<cache root>/herdr-tools/prompts`). */
	promptsDir?: string;
	/** The watcher's poll period in ms (default: the watcher's 2 s); the tests' seam. */
	watchPollMs?: number;
	/** Wire seam (live demos, tests): default to the unix socket at `env.HERDR_SOCKET_PATH`. */
	transport?: Transport;
	/** NUT-48: a stand-in for pi's model registry (tests); default: the one pi hands each tool call (`ctx.modelRegistry`). Absent both → a `model` is refused, never passed on unchecked. */
	modelRegistry?: ModelLookup;
}

/** Seam for tests: pi calls the default export with one argument. */
export type HerdrToolsInject = Partial<HerdrToolsDeps>;

export default function herdrToolsExtension(pi: ExtensionAPI, inject: HerdrToolsInject = {}) {
	const env = inject.env ?? process.env;
	const home = env.HOME;
	/** The saved machines of the local tree's last line: read from herdr's config, never probed (#58). */
	const listMachines: MachineLister = () => listSavedMachines(env);
	const cwd = inject.cwd ?? process.cwd();
	// pi's own notion of its config dir (`--agent-dir` / PI_CODING_AGENT_DIR aware; today ~/.pi/agent). The
	// child inherits the environment, so it resolves the same resources.
	const agentDir = inject.agentDir ?? getAgentDir();
	// Where this extension was loaded from (verified under pi's jiti loader and under node): the path handed
	// to the child with `-e`, so it gets the herdr tools too.
	const selfExtension = inject.selfExtension ?? import.meta.filename;
	const presetsDir = inject.presetsDir ?? presetsDirFor(selfExtension);
	const client: HerdrClient = createClient({ env, transport: inject.transport });
	// The launch file, per pane, under the cache root (NUT-169): both registries write through the ONE store over it —
	// the launches under `records`, the openings under `openings` (NUT-150) — so neither's write drops the other's.
	const cacheRoot = inject.cacheRoot ?? defaultCacheRoot(env);
	const launchFile = launchFileFor(cacheRoot, env.HERDR_PANE_ID);
	// NUT-187: where a prompt text is written for the child (`<cache root>/herdr-tools/prompts`), never the real `~` in a test.
	const promptsDir = inject.promptsDir ?? (cacheRoot === undefined ? undefined : join(cacheRoot, PROMPTS_DIR));
	const store = launchFile === undefined ? undefined : fileLaunchStore(launchFile);
	// Panes without an agent that this session opened (#37): herdr_open's and herdr_run's own. The openings outlive the instance (NUT-150); the run panes are memory only.
	const owned = new OwnedRegistry(store);
	// The admission's sources beyond the environment and this session's cwd (NUT-191/193/194): the cache root of the session files, and the run panes (memory only: in no file).
	const admissionSources = (): Pick<ReachEnv, "cacheRoot" | "ownPanes"> => ({ cacheRoot, ownPanes: owned.live().filter((r) => r.kind === "run").map((r) => r.paneId) });
	// NUT-190: the delivery ledger of this caller pane — its file under the cache root, so the next instance in the pane knows what this one delivered.
	const deliveries = deliveriesFor(cacheRoot, env.HERDR_PANE_ID);
	// Agents this session launched with herdr_launch (#56). Memory, and the launch file: the records outlive the instance.
	const launches = new LaunchRegistry(store);
	// #92: the extension's own watcher — one timer over the live launches it prompted; a settle, a blocked, a gone or a timeout is a message that starts this session's turn.
	const watcher = createWatcher({
		client,
		launches,
		deliver: (text) => void pi.sendMessage({ customType: "herdr-tools", content: text, display: true }, { triggerTurn: true }),
		// Git from this process for the launch's worktree (#38, its rollback and the D7 rule).
		git: { run: gitRunner },
		...(inject.watchPollMs !== undefined ? { pollMs: inject.watchPollMs } : {}),
	});
	// #65 holds at load: no handler, no timer. Both come with the first prompted launch — or with what the previous instance left (NUT-169).
	let armed = false;
	/** Arms the watcher once anything this session prompted is live and still being followed: the timer runs only while there is something to watch (started here, never at session_start). */
	const armWatcher = () => {
		if (armed || !launches.live().some((rec) => rec.prompted && rec.status === "live")) return;
		armed = true;
		// NUT-169: the store goes with the session first — a close the watcher still has in flight (close:true) must not rewrite the file after stop(); the next instance heals what that leaves through its own rules.
		pi.on("session_shutdown", () => {
			launches.detach();
			owned.detach();
			watcher.stop();
		});
		watcher.start();
	};
	// NUT-169: what the previous instance of this pane launched is re-adopted at load, nothing dropped — the agents herdr still lists are watched again, on the remainder of their clock; the gone ones are kept gone for herdr_close. Without a file (no pane, nothing launched) nothing is asked (readopt.ts).
	// A throw in there is swallowed, like a delivery that throws: at load nobody can be told, and an unhandled rejection would be worse than a session that simply did not re-adopt. There is nothing to log it to.
	void readopt(launches, client)
		.then((report) => {
			// NUT-204: a record found closing at load is told — the close that was out died with the previous instance, herdr_close finishes it.
			if (report !== "") void pi.sendMessage({ customType: "herdr-tools", content: report, display: true }, { triggerTurn: true });
		})
		.then(armWatcher)
		.catch(() => {});
	// NUT-150: what the previous instance of this pane opened is re-adopted the same way — the panes herdr no longer has are dropped (nothing to clean), the rest closable by pane id without force.
	void readoptOpenings(owned, client).catch(() => {});

	pi.registerTool({
		name: "herdr_status",
		label: "Herdr Status",
		description:
			"How things are going in herdr: the workspaces → tabs → panes tree with its agents. " +
			"Per agent: `● name kind pane_id state cwd \"title\"` and its last clean lines (no TUI chrome); panes without an agent as `○`. " +
			"States: idle | working | blocked (waiting for a human's approval/input — never resolves by itself) | done (finished and not yet seen) | unknown; closing = a record herdr_close is removing right now. " +
			"Without scope = everything; with scope (workspace_id / tab_id / pane_id / name) = that branch alone with the agent's detail. " +
			`lines = lines per agent (default ${STATUS_DEFAULT_LINES}, 0 = none). It reads at most ${STATUS_MAX_AGENT_READS} agents per call: use scope if there are more. ` +
			"A working agent is read through its visible screen, marked with '(agent working — visible screen)'. " +
			`machine: the tree of that saved machine, with the same renderer, the same limits and absolute paths. Without machine, the local tree ends with a line \`saved machines: label (target, enabled|disabled)\` (from \`herdr machine list\`, never probing them).`,
		promptSnippet: "see how herdr's agents and panes are going (the whole tree or one branch)",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: StatusParams,
		async execute(_id, params) {
			const remote = params.machine !== undefined ? await machineReadClientFor({ env, machine: params.machine }) : undefined;
			const text = await status(remote?.client ?? client, params, remote ? { home: undefined } : { home, owned: owned.live(), launched: launches.live(), machines: listMachines });
			return {
				content: [{ type: "text", text }],
				details: { scope: params.scope ?? null, lines: params.lines ?? STATUS_DEFAULT_LINES, machine: remote?.machine.label ?? null },
			};
		},
	});

	pi.registerTool({
		name: "herdr_read",
		label: "Herdr Read",
		description:
			"Clean (recent-unwrapped) output of an agent by name, or of a pane by pane_id (w1:p2). " +
			`Returns exactly the last \`lines\` clean lines (default ${READ_DEFAULT_LINES}) — no rules, statusline or TUI spinners. ` +
			"If the target does not exist, the error lists the available agents. " +
			"Outside herdr it fails with `herdr-tools: no herdr (…)`. " +
			"machine: reads the agent or pane of that saved machine, with the same semantics as locally.",
		promptSnippet: "read the clean output of a herdr agent or pane",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: ReadParams,
		async execute(_id, params) {
			const remote = params.machine !== undefined ? await machineReadClientFor({ env, machine: params.machine }) : undefined;
			const text = await readAgentOutput(remote?.client ?? client, params);
			return { content: [{ type: "text", text }], details: { target: params.target, lines: params.lines ?? READ_DEFAULT_LINES, machine: remote?.machine.label ?? null } };
		},
	});

	pi.registerTool({
		name: "herdr_close",
		label: "Herdr Close",
		description:
			"Closes what this session created — agents launched with herdr_agent or herdr_launch (name or pane_id), panes/tabs/workspaces of herdr_open and the own kept panes of herdr_run — by id or label, without more. " +
			"A pane of an opened workspace or a tab this session opened (the one herdr_open left, or one created with herdr_layout split inside) closes alone by its pane_id, without force; the workspace closes whole by its id or label. " +
			"A launch with a branch loses its worktree only if the checkout is clean and the branch is at its base; otherwise it stays open with the reason and the record stays live (… NOT closed — worktree kept: …). A worktree goes only when no other agent lives in its workspace: another agent lives there, whatever its state, and the worktree stays (README: «When the workspace closes»). The launch's own agent moved out of the worktree's workspace (idle or done) closes first — the reply says «pane <id> closed in <workspaceId>» before the worktree line; a working or blocked one refuses the close, nothing closed. " +
			"Anything else (opened by hand, by another pi, another session's launch) only with force:true: without force the reply does NOT close it and tells you what lives there (agents or a shell without an agent). " +
			"A blocked agent can be closed like this. Your own pane is never closed. Idempotent, one line per target (closed / NOT closed with the reason / does not exist with what is available).",
		promptSnippet: "close launched agents, panes or tabs of this session (or alien ones with force)",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		parameters: CloseParams,
		async execute(_id, params) {
			const text = await closeTargets({ client, owned, launches, env, git: { run: gitRunner } }, params);
			return { content: [{ type: "text", text }], details: { targets: params.targets, force: params.force === true } };
		},
	});

	pi.registerTool({
		name: "herdr_open",
		label: "Herdr Open",
		description:
			"Opens an EMPTY workspace, tab or pane (no agent) in herdr without stealing the focus: tab (default; in this session's workspace), pane (split to the right or below this session's pane) or a new workspace. " +
			"`cwd` defaults to your cwd (must exist); `label` defaults to the basename of the cwd. Returns its ids (workspaceId, tabId, paneId): use them with herdr_run({pane}) or herdr_keys. " +
			"What is opened is registered as this session's: close it with herdr_close (without force).",
		promptSnippet: "open an empty tab, pane or workspace in herdr without taking the focus",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: OpenParams,
		async execute(_id, params) {
			const result = await openPanel(client, params, { env, cwd, owned });
			return { content: [{ type: "text", text: result.text }], details: { workspaceId: result.workspaceId, tabId: result.tabId, paneId: result.paneId, topology: result.topology, label: result.label } };
		},
	});

	pi.registerTool({
		name: "herdr_layout",
		label: "Herdr Layout",
		description:
			"Organizes herdr with ONE action per call over the ids as herdr_status prints them (pane w1:p2, tab w1:t2, workspace w1; an agent name where a pane is expected): " +
			"move (to a `tab` as a split — in that form, `targetPane` + `direction` + `ratio` say next to which pane and how —, or to a `newTab` of a `workspace`; both forms at once: error), swap (with the neighbour in `direction`, or with `targetPane`), " +
			"resize (`direction`, `amount`), zoom (`mode` on|off|toggle), split (new pane in the `direction` of `pane`), rename and focus (of a pane, a tab or a workspace). " +
			"One herdr command per action, a one-line reply with the resulting ids (a move between workspaces renumbers the pane: the line says the new and the former one; " +
			"if the move empties a tab, herdr closes it and the line says so). An id of another kind or nonexistent → the server's reason plus the valid ids of the expected kind. " +
			"Never closes, restarts or interrupts anything (to close, herdr_close); the zoom does put the focus on the pane (that is how herdr works). " +
			"A pane of another session — `pane` and `targetPane`, in every action: neither launched nor opened by this one, nor seated in your cwd, nor the launcher of this one — is refused before anything moves: ask its orchestrator to relay (there is no force); a tab or a workspace is never asked. Outside herdr: no herdr.",
		promptSnippet: "move, swap, resize, zoom, split, rename or focus herdr panes, tabs and workspaces",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: LayoutParams,
		async execute(_id, params) {
			const result = await layout(client, params, { env, cwd, owned, launches, ...admissionSources() });
			return { content: [{ type: "text", text: result.text }], details: { action: result.action } };
		},
	});

	pi.registerTool({
		name: "herdr_launch",
		label: "Herdr Launch",
		description:
			"Launches an agent in herdr in ONE call and returns at once: it waits for nothing, closes nothing later (except with `close: true`); the only thing it persists is the launch record, in the launch file. " +
			"Without a task (neither task nor taskRef) the agent starts idle. Default: a tab — in this session's workspace, or in the workspace of the live agent whose linked worktree is the cwd — with label = agent name (a slug of the task; without a task, pi); a new workspace only if you ask for topology workspace (never on a cwd a live workspace already holds: refused, launch a tab there instead); also pane (split to the right of yours). " +
			"Returns its ids (name, paneId, tabId, workspaceId, cwd) and `blocked`: true when herdr refused the task with agent_blocked — nothing was sent and the agent stays, waiting for a human in its pane. If a step fails, what was created is undone and the error names the step and herdr's reason. " +
			"How the child pi starts is controlled with skills, extensions, contextFiles, appendSystemPrompt, tier/model/thinking and tools (with kind ≠ pi they are errors; builtin tiers only), with a `profile` (a role by name: its file under the agent directory fixes thinking, tools, model, skills, extensions and the role's prompt; the explicit lists only narrow it) and with worktree/setupCommand. " +
			MODEL_RULE +
				BUILDER_RECIPE + " — `herdr_launch` is the exception, for a role without a preset: a tab of this session's workspace, and a worktree only when the call says `worktree: true`. " +
			"With worktree: it is created, the setup runs (setupCommand, lockfile or \"none\") BEFORE the start and its cwd is the worktree; the topology is ignored. " +
			"What was launched is registered by this session (in its memory and in ~/.cache/herdr-tools/launches/<your pane>.json: it survives a /reload): herdr_close closes it by name without force and herdr_status marks it (launched by this session). " +
			"With a task, the extension's watcher tells you as soon as it settles (SETTLED <state> <name> <pane> + its last lines), and also with BLOCKED, GONE or TIMEOUT — no need to wait with a job; `timeout` sets a clock, `close` closes on a clean settle.",
		promptSnippet: "launch an agent in herdr without waiting (in a tab of this workspace, without a task if you want)",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: LaunchParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const result = await launch(client, params, { env, cwd, agentDir, selfExtension, launches, promptsDir, git: { run: gitRunner }, modelRegistry: ctx?.modelRegistry ?? inject.modelRegistry });
			armWatcher();
			return { content: [{ type: "text", text: result.text }], details: launchDetails(result) };
		},
	});

	pi.registerTool({
		name: "herdr_agent",
		label: "Herdr Agent",
		description:
			"Launches an agent with a preset (D26) and returns at once, like herdr_launch: `preset` required — master, orchestrator, worker, reviewer or scratch, or one from the user's file ~/.pi/agent/herdr-tools/presets.json (read on every call: no reload; an unknown one is an error with the available ones and nothing is launched). " +
			"Every shipped preset names its role (worker → builder, reviewer → reviewer, orchestrator → orchestrator, master → master, scratch → general): the role's file (`profiles/<role>.md` under the agent directory, read on the call) is the base of the child's flags — thinking, tools, model, skills, extensions and the role's prompt, the role's body — and the preset keeps only the launch shape: worktree, topology, label, timeout and contextFiles; `profile` on the call replaces the preset's role, and `skills` then only narrows the role's. The role file is the one home of the thinking level; a preset's own `model` overrides the role's and its `thinking` may only equal the role's. A preset without a role (the user's own, in ~/.pi/agent/herdr-tools/presets.json) launches as it stands: its extensions and skills (closed lists; absent inherits the whole profile), contextFiles, model/thinking and its prompt. What you pass explicitly (worktree, timeout) wins; `skills` is added to the preset's without a role, and narrows the role's with one. " +
			MODEL_RULE +
			BUILDER_RECIPE + " (the worker preset carries it on). " +
			"Without a task (neither task nor taskRef) the agent starts idle. cwd and name as in herdr_launch; the result is herdr_launch's (ids, blocked, rollback) and what was launched stays in this session's memory and in its launch file (it survives a /reload): herdr_close closes it by name without force.",
		promptSnippet: "launch an agent with a preset (master, orchestrator, worker, reviewer, scratch) without waiting",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: AgentParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const result = await agent(client, params, { env, cwd, agentDir, selfExtension, launches, promptsDir, git: { run: gitRunner }, presetsDir, modelRegistry: ctx?.modelRegistry ?? inject.modelRegistry });
			armWatcher();
			return { content: [{ type: "text", text: result.text }], details: launchDetails(result) };
		},
	});

	pi.registerTool({
		name: "herdr_revive",
		label: "Herdr Revive",
		description:
			"Brings a dead agent back in its checkout, with its session and the watch re-armed (NUT-237): for a builder that stopped mid-work (quota 429, a crash) — its pane still open with no agent in it or pi sitting on the error, or its pane closed while the checkout is on disk (closed by hand, herdr restarted, the record says `gone`). " +
			"The record of `name` is the source — its cwd, workspace, prompt file, argv and session id — never a new worktree, and no pane is closed; three cases on the record's pane: (1) its live agent carrying the name, whatever its status — the text goes to it in place (`new turn in its pane <id>`): idle and done agents are revivable (a new turn in their pane), with `[revived by <you> — your previous run settled; the text below is a new turn in this pane]` in front, no agent.start, no pane.close, the session flag untouched; a working one takes it as steering, a blocked one is refused; (2) the pane without an agent (the shell where the agent died) is where the agent starts; (3) the pane gone means a new pane — the result says which. A start launches a new agent with the SAME name (the dead record is replaced, no `-2`) in a tab of the record's workspace (the launcher's when that one is gone), cwd = the record's, with the dead run's argv — the session flag swapped: `--session <sessionId>` resumes the exact session (never guessed), a fresh `--session-id` when the record has none or `session: false` asks for a clean start; never `--continue`. " +
			"A start submits `text` as its task with one line in front (`[revived by <you> — your previous run stopped; your context is the session's]`), and the watcher follows the record as after herdr_launch: SETTLED <state> <name> <pane> with its last lines, BLOCKED, GONE or TIMEOUT (`timeout` as in herdr_launch, default none — the old clock does not carry over). " +
			"Refused before anything is typed, with nothing launched and nothing closed: a name without a record of this session, a record being closed (herdr_close in course), an agent of that name still blocked (it takes no prompt: herdr_send once it is free, or close it first), a checkout that is gone (the worktree was removed at close — clean and merged: nothing to return to; the error names the branch's merge), an empty `text`, a malformed `timeout`, an agent of another name on the record's pane id (herdr renumbers ids: `pane <id> is <name>'s: not revived`). If the launch fails, the record is given back and the pane stays, so a retry finds it. " +
			"The result is herdr_launch's (ids, blocked) plus `session` (`{kind: resumed|fresh, id, note}`); herdr_status and herdr_read answer on the name as before.",
		promptSnippet: "bring a dead builder back in its worktree, with its session and the watch re-armed",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: ReviveParams,
		async execute(_id, params) {
			const result = await revive(client, params, { env, cwd, agentDir, selfExtension, launches, promptsDir, git: { run: gitRunner } });
			armWatcher();
			return { content: [{ type: "text", text: result.text }], details: { ...launchDetails(result), session: result.session } };
		},
	});

	pi.registerTool({
		name: "herdr_run",
		label: "Herdr Run",
		description:
			"Runs a command in a herdr pane (a given one with `pane`, which must exist and is not closed; or a new one, a split to the right of this session's pane, which closes by itself when done except with `keep:true`). " +
			"Without `waitOutput`: types it with enter and returns at once (fire-and-forget; the own pane stays open, close it with herdr_close). " +
			"With `waitOutput` (exactly one of `match` = substring or `regex`): waits up to `timeoutMs` (default 600000) for one of its output lines to match and returns the line and the last `lines` clean lines (default 40). " +
			"The wait matches against the pane's clean lines (the same cleaning as herdr_read: an anchored regex `^…$` matches what the agent printed); if the pane has an agent and, after working since the command, it is idle|done|blocked with nothing matched, the wait ends there (no match; the agent ended up <state>). " +
			"If the time runs out it is NOT an error: the reply says TIMEOUT, how long it waited and the output until then (the command may still be running); for a longer wait, `monitor` over a launched agent, not a synchronous wait. " +
			"Watch out (verified live): the typed command's line (`❯ echo FIN`) is recent output too — a `match` that appears in the command itself matches at once; use an anchored regex (`^FIN$`) or a text that is not in the command. " +
			"Everything is validated before anything is typed (empty command, match+regex at once, invalid regex, nonexistent pane with the available panes). " +
			"A target of another session — a `pane` neither launched nor opened by this one, nor seated in your cwd, nor the launcher of this one — is refused before anything is typed: ask its orchestrator to relay (there is no force).",
		promptSnippet: "run a command in a herdr pane and (optionally) wait for one of its output lines",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: RunParams,
		async execute(_id, params) {
			const result = await runCommand(client, params, { env, cwd, owned, launches, ...admissionSources() });
			return {
				content: [{ type: "text", text: result.text }],
				details: { paneId: result.paneId, own: result.own, closed: result.closed, timedOut: result.timedOut, settled: result.settled, waitedMs: result.waitedMs, matchedLine: result.matchedLine },
			};
		},
	});

	pi.registerTool({
		name: "herdr_keys",
		label: "Herdr Keys",
		description:
			"Sends key presses to a pane (by pane_id w1:p2) or an agent (by name): `keys` in herdr's syntax — names (enter, esc, up, down, tab, backspace, space, f1…), a character (h, 7, +) or mod+…+base (ctrl+c, shift+tab, alt+x, C-c). " +
			"NO hyphens: `ctrl-c` is not valid, it is `ctrl+c`; home/end/insert/delete/pageup do not exist. For text or commands use herdr_run. " +
			"An invalid key or a nonexistent target is an error with the list of keys or valid panes; your own pane is an error. " +
			"A target of another session — neither launched nor opened by this one, nor seated in your cwd, nor the launcher of this one — is refused before anything is typed: ask its orchestrator to relay (there is no force).",
		promptSnippet: "send keys (enter, esc, ctrl+c, arrows…) to a herdr pane or agent",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: KeysParams,
		async execute(_id, params) {
			const text = await sendKeys(client, params, { env, cwd, ...admissionSources() });
			return { content: [{ type: "text", text }], details: { target: params.target, keys: params.keys } };
		},
	});

	pi.registerTool({
		name: "herdr_send",
		label: "Herdr Send",
		description:
			"Leaves a message to another herdr agent, WITHOUT waiting for an answer: the text is typed into its pane with the frame `[Message from <you> <your pane>]` in front. " +
			"`to` = agent name or pane_id (w1:p2), as herdr_status prints them; if it does not exist, the error lists the agents. " +
			"The receiver's state is verified before typing: idle|done → a new turn; working → steering (it processes it when the tool call in course ends, within that same turn — verified live: it replaces the instruction that turn was still holding). " +
			"blocked or starting → error (D27: no queue — the sender decides whether to retry or tell a human); the error says the receiver's state. " +
			"With a `requestId` (NUT-190) the call is idempotent: a repeated one is answered `duplicate` with the time of the first delivery, nothing typed again; a gone target is `not_found`. " +
			"A target of another session — neither launched nor opened by this one, nor seated in your cwd, nor the launcher of this one — is refused before anything is typed: ask its orchestrator to relay (there is no force). " +
			"It is not RPC: the other one decides what to do with the message.",
		promptSnippet: "leave a message to another herdr agent without waiting for an answer",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: SendParams,
		async execute(_id, params) {
			const result = await send(client, params, { env, cwd, ...admissionSources(), deliveries });
			const delivery = { ...(result.delivery === undefined ? {} : { delivery: result.delivery, deliveredAt: result.deliveredAt }) };
			return { content: [{ type: "text", text: result.text }], details: { to: params.to, target: result.target, paneId: result.paneId, sent: result.sent, ...delivery } };
		},
	});

	pi.registerTool({
		name: "herdr_ask",
		label: "Herdr Ask",
		description:
			"Asks another herdr agent and returns its answer: the question is typed into its pane with the frame `[Question from <you> <your pane> — answer briefly now; your answer is delivered to <you>]` in front. " +
			"`to` = agent name or pane_id (w1:p2), as herdr_status prints them; if it does not exist, the error lists the agents. " +
			"It is NOT RPC: the answer is the other one's last turn, approximated by its last `lines` clean lines after the echo of the question (it may include its reasoning); if the echo does not appear in the read or there is nothing after it, the output says so with ⚠ (it may be the previous turn, or an answer not yet painted). " +
			"Receiver idle|done → prompt with a server-side wait; working → the question enters as steering and is answered at its next settle (verified: it replaces the instruction pending in that turn). " +
			"Outcomes: the answer; `blocked` (it got blocked waiting for a human: its last lines); `timeout` (`timeoutMs` cuts any deadlock: current state and last lines; the question stays in its turn). " +
			"If it is ALREADY blocked → immediate error, no queue. Two questions to the same receiver are both accepted (the second enters as steering behind the first). " +
			"With a `requestId` (NUT-190) the ask is idempotent: a repeated one (a retry after a timeout, a reloaded session) is answered at once, outcome `duplicate`, with the time of the first delivery — nothing typed or waited again; a gone target is `not_found`. " +
			"A target of another session — neither launched nor opened by this one, nor seated in your cwd, nor the launcher of this one — is refused before anything is typed: ask its orchestrator to relay (there is no force).",
		promptSnippet: "ask another herdr agent and get its answer",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: AskParams,
		async execute(_id, params) {
			const result = await ask(client, params, { env, cwd, cacheRoot, ownPanes: owned.live().filter((r) => r.kind === "run").map((r) => r.paneId), deliveries });
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					to: params.to,
					outcome: result.outcome,
					target: result.target,
					paneId: result.paneId,
					state: result.state,
					answer: result.answer,
					...(result.echoFound !== undefined ? { echoFound: result.echoFound } : {}),
					...(result.delivery === undefined ? {} : { delivery: result.delivery, deliveredAt: result.deliveredAt }),
				},
			};
		},
	});
}
