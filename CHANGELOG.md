# Changelog

Read by pi ("Extension Updates" at startup after a package update): one `## [<version>] - <date>` section per release, matched against `version` in `package.json`.

## Unreleased

### Changed

- **Everything on disk is English** ([NUT-185](https://linear.app/issue/NUT-185)): README, docs (`TASK-TEMPLATE.md`, the proposed appends of `migration-agents-md.md`), presets (the five descriptions, the master's and the orchestrator's prompts, the schema's errors and the unknown-preset listing), the mailbox trailer (`[herdr] Orchestrator: …`) and the watcher's notices. The tests that pinned the Spanish text now pin the English, never loosened; the protocol tokens (`SETTLED`, `BLOCKED`, `GONE`, `TIMEOUT`, `CLOSED`) are untouched. The tools' own replies — the results and errors `src/intents` builds, and the descriptions `index.ts` gives them — still answer in Spanish: a later ticket.
- **The `worker` and `reviewer` presets' prompts pair them** ([NUT-187](https://linear.app/issue/NUT-187)): the worker's prompt says when to ask its orchestrator instead of guessing — a decision the brief leaves open, two readings of a criterion, a rule that does not fit the code — and shows the call in codemode (`tools.herdr_ask` to the pane of the `[herdr]` trailer, `tools.herdr_send` to report without waiting); it tells the worker that a reviewer may sit beside it (NUT-178) and introduce itself, and that its findings — `file:line — what — smallest fix` — are work: fixed in the next commit and answered `done: … · not done: …`. The reviewer keeps the two-axis review when it is asked for one, and gains a continuous mode by brief: beside a builder in its cwd it introduces itself at once, watches the builder's HEAD with a monitor and reviews each commit as it lands, and when the orchestrator asks after the builder's settle it reviews the whole diff against the base and answers with a last line `VERDICT: MERGE` or `VERDICT: FIX`. The pairing is a convention between the agents, not a launch parameter; the orchestrator keeps the merge veto; the trailer is unchanged. Both prompts are born in English (NUT-185 translates the master's and the orchestrator's).
- **Every `--append-system-prompt` text goes through a file** ([NUT-187](https://linear.app/issue/NUT-187), the ruling on the above): herdr 0.9.5 refuses a multi-line agent argument in a worktree pane (`agent.start: invalid_agent_argument — agent arguments cannot be encoded safely for the target shell`) — and the worker's prompt is multi-line in a worktree by definition. A text given to `herdr_launch` or carried by a preset is written verbatim to `<cacheRoot>/herdr-tools/prompts/<paneId>.txt` (`XDG_CACHE_HOME`, else `~/.cache`) (the dir is created before anything is; a prompts dir that cannot be created fails the launch with nothing created, a write that fails rolls back as a failed setup) and the child gets the path — pi reads a path as the file's content; one code path, a single-line text takes it too. The file is the record's (`promptFile`, in the launch file) and goes when the record closes, by whichever instance. A path that exists is the user's own file: passed as it came, never written over, never deleted.

## [3.0.0] - 2026-12-28

Consolidates the 2.0.0 draft (never released: the v1 state layer deleted, #65) and v3 (#91–#94: presets by default, the extension's own watcher, no job layer). herdr-tools is stateless tools over herdr plus one in-process watcher: nothing is persisted, nothing is read from a config file, nothing re-arms at `session_start`. The only state is the two in-memory, per-session registries (the panes this session opened, the agents it launched — hints for `herdr_close` / `herdr_status`), empty on every start. Eleven tools: `herdr_status`, `herdr_read`, `herdr_close`, `herdr_open`, `herdr_layout`, `herdr_launch`, `herdr_agent`, `herdr_run`, `herdr_keys`, `herdr_send`, `herdr_ask`.

### Breaking

- **Tools removed**: `herdr_dispatch` and `herdr_unwatch` (#65), `herdr_watch` and `herdr_delegate` (#91, #94). To launch without waiting: `herdr_launch`, or `herdr_agent` by preset — the settle arrives by itself (the watcher); for the answer inside the call: `herdr_ask`. A prompt using an old name gets «unknown tool».
- **No job layer and no dependency on another extension** (#94, D28): nothing here starts a job of any other extension. The settle, `BLOCKED`, `GONE` and `TIMEOUT` of a prompted launch are followed by **the extension's own watcher** (#92): one timer of the pi session, 2 s polls of `agent.get`, delivered as messages that start the launcher's turn (`SETTLED <idle|done> <name> <pane>` with the agent's last lines). Nothing runs before the first prompted launch; an idle launch is never followed.
- **`/herdr` command and the config file removed** (#65): `<agentDir>/extensions-config/herdr-tools.json` is ignored if present and can be deleted; the legacy `pi-dispatch.json` migration is gone with it. The presets are the config: the five shipped (`presets/*.json`) and the user's `~/.pi/agent/herdr-tools/presets.json`, read on every call without a reload (#93).
- **State removed** (#65): the dispatch registry no longer travels in the pi session — `herdr-dispatch` / `dispatch-record` entries are neither written nor read. The extension registers no `session_start` handler: a restart starts with empty hints, an agent launched before is visible in `herdr_status` but no longer «ours» (closing it takes `force`), its settle is no longer told, and nothing is closed at shutdown.
- **`timeout` is a duration** (#92): `"30s"`, `"45m"`, `"2h"`, `"1h30m"` (a bare integer is seconds). It is the clock of a prompted launch: fixed when the record is seeded, it runs through a blocked phase, expires once (`TIMEOUT`, nothing closed) and is disarmed when the agent settles. `keepOpen` is gone: `close` (default `false`) closes what was launched on a clean settle — never on `BLOCKED`, `GONE` or `TIMEOUT`.
- **`interrupt` gone from `herdr_send` / `herdr_ask`** (D27): there is no queue. A message to a `working` receiver is steering (processed when the tool call in course ends, replacing the instruction that turn was still holding); to an `idle|done` receiver, a new turn. A `blocked` receiver, or one still launching, is an error of the call — nothing is typed, nothing is queued; the sender decides whether to retry or to tell a human. Aborting a tool call is a decision for a human at the pane, or `herdr_keys` with `esc` once the receiver is verified `working`. Two questions to the same receiver are both accepted (the second enters as steering behind the first, #63).
- **Worktree launch by default inside a git repo, conservative cleanup at close** (D7, #59, #94): `worktree` (default `true` when `cwd` is inside a repository) gives the agent its own herdr workspace on branch `<name>` at `~/.local/share/herdr/worktrees/<repo>/<name>` (branch = directory = label = agent name; no `hd/` prefix), base `origin/HEAD` else `main`; the dependency install runs in the worktree's pane before the agent starts (detected by lockfile, or `setupCommand`). The agent appears as a workspace nested under the orchestrator's: builders are launched from the main checkout, and a `cwd` that is itself a linked worktree is refused before anything is created (`linked_worktree_source`). At close, the worktree and the branch go **only if** the checkout is clean and the branch is in its base (`herdr worktree remove`, then `git branch -d` — never `-D`); otherwise they stay with the reason and the record stays live. A failed setup undoes everything — `worktree.remove` with `force: true`, then `git branch -d` — and the agent is never started — `worktree: false` for a checkout that must be shared.
- **`herdr_launch` carries the child's pi flags**: `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier` / `model` / `thinking` (the dispatch's params, without a config file behind them). The child starts clean by default — `--no-skills --no-extensions -e <herdr state integration> -e <this extension> --no-context-files`: the task carries the context and the child gets the herdr tools — and the task ends with a trailer naming its orchestrator, so it can `herdr_ask` / `herdr_send` back.

### Added

- **`herdr_agent`**: launch by preset (D26, #93) — `master`, `orchestrator`, `worker`, `reviewer`, `scratch` ship with the extension; an entry of the user's `~/.pi/agent/herdr-tools/presets.json` with a shipped name replaces it whole, a new name joins the list. The argument object is built for a layer (fewer extensions, fewer skills, a short system prompt), so the child's context starts smaller than the orchestrator's; no preset is read-only and none restricts tools. An unknown preset is an error listing what exists — nothing is created.
- **`machine` on `herdr_status` and `herdr_read`** (#58): the tree, an agent or a pane of a saved machine, read through `herdr --machine <label>` with the same renderer and limits and absolute paths; an unreachable machine is its own error, never the local tree in its place.
- **`herdr_launch` / `herdr_agent` validate everything before any effect**, and roll back what they created when the start or the first prompt fails (#69): the error names what became of the workspace, tab or pane.
- **`herdr_close` applies the D7 rule to a worktree launch** (#94) and `herdr_agent` is one of its creators; a close never throws per target and says what lives in what it refused to close.
- **`herdr_close` closes one pane of an opened workspace** ([NUT-150](https://linear.app/issue/NUT-150)): the pane `herdr_open` leaves in a new workspace or tab, and those `herdr_layout split` creates inside it, are recorded with the opening and close alone by pane id, without `force` (refused while an agent lives there); a cross-workspace move updates the record; the openings live in the launch file next to the launches (`openings`) and are re-adopted after a `/reload`, the panes herdr no longer has dropped at load.

### Tooling

- `npm run lint` (#26): ESLint with the single rule `no-extra-semi` as an error — `tsc` accepts `const a = 1;;` and the `};;` typo has already happened twice in this repo. Nothing else is linted on purpose.
- `npm run typecheck:pi` (#43): typechecks `index.ts`, `src/` and `tests/` against the real installed pi (highest release under `~/.pi/agent/install/releases`, or `PI_INSTALL_DIR`) through a temporary tsconfig with `paths` — the step builders used to do by hand.
- `package.json` ships `files` (`index.ts`, `src/`, `presets/`, `docs/TASK-TEMPLATE.md`, README, CHANGELOG, LICENSE): `npm pack` no longer carries `tests/`, `scripts/`, the tooling configs or `docs/migration-agents-md.md` (it has home paths; it stays in the repo) (NUT-55).
- `LICENSE`: MIT, as `package.json` declared (NUT-55).

### Verified

- Against herdr 0.9.5 (socket protocol 22) and pi 1.12.0; 468 tests against a fake herdr on a unix socket; every tool once against the real server on this machine (NUT-55 — the README's «Verified live vs not» says what was not).

## [1.0.0] - 2026-12-26

First usable release of **herdr-tools**: the extension was rewritten from scratch (spec #32, tickets #33–#41) to operate herdr from pi over its unix socket — one tool call per intention. The previous `pi-dispatch` (dispatch-only, herdr CLI driven, with dagr graph and agent board) is replaced; nothing of it is kept besides the task template and the session entries it wrote.

### Tools (11, prefix `herdr_`)

- `herdr_status`: workspaces → tabs → panes tree, every agent with its state and clean last lines; `scope` for one branch (#33).
- `herdr_read`: clean output of any agent or pane, by name or `pane_id`; a working agent is read through its visible screen behind a marker (#33).
- `herdr_dispatch`: launch an agent with a task in one call — tab, pane or workspace; the result arrives as an event, not in the response; auto-close on settle unless `keepOpen` (#34). Pi flags of the child: `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`/`model`/`thinking`, with defaults in `herdr-tools.json` and `/herdr` (#39).
- `herdr_open`, `herdr_run`, `herdr_keys`: empty workspace/tab/pane, a command typed in a pane (optionally waiting for a line of its output), key presses (#37).
- `herdr_close`: close what this session created — dispatches, openings, kept run panes — by name, id or label; anything else needs `force` (#34, #37).
- `herdr_watch` / `herdr_unwatch`: the events of agents this session did not dispatch, nothing ever closed (#35).
- `herdr_send` / `herdr_ask`: messaging between pi agents over herdr itself; messages to a blocked or launching receiver wait in a queue; `interrupt: true` aborts the receiver's tool call in course and, once that abort settles the turn and the receiver is verified `idle|done`, sends it an automatic `enter` so the queued message goes in as a new turn (ruling D-a of #40; trade-off: text a human had typed in that editor goes with the message) (#40).

### Lifecycle

- Push events instead of polling: one `events.subscribe` connection per session, every line a signal to re-read the snapshot; the snapshot is the only authority (#34).
- Dispatch registry persisted in the pi session and reconciled on `session_start`: a resume re-arms what is alive, closes what herdr no longer has, delivers the `settled` that was missed (#36).
- `session_shutdown` closes the live dispatches on `quit`/`new` only; `reload`/`resume`/`fork` leave them for the next start (#36).
- Native herdr worktree for a dispatch (`worktree: true`): its own workspace, branch `hd/<name>`, dependency install detected by lockfile and run before the agent starts, conservative cleanup on settle — removed only when clean and merged (#38).

### Other

- Config `<agentDir>/extensions-config/herdr-tools.json` (param > config > builtin) and the `/herdr` command; the legacy `pi-dispatch.json` is migrated once and renamed `.migrada` (#39).
- One error format (`herdr-tools: …`), herdr's error codes kept literally; outside herdr the tools register and fail with `sin herdr (…)` (#33).
- No runtime dependencies, no herdr CLI, no polling loop for the lifecycle (readiness and the setup wait are bounded probes); git only for the worktree cleanup, without a shell.
- Verified against herdr 0.9.5 (protocol 22) and pi 1.12.0; suite of 483 tests against a fake herdr on a unix socket.

### Migration from pi-dispatch

- Tools: `dispatch` → `herdr_dispatch`, `dispatch_prompt` → `herdr_send`/`herdr_ask`, `dispatch_read` → `herdr_read`, `dispatch_stop` → `herdr_close`, `dispatch_agents` → `herdr_status`, `dispatch_watch`/`dispatch_unwatch` → `herdr_watch`/`herdr_unwatch`. No aliases.
- Command: `/dispatch` → `/herdr`. Config: `pi-dispatch.json` → `herdr-tools.json` (migrated on first use; `backend`, `board` and the dagr flags are gone).
- Gone: `PI_DISPATCH_SCOPE=global` (every agent is readable and watchable now), the dagr graph, the agent board, the `local` backend.
- Sessions written by pi-dispatch resume without losing their dispatches (their entries are read).
