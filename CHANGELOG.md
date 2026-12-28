# Changelog

Read by pi ("Extension Updates" at startup after a package update): one `## [<version>] - <date>` section per release, matched against `version` in `package.json`.

## [2.0.0]

### Breaking — the v1 state layer is deleted (#65, spec #54)

herdr-tools 2.0 is stateless tools over herdr plus the harness's own job notifier: nothing is persisted, nothing is read from a config file, nothing re-arms at `session_start`. The only state is the two in-memory, per-session registries (the panes this session opened, the agents it launched — hints for `herdr_close` / `herdr_status`), empty on every start. Twelve tools remain: `herdr_status`, `herdr_read`, `herdr_close`, `herdr_open`, `herdr_layout`, `herdr_launch`, `herdr_delegate`, `herdr_run`, `herdr_keys`, `herdr_send`, `herdr_ask`, `herdr_watch`.

- **Tools removed**: `herdr_dispatch` and `herdr_unwatch`, with their intents and tests. To launch without waiting: `herdr_launch`; to wait for an agent: `herdr_watch` or `herdr_delegate` — a pi-monitor job, never a subscription of this extension. A prompt using an old name gets «unknown tool».
- **`/herdr` command removed** (the dispatch defaults and their completions).
- **Config file removed**: `<agentDir>/extensions-config/herdr-tools.json` is ignored if present and can be deleted; the one-time migration of `pi-dispatch.json` is gone with it. The three tiers (`frontier` / `standard` / `fast`) are the builtin constants in code — `model` / `thinking` params still win over the tier, field by field.
- **State removed**: the dispatch registry no longer travels in the pi session — `herdr-dispatch` / `herdr-dispatch-close` entries are neither written nor read (old ones, and the legacy `dispatch-record` / `dispatch-close`, stay in the session file, unread). The `herdr-dispatch` notifications with `triggerTurn` are gone with the lifecycle.
- **Re-arm on `session_start` removed**: no registry rebuild, no protocol check, no snapshot/reconcile, no global `events.subscribe` at start — the extension registers no `session_start` / `session_shutdown` handler at all. A restart starts with empty hints: an agent launched before is visible in `herdr_status` but no longer «ours» (closing it takes `force`), and the shutdown no longer closes live dispatches on `quit` / `new` — its notices for dispatches that did not close and for kept worktrees (#52) are gone with it.
- **Event feed removed**: nothing is subscribed or re-armed after a tool call, and `herdr_status` no longer prints `(vigilado)`.

## [Unreleased]

### Tooling

- `npm run lint` (#26): ESLint with the single rule `no-extra-semi` as an error — `tsc` accepts `const a = 1;;` and the `};;` typo has already happened twice in this repo. Nothing else is linted on purpose.
- `npm run typecheck:pi` (#43): typechecks `index.ts`, `src/` and `tests/` against the real installed pi (highest release under `~/.pi/agent/install/releases`, or `PI_INSTALL_DIR`) through a temporary tsconfig with `paths` — the step builders used to do by hand.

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
