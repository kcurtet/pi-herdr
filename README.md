# pi-herdr — `herdr-tools`

A [pi](https://github.com/earendil-works/pi) extension to **operate [herdr](https://github.com/herdrdev/herdr) from an agent**: see how every agent and pane is doing, launch agents with a task in one call, read their output, let two agents talk to each other, close what is done. One tool call per intention, answers already digested for the model.

- **12 tools, one family**: `herdr_status`, `herdr_read`, `herdr_close`, `herdr_open`, `herdr_layout`, `herdr_launch`, `herdr_agent`, `herdr_revive`, `herdr_run`, `herdr_keys`, `herdr_send`, `herdr_ask`.
- **The extension's own watcher**: a launch with a task is followed by one timer of the pi session (2 s polls of `agent get`); each settle arrives as a message that starts the launcher's turn. **No tool starts a job of any other extension** (#94, D28): nothing here needs another package to wait.
- **Launch by preset**: `herdr_agent({ preset: "worker" | "reviewer" | "orchestrator" | "master" | "scratch", task })` builds the argument object for a layer — every shipped preset names its role (`worker` → `builder`, …), so the child gets `--thinking low`, the role's skills and the role's body as its system prompt, and its context starts smaller than the orchestrator's; the user's `~/.pi/agent/herdr-tools/presets.json` adds or replaces presets without a reload.
- **A tab by default**: without a worktree a `herdr_launch` agent opens a tab (NUT-175, D28 of the agent-home log) — **whose** tab is decided by who owns the code (NUT-234): in a **linked worktree** where its builder lives, a tab of **the builder's workspace**; on a main checkout or anywhere else, a tab of **the launcher's workspace**. A workspace of its own only when asked (`topology: "workspace"`), a split only when asked (`topology: "pane"`), and a worktree always keeps herdr's own workspace for it.
- **`timeout` and `close`**: a launch may carry its own clock (`timeout: "2m"` → a `TIMEOUT` message, the tab kept for `herdr_close`) and `close: true` (a clean settle closes what was launched).
- **Native worktree, conservative cleanup**: `worktree` (the `worker` preset's — a raw `herdr_launch` only with `worktree: true`) gives the agent its own herdr workspace, nested under the launcher's, on branch `<name>`; the dependency install runs before the agent starts (detected by lockfile); `herdr_close` removes the worktree and the branch **only if** the checkout is clean and the branch is in its base (D7); a workspace herdr has dropped already is no obstacle: the checkout goes through `git worktree remove <path>` instead (NUT-243). On a repository herdr did not know, `worktree.create` also opens a workspace for the repository itself (label = repo name, one bare pane; its id is read from a snapshot diff around the creation): the rollback and `herdr_close` close it **only if nothing lives in it** — no agent, only bare panes (D2, judged on the snapshot); otherwise it stays and the line says why («workspace <id> (the repo's) kept — <why>»), a failed close is a note, never a failure.
- **Messaging between pi agents**: `herdr_send` (no wait) and `herdr_ask` (waits for the answer). The bus is herdr itself (`agent.prompt`); it is not RPC — see [the honest contract](#messaging-between-agents-the-honest-contract).
- **No runtime dependencies**: the local tree goes over herdr's unix socket; a saved machine's tree goes through `herdr --machine <label>` (the only child process besides git); readiness and the setup wait are bounded probes; types of the protocol are hand-written; git runs from the process (no shell).

Everything a tool returns is text for the model, and the examples below quote it **literally** — the tools answer in English (NUT-188). Everything the extension writes to disk for a reader — this README, the docs, the presets, the CHANGELOG, the mailbox trailer and the watcher's notices — is English too (NUT-185).

## Requirements

| | |
|---|---|
| herdr | 0.9.5, socket protocol **22** (checked on every first call with `ping`; another protocol is `no herdr (protocol Y ≠ 22)`) |
| pi | verified with 1.12.0 (`@earendil-works/pi-coding-agent`) |
| Where it runs | inside a herdr pane: `HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`, `HERDR_WORKSPACE_ID` (every pane inherits them). Outside herdr the tools still register and fail with a clear error — see [Without herdr](#without-herdr). |
| Node / git | git is run by the worktree creation and cleanup only; `herdr --machine` by the reads of a saved machine; no other external command |

## Load it

```bash
pi install git:github.com/kcurtet/pi-herdr   # once (it is a package of ~/.pi/agent/settings.json on this machine)
pi update --extensions                        # reconcile the installed checkout after main moves
pi -e /path/to/checkout/index.ts              # try a branch for one invocation, no settings change
```

The package is `pi-herdr` (`pi.extensions: ["./index.ts"]`). A pi launched by `herdr_launch` / `herdr_agent` gets this extension when its `extensions` says so (`false` injects it, `true` lets pi discover it natively, a list names it; the shipped presets other than `scratch` list it — see [pi flags](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking)), so children can `herdr_ask` their orchestrator.

### Load an agent

A role is loaded with its **preset** — `herdr_agent({ preset, task, cwd })` — and the preset is the rule (D7 of the project's decision log, NUT-179): it decides the profile, the worktree and, when the role needs it, the placement. One row per role:

| role | the call | where it lands |
|---|---|---|
| **builder** — an agent that changes a repository | `herdr_agent({ preset: "worker", task, cwd: <main checkout> })` | a worktree of its own, in a herdr workspace of its own, nested under the launcher's — the preset sets `worktree: true` ([Worktree](#worktree-worktree-true-or-the-worker-preset) is the mechanism) |
| **reviewer** — reads a checkout without changing it | `herdr_agent({ preset: "reviewer", task, cwd: <the builder's checkout> })` | a new tab of **the builder's workspace** when `cwd` is its linked worktree (NUT-234 — the cwd decides, no `topology`); a tab of the launcher's workspace on a main checkout |
| **anyone on an existing worktree** — a reviewer, a scout, a second builder on a shared one | `herdr_launch({ task, cwd: <that worktree> })` | a new tab of **the builder's workspace** (NUT-234: the workspace is decided by who owns the code, the tab by the launcher) |
| **anyone on a main checkout** | `herdr_launch({ task, cwd: <main checkout> })` | a new tab of **the launcher's workspace** — never beside, never a workspace of its own |
| **the exception** — a split, asked by hand | `herdr_launch({ task, topology: "pane" })` | a split of the launcher's own tab, at 0.45 — the only split a launch makes |
| **orchestrator**, **master** | `herdr_agent({ preset: "orchestrator" \| "master", task })` | a workspace of their own, named after the project — no worktree |
| **scratch** | `herdr_agent({ preset: "scratch" })` | a tab of this session's workspace, to talk |

A folder holds one workspace per herdr session (NUT-235): a `topology: "workspace"` — from `herdr_launch`, `herdr_agent` or `herdr_open` — on a `cwd` where a live workspace already sits is refused before anything is created, `workspace for <cwd> already exists: <workspaceId> "<label>" — launch a tab there (no topology) or close it first`; a tab is never refused, nor a worktree (a checkout of its own) or a shared checkout (a tab of the owner's workspace).

A role's own file — `profiles/<role>.md` under the agent directory, the harness's — is applied with `profile: "<role>"` on either tool, and each row's preset already names its role: the role's thinking level, tools, model, skills, extensions and prompt come from that one file, read on the call, and the explicit lists only narrow it ([A role by name](#a-role-by-name-profile)).

`herdr_launch` is the exception — a role **without a preset**, spelled out field by field: a tab — of this session's workspace, or of the builder's when the cwd is its linked worktree (NUT-234) — and a worktree only when the call says `worktree: true`. Never create worktrees by hand (`git worktree add`): with `worktree: true`, a `cwd` that is itself a linked worktree is refused before anything is created (`linked_worktree_source` — herdr does not nest a worktree inside another). The presets are listed under [`herdr_agent`](#herdr_agent-preset-task-taskref-cwd-name-worktree-timeout-skills---launch-by-preset-d26-93).

The builder's launch answers `Launched t12-fix in w9H:p1 (workspace w9H "t12-fix" · tab w9H:t1 · cwd <home>/.local/share/herdr/worktrees/pi-herdr/t12-fix). Setup "npm ci" finished OK before the start. …`: one name for the agent, its workspace, its branch (the `branch` of the result's details) and its directory. `herdr_status` (`lines: 0`) shows the same shape — the launcher in the main checkout, the builder in a workspace of its own, labelled with its name:

```
herdr 0.9.5 · 2 workspaces · 2 panes · 2 agents · focus w5Q:p1

workspace w5Q "pi-herdr" (focused) · 1 tab · 1 pane · working
  tab w5Q:t1 "1" (focused) · 1 pane
    ● w5Q:p1 pi working ~/dev/pi-herdr
workspace w9H "t12-fix" · 1 tab · 1 pane · working
  tab w9H:t1 "1" · 1 pane
    ● t12-fix pi w9H:p1 working ~/.local/share/herdr/worktrees/pi-herdr/t12-fix (launched by this session)
```

In herdr's own tree that workspace hangs under the launcher's — the connection the rule is after; the tree of `herdr_status` lists workspaces flat, so what it proves is the names and the two `cwd`s. A builder launched otherwise shows no such thing: with a `git worktree add` of the orchestrator's own, or with a raw `herdr_launch` (a tab by default, no worktree unless the call says so), herdr created no worktree — a plain launch in its `cwd`, nothing showing it connected and no worktree for `herdr_close` to clean up. The worktree itself — the setup and its lockfile detection, the cleanup at close — is in [Worktree](#worktree-worktree-true-or-the-worker-preset).

## The tools

Every tool returns text meant to be read by the model and fails by **throwing** one `Error` with a single format (spec §10):

```
herdr-tools: <what> — <why>                      our own validation or local failure
herdr-tools: herdr <method>: <code> — <message>  herdr answered an error envelope (code kept literally)
herdr-tools: no herdr (<reason>)                HERDR_ENV absent · HERDR_SOCKET_PATH absent · socket <path> unreachable — <ERRNO> · protocol Y ≠ 22
```

`target` / `to` / `scope` / `targets` take an **agent name** or a **pane_id** (`w1:p2`), exactly as `herdr_status` prints them. An agent without a name is addressed by its pane_id. Nothing is ever decided on an unknown target: the error lists what exists.

| Tool | Intent | Params | Returns | Main errors |
|---|---|---|---|---|
| `herdr_status` | How everything (or one branch) is going — locally or on a saved machine | `scope?`, `lines?` (15), `machine?` | workspaces → tabs → panes tree; per agent `● name kind pane state cwd "title"` + its clean last lines; a last line `saved machines: …` | unknown `scope` or `machine` (lists what exists) |
| `herdr_read` | Clean output of an agent or pane | `target`, `lines?` (200), `source?`, `machine?` | the last `lines` clean lines | unknown target; screen unreadable while working |
| `herdr_launch` | Launch an agent (with an optional task), in one call; its settle arrives as a message | see [`herdr_launch`](#herdr_launch-task-taskref-name-cwd-worktree-setupcommand-topology-kind-timeout-close-label-pi-flags) | `{name, paneId, tabId, workspaceId, cwd, branch?, blocked, note?}`; a rollback on failure | everything is validated before any effect |
| `herdr_agent` | Launch by preset: the argument object built for a layer (worker, reviewer, orchestrator, master, scratch) | `preset`, `task?`, `taskRef?`, `cwd?`, `name?`, `worktree?`, `timeout?`, `skills?`, `profile?` | `herdr_launch`'s | unknown preset (lists what exists); unknown or malformed role |
| `herdr_revive` | Bring a dead agent back in its checkout, with its session and the watch re-armed | `name`, `text`, `timeout?`, `session?` (true) | `herdr_launch`'s + `session` (`resumed` / `fresh`) | no record of `name`; record `closing`; an agent of that name blocked; checkout gone (names the merge); empty `text`; bad `timeout` |
| `herdr_open` | Open an empty workspace / tab / pane | `cwd?`, `label?`, `topology?` (tab), `direction?` (right) | `{workspaceId, tabId, paneId}` | `cwd` that does not exist; unknown topology |
| `herdr_layout` | Organize what exists: move, swap, resize, zoom, split, rename, focus — one action per call | `action`, then `pane?` / `tab?` / `workspace?` / `newTab?` / `targetPane?` / `direction?` / `ratio?` / `amount?` / `mode?` / `label?` / `cwd?` | one line with the ids as they are now | id of the wrong kind (the server's reason + the valid ids); a pane or targetPane of another session — [Who may reach whom](#who-may-reach-whom); never closes anything |
| `herdr_run` | Type a command in a pane, optionally wait for a line | `command`, `pane?`, `cwd?`, `waitOutput?`, `keep?` | the matched line + the last clean lines, or the agent's settle / TIMEOUT (not errors) | `match`+`regex` at once, invalid regex, unknown pane; a `pane` of another session — [Who may reach whom](#who-may-reach-whom) |
| `herdr_keys` | Send key presses to a pane or agent | `target`, `keys: string[]` | `ok` | invalid key (lists the grammar), unknown target; a target of another session — [Who may reach whom](#who-may-reach-whom) |
| `herdr_close` | Close what this session created (anything with `force`) | `targets: string[]`, `force?` | one line per target | never throws per target; own pane is refused |
| `herdr_send` | Leave a message to another agent, no wait | `to`, `text` | `Sent to …`: new turn, or steering when the receiver works | empty `to`/`text`; unknown receiver; receiver `blocked` or still launching (nothing typed); own pane |
| `herdr_ask` | Ask another agent and get its answer | `to`, `text`, `timeoutMs?` (120000), `lines?` (40) | the answer, or `blocked` / `timeout` (not errors) | receiver already blocked |

Read-only tools (`herdr_status`, `herdr_read`) carry `readOnlyHint`; `herdr_close` carries `destructiveHint`. Each result also carries a `details` object with the ids and outcomes (e.g. `herdr_launch` → `{name, paneId, tabId, workspaceId, cwd, branch?, blocked, note?}`; `herdr_ask` → `{to, outcome, target, paneId, state, answer, echoFound?}`) for whoever reads them programmatically.

### `herdr_status({ scope?, lines?, machine? })`

One snapshot read, then one `agent.read` per listed agent (at most 20; beyond that `(+N agents not read: … — use scope)`). Without `scope`:

```
herdr 0.9.5 · 2 workspaces · 4 panes · 3 agents · focus w1:p1

workspace w1 "pi-herdr" (focused) · 1 tab · 2 panes · working
  tab w1:t1 "1" (focused) · 2 panes
    ● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"
      todo listo
      186 passed
    ○ w1:p2 (no agent) ~/dev/pi-herdr
workspace w2 "nyx" · 1 tab · 2 panes · idle
  tab w2:t1 "nyx" · 2 panes
    ● beta pi w2:p1 idle ~/dev/nyx
      listo
    ● w2:p2 claude done ~/dev/nyx
      done
saved machines: panther (panther-wifi, enabled)
```

- States: `idle | working | blocked | done | unknown`. `done` = finished and not yet seen; it is not collapsed into `idle`.
- `lines: 0` = the tree only. A **working** agent is read through its visible screen (herdr refuses its history with `agent_not_idle`), marked `(agent working — visible screen)`.
- `scope` = workspace_id, tab_id, pane_id or agent name: that branch only, with the agent's details (`focused`, `interactive_ready`, `state_change_seq`, `state_labels`, session, terminal title).
- `machine` = a saved machine's label or id (`herdr machine list`; the local tree ends with that line, without probing them): the same renderer, limits and absolute paths, read through `herdr --machine <label>` without touching the local tree. Unknown or disabled → an error with the saved ones; unreachable → an explicit error, never the local tree.
- Marks: `(launched by this session)` for the agents this session launched (`herdr_launch` / `herdr_agent`; `herdr_close` closes them by name without `force`); one whose record is `closing` — `herdr_close` is removing it right now ([NUT-204](https://linear.app/issue/NUT-204)) — is shown in the state `closing` instead of herdr's, its lines read as for any agent; `(opened by this session)` / `(this session's run)` for bare panes `herdr_open` / `herdr_run` created.
- Unknown scope: `herdr-tools: herdr_status scope "x" — does not exist; workspaces: …; tabs: …; agents: …`.

### `herdr_read({ target, lines?, source?, machine? })`

`target` = agent name (`agent.read`) or pane_id (`pane.read`); `source` ∈ `visible | recent | recent_unwrapped | detection` (default `recent_unwrapped` = the agent's history; `visible` = its current screen). `lines` default 200, `0` returns an empty string. Always through `cleanAgentRead`: no box rules, statusline, spinners or padding of pi's TUI; the common indentation is removed (a code block keeps its relative indent). A working agent falls back to the visible screen behind the marker line, like `herdr_status`. An empty read is `(no output captured)`. `machine` reads the agent or pane of that saved machine, with the same semantics.

Unknown target: `herdr-tools: herdr_read target "x" — does not exist; agents: alpha (w1:p1, pi, working), …; panes without an agent: w1:p2`.

### `herdr_launch({ task?, taskRef?, name?, cwd?, worktree?, setupCommand?, topology?, kind?, timeout?, close?, label?, profile?, …pi flags })`

Starts an agent in herdr in one call and returns at once: nothing waits for it here, nothing is written to the session (the session remembers it — in memory and in its launch file, see the watcher below — so `herdr_close` closes it by name without `force`; a worktree launch is closed by the D7 rule — the checkout goes only when it is clean and its branch is in its base, otherwise it stays with the reason and the record stays live, see [`herdr_close`](#herdr_close-targets-string-force)). The task is optional (no task → the agent starts idle, and nothing watches it). Without a worktree: a new tab (**default**, NUT-175) — in **this session's workspace**, or in **the workspace of the live agent whose linked worktree is the cwd** (NUT-234 — the reviewer in its builder's workspace; the result says `(the builder's)` or `(the launcher's)`) — labelled with the agent's name or `label: <text>`; a workspace of its own only when asked (`topology: "workspace"`), or `topology: "pane"` for a split of this session's pane.

**Params.**

| Param | Default | Notes |
|---|---|---|
| `task` / `taskRef` | — | `task` = the task text. `taskRef` = path to a reusable task file (`~/…` expanded; relative to **your** cwd — never the agent's `cwd`; [`docs/TASK-TEMPLATE.md`](docs/TASK-TEMPLATE.md) is the template). The file **is** the task; if both come, `task` is appended as the notes of this run. It must be readable UTF-8 text of at most 64 KiB ([NUT-49](https://linear.app/issue/NUT-49)): a larger file is refused with `herdr_launch taskRef — `<path>` is <n> KiB; the limit is 64 KiB — pass the essentials in task`, a binary or non-UTF-8 one with `… is not UTF-8 text`, and nothing is launched. Neither → the agent starts idle. |
| `name` | slug of the task (`pi` without a task) | `^[a-z][a-z0-9_-]{0,31}$`. An explicit name that collides with a live agent → error suggesting `-2`. |
| `cwd` | your cwd | must exist (herdr would silently fall back to `$HOME`). With `worktree: true` inside a git repo → the worktree path below. Without a worktree and no `topology`, a linked worktree where a live agent works → a tab of that agent's workspace (NUT-234). |
| `worktree` | `false` | **Builders are loaded with the `worker` preset** ([Load an agent](#load-an-agent)), which turns it on: herdr creates the worktree and the agent appears as a workspace nested under the launcher's. A raw launch creates one only when the call says so — `true` outside a repo → validation error, nothing created. See [Worktree](#worktree-worktree-true-or-the-worker-preset). |
| `setupCommand` | `"auto"` with a worktree | see [Setup before the agent](#setup-before-the-agent). |
| `topology` | `tab` | **`tab`** (default — NUT-175, D28 of the agent-home log): a new tab in **this session's workspace**. `workspace`: a new workspace labelled with the agent's name — a workspace of its own only when asked. `pane`: split right of **this session's pane**. Ignored with a worktree (it lives in a workspace of herdr's own, whatever this says). An explicit `topology` always wins. Without one, **whose workspace** the tab opens in follows the cwd (NUT-234: the workspace is decided by who owns the code, the tab by the launcher): a `cwd` that is a **linked worktree** where a live agent works → a new tab of **that agent's workspace** (the builder's), whatever its pane count; a **main checkout** where a live agent works → a tab of **this session's workspace**, said `(the launcher's)`; nobody in the cwd → the default tab. The launcher's own pane is never a match; two agents on one checkout → the first in pane order, the paths compared by their realpath. Git is asked which checkout it is only once a live agent is seen in the cwd. |
| `kind` | `pi` | any herdr agent kind. With `kind ≠ pi` the pi flags are an error as params. |
| `timeout` | — | a duration: `30s`, `45m`, `2h`, `1h30m` (a bare integer is seconds). A clock while the agent works; at the deadline a `TIMEOUT` message, nothing closed. |
| `close` | `false` | `true` = a clean settle closes what was launched (`CLOSED <topology> <id>`); never on BLOCKED, GONE or TIMEOUT. |
| `label` | the agent's name | the label of the workspace (or tab) it creates. Not with a worktree (there the label is the agent's name). |
| `profile` | — | a role by name: its file (`<agentDir>/profiles/<role>.md`) is read on the call and is the **base** of the pi flags — thinking, tools, model, skills, extensions and the role's prompt; the explicit lists only narrow it. See [A role by name](#a-role-by-name-profile). pi only. |
| `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`, `model`, `thinking`, `tools` | see [pi flags](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking) | pi only. With a `profile`, the lists may only narrow the role's. |

A reviewer in its builder's worktree reads `Launched review in wBX:p2 (tab wBX:t2 in workspace wBX (the builder's) · cwd ~/.local/share/herdr/worktrees/pi-herdr/nut-177). …` and its `details` carry `inWorkspaceOf: { name: "nut-177", paneId: "wBX:p1" }`; on a main checkout where another agent works, `(tab wAN:t2 in workspace wAN (the launcher's) · …)` and no `inWorkspaceOf` — the record is a tab's: `herdr_close` closes that tab alone and never the builder's.

**The watcher (#92).** A launch with a task is followed by the extension itself: one 2 s timer asks `agent get` for each live launch of this session and, when the agent settles (`working → idle | done`), a message starts your turn with `SETTLED <idle|done> <name> <pane>` and its last clean lines (≤ 12). The same timer tells `MOVED` (its pane was moved with `herdr_layout` — followed by name, see [Moving a launched agent](#organizing-herdr)), `BLOCKED` (it waits for a human — never resolved from here), `GONE` (closed or vanished) and `TIMEOUT`. v1's anti-blip stays: an idle read right after `working` is read again before it counts. With `close: true` a clean settle closes what was launched — never on BLOCKED, GONE or TIMEOUT, those are yours to close. Nothing runs before the first prompted launch, or before what a `/reload` re-adopts (below) — see [Lifecycle and events](#lifecycle-and-events).

**Surviving a `/reload`.** The records and the timers survive a `/reload` ([NUT-169](https://linear.app/issue/NUT-169)). Every change to the session's live launches is written atomically to `~/.cache/herdr-tools/launches/<your pane>.json` (`$XDG_CACHE_HOME` if set; one file per pane, so two sessions never mix records; nothing without a `HERDR_PANE_ID`), and the instance that loads after a `/reload` — a `/new`, a `/resume` — re-adopts every record: one whose agent herdr still lists by name is `herdr_close`'s without `force` again, `herdr_status` marks it again, and the watcher picks it up on the **remainder** of its clock (the deadline stays `promptedAt + timeout`; already passed → `TIMEOUT` once, at the first poll). One whose agent is gone keeps the in-session GONE shape — status `gone`: never polled again, still closable by name without `force`, so its worktree and workspace go through `herdr_close`. A record found `closing` — a `/reload` mid-close, the step that was out died with the previous instance — is live again and the load names it in its report (`herdr-tools: <name> was being closed when the session reloaded — it is live again; herdr_close <name> finishes it`; one line per record): the load runs no step of that close, `herdr_close <name>` does — a worktree herdr no longer has counts as gone, its branch is deleted and the record ends ([NUT-204](https://linear.app/issue/NUT-204)); its gone-marking is the one above, and it stays closable. An unlocated one — its creation never answered — is kept for `herdr_close`'s label lookup, worktree rule included. Nothing is dropped at load; the file goes when the last record closes.

**Rollback (without a worktree).** When `agent.start` or the initial prompt fails after the workspace / tab / pane was created, the launch closes it and the error names what became of it (`herdr_launch rollback (workspace w3 · pi) — <cause>; workspace w3 · pi closed`); if the close fails too, both failures are named and the record stays live so `herdr_close` can finish the job. A creation herdr ran but answered malformed (no id for what was asked, #69) is the odd case: an id the reply did carry closes it (`… closed`), and without one the record stays live, unlocated and with the error in its note — `herdr_close` then closes the workspace, or the tab of this session's workspace, that carries its label (a label on any other kind authorizes nothing), or says to look it up by hand and close it by id with `force: true` (`… NOT closed: the answer carried no id and it may still be in herdr — it is still this session's; close it with herdr_close`; for a pane, which carries no label, `close it by hand: herdr_status + herdr_close with force:true by its id`). That close by id ends the record with what it closed, and so does `herdr_close` with `force: true` on its name when nothing carries it — the name is free again.

#### Worktree (`worktree: true`, or the `worker` preset)

With `worktree: true` (what the `worker` preset passes; never by default, NUT-179) and `cwd` inside a git repository (detected with `git rev-parse --show-toplevel` only then, before anything is created) the agent works in a worktree of its own, inside a herdr workspace of its own — this is how a builder is launched, from the main checkout ([Load an agent](#load-an-agent)):

| | |
|---|---|
| branch = directory = label = agent name | `<name>` (the task's slug, `pi` without a task, or `name`; no `hd/` prefix). An existing branch **or** directory counts like a live agent: the next free `-2…-99` is taken for all four together. Names are reserved one launch at a time (NUT-181): two worktree launches with one slug in one message take `<slug>` and `<slug>-2`, never the same branch, directory and agent. |
| path | `~/.local/share/herdr/worktrees/<repo>/<name>` — `<repo>` is the **main checkout's** directory name (`git rev-parse --git-common-dir`). A `cwd` that is itself a linked worktree is refused before anything is created (`linked_worktree_source`: herdr does not nest a worktree inside another): launch from the main checkout, or pass `worktree: false` |
| base | the repository's `origin/HEAD` (`git symbolic-ref refs/remotes/origin/HEAD`), else `main` |
| `topology` | does not apply: the worktree's pane lives in its own workspace (the result says so) |
| `--trust-repository` | is always passed, because the repository is your own `cwd` — never as a retry |
| `worktree: false`, or no key | a normal launch in `cwd` with `topology` (default `tab`: the launcher's workspace, or the builder's when `cwd` is its linked worktree — NUT-234) — the default of a raw launch, for a role without a preset or a checkout that must be shared; git is asked only to tell a linked worktree from a main checkout, and only when a live agent works in that `cwd` |
| `worktree: true` outside a repo | validation error, nothing created; without the key → a plain launch, no worktree, no note |

#### Setup before the agent

`setupCommand` is one line typed into the worktree's pane (through the `herdr_run` path: the command's final line decides) **before** `agent.start`. Absent or `"auto"` → detected by the lockfile: `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `bun.lock`/`bun.lockb` → `bun install`, `yarn.lock` → `yarn install --immutable`, `uv.lock` → `uv sync --locked`, `package-lock.json` → `npm ci`; no known lockfile → nothing (the result's `setup` says `none`). `"none"` → nothing. An empty string → a validation error. Not allowed in a literal: `;` (an earlier command could fail and still print OK), a background `&` — one that is not part of `&&`, `>&` or `&>` (the sentinel would print while the job still runs), a leading `#` (a comment: nothing would run), line breaks, a trailing connector, unclosed quotes. Cap: 10 minutes.

A failed setup (FAIL, the 10-min cap, the pane gone) undoes everything — `worktree.remove` **with `force: true`** (the only place the launch forces: the pane may have left half an install behind; a dirty checkout would otherwise answer `dirty_worktree_requires_force`), then `git branch -d <name>` (refused when unmerged → `branch <name> kept: <git's reason>`), the launch record — and **the agent is never started**: `herdr_launch rollback (workspace <id> · <name>) — herdr_launch setup "<cmd>" — <why>; <the END of the pane's output, ≤ 2000 chars>; worktree <name> removed (branch <name> deleted), workspace <id> · <name> closed`. A pane that vanishes while the setup runs is one of these failures: the step fails as `herdr pane.read: pane_not_found — …` (or, before the line is typed, `herdr_run pane "<id>" — does not exist`) and the same undo follows. If the undo itself fails the error ends with the by-hand commands (`herdr worktree remove --force --workspace <id>` … `and git branch -d <name>`) and the record stays, so `herdr_close` still knows the launch and closes it by the D7 rule ([`herdr_close`](#herdr_close-targets-string-force): the checkout only if it is clean and its branch is in its base, otherwise it stays with the reason); a workspace herdr no longer knows (`workspace_not_found` on `worktree.remove`) is removed by its path instead (NUT-244: `git worktree remove <path>`, unforced, as `herdr_close` does): the checkout gone, the branch deleted, the record closed, and the error says `workspace <id> no longer existed and the checkout was removed by its path`; a checkout git refuses to remove (dirty) stays with its branch and the record, and the error names `git worktree remove --force <path> and git branch -d <name>`. A failed `worktree.create` creates nothing — except, on a repository herdr did not know, the workspace it opens for the repository first: that one is closed too when nothing lives in it (D2, judged on the snapshot) and the error becomes `herdr_launch rollback (workspace · <name>) — <herdr's error>; workspace <id> (the repo's) closed`, otherwise herdr's error travels as it came. A creation that ran but answered a shape we cannot parse (#69) is undone by the id the reply carried — the worktree removed without `force`, its branch deleted and the repository's workspace closed too when nothing lives in it — and without any id the record stays unlocated with its branch, closable by name (`herdr_close <name>` finds the worktree's workspace by its label and closes it by the D7 rule). When the agent fails to **start** after a good setup the same undo runs, but without `force`: the agent may already have written to the checkout, and a checkout the setup left dirty is refused — the error carries the by-hand commands.

The result carries `cwd` (the worktree path), `branch`, `setup` and `note`; the agent's `cwd` is the worktree. Environments the setup creates (`.venv/`, `node_modules/`, …) must be in the repo's `.gitignore`: anything untracked makes the checkout **dirty**, and the cleanup keeps the worktree on every close.

```
Launched responde-solo in w3:p1 (tab w3:t1 in workspace w3 · cwd ~/.local/share/herdr/worktrees/pi-herdr/responde-solo · worktree, branch responde-solo). Setup OK (npm ci, 304 ms). Nothing waits here: the watcher tells you as soon as it settles (idle|done) — SETTLED <state> responde-solo w3:p1, with its last lines — and also with BLOCKED, GONE or TIMEOUT. Meanwhile: herdr_status, herdr_read; close it with herdr_close.
```

**Trailer.** A child pi that carries this extension gets the task followed by:

```
---
[herdr] Orchestrator: <your name, or "pane <id>"> — to ask, herdr_ask({ to: "<your name or pane>" }); to report without blocking, herdr_send({ to: "<your name or pane>" }). Answer briefly, only the answer.
```

so it can ask you (a question that needs a decision) or report, without a human relay. Without `HERDR_PANE_ID` there is nobody to answer to and no trailer is added. Every pi child carries the extension when `extensions` is omitted (it is injected) or `true` (the child inherits the installed one); with an **explicit list the list is the whole truth** (NUT-63): nothing of ours is appended behind it — no state integration, no mailbox trailer — unless the list names this very file. A child without the trailer simply has no mailbox: the watcher still tells its settle, and `herdr_close` closes it by name.

#### pi flags of the child: `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`/`model`/`thinking`

The child pi starts **clean** by default: `--no-skills --no-extensions -e <herdr state integration> -e <this extension> --no-context-files` — the task carries the context, and the child gets the herdr tools; each `-e` is injected only when its file exists (when present: `<agentDir>/extensions/herdr-agent-state.ts`, and this extension). Everything is validated and resolved to paths **before** anything is created.

| Param | `false` (default) | `true` | list / value |
|---|---|---|---|
| `skills` | `--no-skills` | pi's native discovery | `--no-skills --skill <path>…`; names resolve like pi does (`<agentDir>/skills`, `~/.agents/skills`), a missing one is an error listing the available |
| `extensions` | `--no-extensions` + the two injections above | pi's native discovery, nothing injected (the installed package comes from the user's settings: the trailer goes all the same) | `--no-extensions -e <path>…`, **nothing injected behind it** (NUT-63: the list is the whole truth — no trailer unless it names this very file; the watcher still tells the settle, `herdr_close` closes by name); names resolve from `<agentDir>/extensions`, installed `owner/repo` packages, `settings.json` `extensions[]`/`packages[]`, `builtin:<name>`, or a path |
| `contextFiles` | `--no-context-files` (no AGENTS.md at all, global or repo) | pi discovers AGENTS.md/CLAUDE.md natively | — |
| `appendSystemPrompt` | absent | — | text or path handed to `--append-system-prompt` (pi reads the file if it exists). A text is always written to `<cacheRoot>/herdr-tools/prompts/<paneId>.txt` (`XDG_CACHE_HOME`, else `~/.cache`) and the child gets the path (NUT-187: herdr 0.9.5 refuses a multi-line argument in a worktree pane); the file goes when the record closes. A path that exists is the user's own file — judged as pi judges it, absolute or existing from the child's cwd: passed as it came, never touched. A file: readable text, at most 64 KiB ([NUT-247](https://linear.app/issue/NUT-247)) — a larger one is refused with `herdr_launch appendSystemPrompt — `<path>` is <n> KiB; the limit is 64 KiB — pass the essentials in the prompt`, a binary or non-UTF-8 one with `… is not UTF-8 text`, nothing launched; with a `profile` the file's text goes after the body |
| `tier` | — | — | `frontier` = `--thinking high`, `standard` = no flags, `fast` = `--thinking low` (builtin only) |
| `model`, `thinking` | — | — | `provider/id` and `off…max`, explicit; they win over the tier field by field |

A `model` — the call's, a role's (`model:` in its file) or a preset's — is resolved through pi's model registry **before anything is created** (NUT-48): an unknown provider, an id its provider does not carry, or a bare id (the form pi finds ambiguous across providers) is refused naming the known models, and nothing is launched — no pane, no worktree, no record (`herdr_launch model — nope/xyz is not known to pi: unknown provider "nope" (known: …) — nothing was launched`; a bare id names who carries it: `herdr_launch model — "two" is not a \`provider/id\` pair — the id "two" is carried by acme, other: write provider/id — nothing was launched`). A role's model names its file (`herdr_launch profile — <agentDir>/profiles/<role>.md — model … is not known to pi …`). Before this, pi exited at start on such a model and the launch answered «launched» over an agent already gone.
| `tools` | — | — | a list of tool names or patterns (`read`, `bash`, `herdr_*`) → `--tools read,bash,herdr_*`, pi's allowlist: the child gets those only (MCP tools stay unless an entry starts with `mcp__`). Absent: untouched, pi's own selection |

Flag order on the child's argv: skills → extensions → context → append → `--model X --thinking Y` → `--tools a,b`.

#### A role by name: `profile`

A role is one file under the agent directory the session runs from — `profiles/<role>.md` (pi's own agent directory, the one the skills and extensions of a list resolve from; the files are the harness's, [agent-home](https://github.com/kcurtet/agent-home)): YAML front matter and a Markdown body. `herdr_launch` and `herdr_agent` take `profile: "<role>"`; the file is **read on every call** (an edit between two calls is seen by the second) and composes what the role declares:

| key | what the child gets |
|---|---|
| `thinking` (required) | `--thinking <level>` — one of pi's levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); fixed at launch — in session only a human `/thinking` changes it |
| `tools` | `--tools read,bash,herdr_*` — an allowlist of names or patterns; absent = every tool |
| `model` | `--model provider/id`; absent = the session's default model. Resolved through pi's registry before anything is created — an unknown one is refused naming this file ([above](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking)) |
| `skills`, `extensions` | lists — `--skill <path>` / `-e <path>` each, resolved as the flags above resolve them; absent = none; `all` = inherit the user's profile (no `--no-skills` / `--no-extensions` at all) |
| `name`, `description` | the role's name (its file's) and what it is for — what the refusal of an unknown role lists |
| the body | the role's prompt, as `--append-system-prompt` (through the prompt file, as above); an explicit `appendSystemPrompt` goes after it — a path that exists as its file's content, read on the call |

Lists are YAML sequences (`[a, b]`, or `- a` lines under the key) or comma strings (`a, b`). **The profile is the base; explicit lists only narrow it**: an explicit `skills` / `extensions` / `tools` list keeps the role's entries and may only drop from it — a name the role does not carry is refused naming the role's (`herdr_launch skills — "zzz" is not in the builder profile's skills (test-driven-development, …): a list may only narrow the profile's`); `thinking` must equal the role's (a different one is refused naming it; the same one is a no-op); an explicit `model` overrides; `tier` does not apply with a profile. A role file is never bypassed: an unknown role is refused listing the known ones with their descriptions (`herdr_launch profile "worker" — unknown; available:` then one `role — description` line per role), a missing `profiles/` directory names the path and the way to the files — the harness's update first, its install for a machine without it (`… /profiles does not exist — the role files are the harness's, one per role under the agent directory (<role>.md, YAML front matter + the role's prompt); update the harness: git -C <agentDir> pull (a machine without it: git clone git@github.com/kcurtet/agent-home.git <agentDir>, into an empty directory)`), and a malformed file — no front matter, an unknown key, a missing `thinking`, a key given twice, a `name` that is not the file's, an empty body — is an error naming the file and the line (`herdr_launch profile — <agentDir>/profiles/builder.md:5 — unknown key "tier" (valid: name, description, thinking, skills, extensions, tools, model)`); nothing is launched in any of these cases. The result says what was applied — `Launched b in w1:p2 (…). Profile builder applied (thinking low; skills test-driven-development, verification-before-completion, systematic-debugging; extensions pi-herdr). …` — and its `details` carry `profile`.

With `herdr_agent`, `profile` sits beside the still-required `preset`: **the preset keeps the launch shape** — `worktree`, `topology`, `label`, `timeout`, `contextFiles` — **and yields to the role** what the role declares (skills, extensions, thinking, model and prompt: the role's body is the prompt, the preset's does not travel); the call's `skills` then narrows the role's instead of being added to the preset's. `herdr_agent({ preset: "worker", profile: "builder", task })` launches the builder — the `worker` preset's worktree and workspace, the `builder` role's level, skills, extensions and prompt. **A preset's role is the default**: every shipped preset names one (`profile` in `presets/<name>.json`, [launch by preset](#herdr_agent-preset-task-taskref-cwd-name-worktree-timeout-skills---launch-by-preset-d26-93)), so `herdr_agent({ preset: "worker", task })` is the same launch — the call's `profile` wins over the preset's, and one equal to it is a no-op. The role file is the one home of the thinking level: with a role, a preset's `model` overrides the role's and its `thinking` may only equal the role's (a different one is refused, as a call's is). A preset without a role — the user's own — launches as it stands; on `herdr_launch` nothing changes.

### `herdr_revive({ name, text, timeout?, session? })` — bring a dead builder back ([NUT-237](https://linear.app/issue/NUT-237))

A builder that stopped mid-work (a quota 429, a crash) comes back in its checkout, with its session and the watch re-armed — **three cases on the record's pane, one record**: (1) its live agent carrying the name, whatever its status — **the text goes to it in place** (`new turn in its pane <id>`): idle and done agents are revivable (a new turn in their pane), with `[revived by <launcher> — your previous run settled; the text below is a new turn in this pane]` in front; no `agent.start`, no new pane, nothing closed (a start needs a pane at its shell prompt), the session flag is never touched and the same record is followed again; a working one takes the text as steering, a blocked one is refused; (2) the pane without an agent (the shell where the agent died) — the agent starts there; (3) the pane gone (closed by hand, herdr restarted, the record says `gone`) — a new pane. In all, the record of `name` is the source — its `cwd`, workspace, prompt file, argv and `sessionId` — never a new worktree: no pane is closed, and in cases (2) and (3) a new agent is launched under the **same name** (the dead record is replaced, no `-2`) in a tab of the record's workspace (the launcher's when that one is gone), the record's pane in case (2), cwd = the record's, started with the dead run's argv and its session flag swapped: `--session <sessionId>` **resumes the exact session — never guessed, never `--continue`** (two sessions can share a worktree: builder and reviewer), and the agent comes back with its context. A record without `sessionId` (launched before this) is revived with a fresh `--session-id` and the answer says so; `session: false` asks for a fresh session in the same checkout. Since NUT-237 every launch (a reviewer in the same worktree too) passes pi `--session-id <uuid v4>` and keeps it on its record as `sessionId`; a launch with `--no-session` is unaffected (nothing is resumed). `text` is the orchestrator's — what happened and where to continue («a 429 cut you at …; continue NUT-215 from `git status --short` and `git log main..HEAD`; the brief at …») — and one line goes in front, as `herdr_send`'s frame does: `[revived by <launcher> — your previous run stopped; your context is the session's]` when a session resumes, or `[revived by <launcher> — your previous run stopped; you start without your previous context]` when none does (a record without `sessionId`, or `session: false` — then the text must say what the agent has to know). The watcher follows the record as after `herdr_launch` (SETTLED / BLOCKED / GONE / TIMEOUT); `timeout` is the new run's clock, as in `herdr_launch` (a duration string; bare numbers rejected), default none — the old record's does not carry over. Refused before anything is typed, nothing launched, nothing closed: a name without a record of this session, a record `closing` (herdr_close in course), an agent of that name still blocked (it takes no prompt: `herdr_send` once it is free, or close it first), a checkout that is gone (the worktree was removed at close — clean and merged: nothing to return to; the error names the branch's merge), an empty `text`, a malformed `timeout`, an agent of another name on the record's pane id (herdr renumbers ids: `pane <id> is <name>'s: not revived`). If the launch fails, the record is given back and the pane stays, so a retry finds it. `herdr_status` and `herdr_read` answer on the name as before.

### `herdr_agent({ preset, task?, taskRef?, cwd?, name?, worktree?, timeout?, skills?, profile? })` — launch by preset (D26, #93)

The same launch as `herdr_launch`, with the argument object built from a **preset** instead of spelled out field by field. A preset exists to cut context, not to restrict (D26b): no preset is read-only and none restricts tools — each names its role and keeps only the launch shape, so the child's context starts smaller than the orchestrator's (a preset without a role carries its own lists and prompt). `preset` is the only required field; what the call passes on top (`worktree`, `timeout`) wins over the preset's default, and `task` / `taskRef` / `cwd` / `name` mean what they mean in `herdr_launch`. `skills` is the exception: a list of names or paths is **added** to a preset without a role (the preset's first, then the call's, none twice; a preset that inherits, `true`, keeps inheriting) and the launch resolves it as `herdr_launch` does; with a role it only narrows the role's. Without a task the agent starts idle.

Five ship with the extension (`presets/*.json`; the defaults the ruling of #93 fixed):

Every shipped preset names its role: the role's file (`profiles/<role>.md`, [A role by name](#a-role-by-name-profile)) is the base of the child's flags — the thinking level, the tools, the model, the skills, the extensions and the prompt (the role's body) — and the preset keeps only the launch shape:

| preset | role | worktree | topology · label | what it is for |
|---|---|---|---|---|
| `master` | `master` | false | workspace · `$project` | the user's pi: talks to the user, turns requests into specs and tickets, delegates the rest |
| `orchestrator` | `orchestrator` | false | workspace · `$project` | investigates, writes the errands, delegates, reviews, merges — the workers write the code |
| `worker` | `builder` | **true** | workspace · — | builds the brief in its worktree, at `--thinking low` (NUT-196, NUT-205) |
| `reviewer` | `reviewer` | false | tab (the builder's workspace when the cwd is its linked worktree, NUT-234) · — | bugs and risks as `file:line — what — why — smallest fix` |
| `scratch` | `general` | false | tab (this session's workspace) · — | the user's whole profile inherited: «open a pi here to talk» |

A shipped preset carries no `skills`, `extensions` or prompt of its own: with a role those never reach the child (the launch drops a preset's), so the role file is their one home. The role's body (and a preset's `appendSystemPrompt`, when it has one and no role) reaches the child as a file under `<cacheRoot>/herdr-tools/prompts/` (the `appendSystemPrompt` row of [`herdr_launch`](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking) says how — NUT-187). The `master` and `orchestrator` roles load `pi-monitor`: without it installed the launch is an error listing what is available — nothing is created. Replace the preset in `~/.pi/agent/herdr-tools/presets.json` or launch the same agent with `herdr_launch`.

- **The user's file, read on every call** (no reload): `~/.pi/agent/herdr-tools/presets.json`, an object of presets by name. An entry with a shipped name replaces it whole; a new name joins the list. The same schema as the shipped files: `description`, `extensions` (`true` = inherit everything, a list = only those, `[]` = none; omitted = the launch's default, the herdr integrations injected), `skills` (likewise), `contextFiles`, `model?`, `thinking?`, `appendSystemPrompt?`, `worktree`, `topology`, `label?` (`"$project"` = the basename of the agent's `cwd`), `timeout?` (`30s`, `45m`, `2h`), `profile?` (NUT-205: the role the preset launches with — the shipped ones name one; a user preset may go without and launch as it stands; an unknown role is refused listing the known ones, nothing is launched). An explicit `extensions` list owns the list — nothing is injected behind it (NUT-63) — so name `pi-herdr` in it if the role uses the herdr tools, as the shipped presets do. A malformed file is an error naming the file and the path inside (`…/presets.json: reviewer.skills — must be true (inherit) or a list of names (received "code-review")`), never a fallback to the shipped value.
- **Unknown preset**: `herdr_agent preset "boss" — unknown; available:` followed by one line per preset, `name — description` (the shipped ones first, then the user's) — nothing created, nothing asked of herdr. A user preset that omits `topology` gets no placement of its own — the launch decides: a tab of the launcher's workspace, or of the builder's when the cwd is its linked worktree (NUT-234).
- **A role by name** (`profile`, [A role by name](#a-role-by-name-profile)): the preset keeps the launch shape — `worktree`, `topology`, `label`, `timeout`, `contextFiles` — and yields to the role's file what the role declares (skills, extensions, thinking, model and prompt); the call's `skills` then narrows the role's. Which role applies — the preset's, or the call's — is said once in [A role by name](#a-role-by-name-profile).
- **The result is `herdr_launch`'s**: the ids, `blocked`, `note`, `profile`, the rollback on failure, and the launch record this session keeps, so `herdr_close` closes it by name without `force`.

### `herdr_open({ cwd?, label?, topology?, direction? })`

Opens an **empty** workspace, tab or pane without stealing the focus. `tab` (default) in this session's workspace; `pane` = split of this session's pane, `direction` `right` (default) or `down`; `workspace` = new — refused when a live workspace already sits in `cwd` (a folder holds one workspace, NUT-235). `cwd` defaults to your cwd and must exist; `label` defaults to the basename of `cwd` (panes carry no label).

```
Opened tab w1:t2 "nyx" (pane w1:p3, workspace w1), without focus, cwd /tmp/nyx. It is empty (no agent): run in it with herdr_run({pane:"w1:p3"}) or send keys with herdr_keys. Close it with herdr_close.
```

What it opens is registered as **this session's**: `herdr_close` closes it without `force`.

A creation herdr ran but answered in a shape the client cannot read ([NUT-182](https://linear.app/issue/NUT-182)) is undone or named, never left behind: with the tab's / pane's / workspace's id in the reply it is closed at once and the error says so (`herdr-tools: herdr_open (tab w1:t2 "nyx", workspace w1) — herdr tab.create — malformed reply (…): …; tab w1:t2 "nyx" closed`); when that close fails too, the opening stays this session's (`… ALSO failed to close: … — it is still this session's; close it with herdr_close`); without the id nothing is closed by a guess (`… can't close it: the answer carried no tab_id, so it may still be in herdr — close it by hand: herdr_status + herdr_close with force:true`).
### `herdr_run({ command, pane?, cwd?, waitOutput?, keep? })`

Types `command` + `enter` in a pane. Without `pane` it opens its own pane (split right of this session's pane, `cwd` defaults to yours) and closes it when the call is over, unless `keep: true` — nothing is asked for it; a given `pane` must exist and is never closed. Your own pane is refused (it is a pi: the command would be a prompt to yourself). Since [NUT-193](https://linear.app/issue/NUT-193) a given pane — an agent's or a bare one — is asked the admission question of [Who may reach whom](#who-may-reach-whom) first: one this session launched or opened, or seated in this session's cwd, runs as before; another session's is refused with `herdr-tools: herdr_run pane "w1:p3" — NOT admitted — w1:p3 was launched by w5Q:p1; ask it to relay, or its orchestrator` (a bare pane is named by its id alone) and nothing is typed; there is no `force`.

- Without `waitOutput`: fire-and-forget — `Ran in w1:p3: npm test (fire-and-forget; use waitOutput if you need its output).` (an own pane stays open: close it with `herdr_close`).
- With `waitOutput` — exactly one of `match` (substring) or `regex` (Rust regex, anywhere-match on a line); `timeoutMs` default 600000 = 10 min, also the max; `lines` default 40, min 1:

```
Ran in w1:p3: npm test
Matched in 7 ms (substring "3 passed"): 3 passed

$ npm test
RUN v3.0
✓ tests/a.test.ts
3 passed

(own pane w1:p3 closed)
```

The wait matches the last `lines` **clean** lines of the pane (the cleaning of `herdr_read`, `recent_unwrapped`; edge whitespace ignored), so an anchored `^…$` matches what the agent printed; while the pane has an agent its state is polled too, and once it has worked since the command was typed and is `idle`/`done`/`blocked` with nothing matched the wait ends there — `… After 500 ms waiting for regex "^RESULT \S+": no match; the agent ended up idle — output until then:` (a pane without agent waits to the deadline). When nothing matches before `timeoutMs` the tool answers a result, not a throw: `… TIMEOUT after 1500 ms waiting for substring "never appears" — output until then (the command may still be running; for a longer wait: `monitor` over an agent launched with herdr_launch, not a synchronous wait):` followed by the pane's output. A given pane that no longer exists because its agent — launched by this session — was moved is answered `MOVED <old pane> <new pane>` with where the agent is, before anything is typed or as soon as the wait finds the pane gone, never a wait to the timeout ([Moving a launched agent](#organizing-herdr)).

In a pane that has just opened, the shell's own greeting (a banner, the last login line…) is part of the recent output the `lines` come from: raise `lines`, or anchor what you wait for.

A failed send (the command, or its `enter`) gets the own pane the same cleanup as a failed wait ([NUT-182](https://linear.app/issue/NUT-182)): the pane is closed and the error ends `; own pane w1:p3 closed`; with `keep: true` it stays open and the error names it (`; own pane w1:p3 is still open (keep) — the command was not submitted in it; close it with herdr_close`); a given pane is never closed and the error travels as it came.
**Gotcha (verified live):** the typed command line (`❯ echo FIN`) is part of the pane's recent output — a `match` that appears in the command itself matches at once. Use an anchored regex (`^FIN$`) or a text that is not in the command.

### `herdr_keys({ target, keys: string[] })`

Key presses to a pane (by pane_id: `pane.send_keys`) or to an agent (by name: `agent.send_keys`). `keys` is an array; the grammar is herdr's, validated here first:

- names: `enter`, `return`, `esc`, `escape`, `tab`, `backspace`, `bs`, `space`, `up`, `down`, `left`, `right`, `minus`, `plus`, `comma`, `period`, `semicolon`, `slash`, `backslash`, `quote`, `f1`…`f99`;
- one character: `h`, `7`, `+`, `ñ`;
- `mod+…+base` with `ctrl|control|shift|alt|super|meta|cmd`: `ctrl+c`, `shift+tab`, `alt+x`; `C-c` = `ctrl+c`;
- **no hyphens**: `ctrl-c` is invalid, it is `ctrl+c`; `home`, `end`, `insert`, `delete`, `pageup` do not exist; raw text is not a key (use `herdr_run`).

`Keys sent to w2:p1: ctrl+c, up, enter`. Your own pane is refused; an unknown target lists what exists. Since [NUT-193](https://linear.app/issue/NUT-193) the target — an agent or a bare pane — is asked the admission question of [Who may reach whom](#who-may-reach-whom) first: one this session launched or opened, or seated in this session's cwd, is reached as before; another session's is refused with `herdr-tools: herdr_keys target "beta" — NOT admitted — beta (w2:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator` and nothing is typed; there is no `force`.

### `herdr_close({ targets: string[], force? })`

A **worktree launch** (one with a `branch`) is closed by the D7 rule, here and from the watcher's `close: true`: the checkout goes only when it is clean and its branch is in its base; otherwise the worktree stays with the reason (`branch … has commits unmerged into …` / `the checkout has uncommitted changes (N entries in …)`), its workspace stays open and the record stays live for a later `herdr_close`. Removal is `herdr worktree remove` (it closes the worktree's workspace), then `git branch -d` from the main checkout — never `-D`.

**When the workspace closes** ([NUT-212](https://linear.app/issue/NUT-212), [NUT-238](https://linear.app/issue/NUT-238)). `herdr worktree remove` takes the whole workspace with it, unforced, whatever lives in there — herdr does not protect the other agents (probe 4 of `docs/probe-149.md`), so the close reads the snapshot first. The worktree goes **only when no other agent lives in its workspace**: the removal closes the workspace with the checkout, as above. **Another agent lives there** — one that joined the worktree through a launch ([NUT-149](https://linear.app/issue/NUT-149)) or one **moved there by hand** with `herdr_layout`, whatever its state (`working`, `idle`, `done`, `blocked`): the worktree is kept, for the checkout is its cwd and a settled agent can be steered on its next turn (`worktree kept: review-209 (wBB:p2, pi, done) lives there — the checkout is its cwd; its workspace stays open (wBB · nut-209) and is still this session's; close review-209 first, then nut-209 again`). Two refusals, both leaving the record live for a later `herdr_close`: that one, and a refused snapshot refuses the close (`NOT closed — <herdr's reason>; it is still this session's: retry`) rather than remove blind. The same from the watcher's `close: true`. A bare pane beside the launch (a shell) is not an agent: it is not seen as a neighbour, and goes with the workspace — close what you open there first. **The launch's own agent moved out** ([NUT-241](https://linear.app/issue/NUT-241)): a pane the record's agent occupies outside the worktree's workspace (`herdr_layout move`, by hand or through this session) would survive the removal on a deleted cwd, so it closes **first** — `pane w5Q:p2 closed in w5Q; worktree nut-241 removed (branch nut-241 deleted); nut-241 closed (…)` — then the workspace, then the checkout, D7 unchanged. Only an `idle` or `done` agent goes that way: a `working` or `blocked` one refuses the whole close (`NOT closed — nut-241 is working in w5Q:p2 (workspace w5Q), outside the worktree's workspace, and only an idle or done agent's pane closes there; nothing was closed: …; when it settles (idle or done), herdr_close nut-241 again`), nothing closed, nothing removed. A pane gone already (closed by hand, or the record `gone`) is no error: the workspace and the checkout go on as today.

Closes, by name, id or label, **what this session created**: launched agents (`herdr_launch` / `herdr_agent`; a worktree launch is judged by the D7 rule first — the line carries its notes), `herdr_open`'s panes/tabs/workspaces, the kept panes of `herdr_run`. One line per target, idempotent, never throws for one target:

```
keep-test closed (tab w1:t2)
keep-test was already closed
w1:p3 closed (pane w1:p3)
w1:p1 NOT closed — this session did not create it (pane w1:p1) and something lives in there: alpha (w1:p1, pi, working); use force:true to close it anyway
nyx NOT closed — this session did not create it (workspace w2 "nyx") and something lives in there: beta (w2:p1, pi, idle), w2:p2 (claude, done, unnamed); use force:true to close it anyway
w1:p2 NOT closed — it is your own pane: do not close yourself
w1:t1 NOT closed — it holds your own pane (w1:p2): close the other pane_ids one by one
nobody does not exist — workspaces: w1 "pi-herdr"…; tabs: …; panes without an agent: …; agents: …
```

Anything this session did **not** create (opened by hand, by another pi, another session's launch) needs `force: true`; without it nothing of theirs is closed and the response says what lives there. A blocked launched agent can be closed this way. A launched agent moved with `herdr_layout` is still closable by name ([NUT-214](https://linear.app/issue/NUT-214)): the move's reply corrects its record at once, and when the record's pane is gone — an idle agent has no watcher to tell `MOVED` — the close looks the agent up by name in the tree and closes the pane it is in now; for a worktree launch that pane, when it was moved out of the worktree's workspace, closes first and then the worktree's workspace and checkout close (NUT-241) — never «closed by hand?» for an agent the tree still shows. Your own pane is never closed, not even with `force`. After a restart, the run panes opened before it are no longer "ours": closing them takes `force` — the `herdr_open` openings are re-adopted ([NUT-150](https://linear.app/issue/NUT-150)), their panes included.

### `herdr_layout({ action, pane?, tab?, workspace?, newTab?, targetPane?, direction?, ratio?, amount?, mode?, label?, cwd? })`

One **action** per call over the ids exactly as `herdr_status` prints them — pane (`w6V:p2`), tab (`w6V:t2`), workspace (`w6V`) — or an **agent name wherever a pane is expected**. One herdr command per action; the answer is one line with the ids **as they are now** (a move between workspaces renumbers the pane: the line says the new id and `before` the old one). Nothing here closes, restarts or interrupts a process — to close, `herdr_close`; the only exception is what herdr does by itself when a move empties a tab, and the line reports it (`tab w5Q:t3V closed (it was left empty)`). The zoom focuses its pane: that is how herdr works, nothing else takes the focus.

| `action` | Takes | Answer (verbatim) |
|---|---|---|
| `move` | `pane` + `tab` — it enters that tab as a split: `direction` `right` (default) / `down`, `targetPane` to anchor it beside one pane of that tab, `ratio` 0..1; **or** `pane` + `newTab: true` (+ `workspace`, `label`) | `pane w6V:p3 moved to tab w6V:t1 below w6V:p1 (0.3)` · `pane w6V:p2 moved to new tab w6V:t2 "2" (workspace w6V)` |
| `swap` | `pane` + `direction` (the neighbour that way: `left\|right\|up\|down`), **or** `pane` + `targetPane` (the explicit pair) | `pane w6V:p1 swapped with w6V:p3` |
| `resize` | `pane` + `direction` (any), `amount?` | `pane w6V:p1 resized up (0.1)` |
| `zoom` | `pane`, `mode?` `toggle` (default) / `on` / `off` | `pane w6V:p1 zoom on` · `pane w6V:p1 zoom off` |
| `split` | `pane`, `direction?` (right), `ratio?`, `cwd?` (the split pane's) | `pane w6V:p2 created to the right of w6V:p1 (0.4) in tab w6V:t1, without focus` |
| `rename` | exactly one of `pane`, `tab`, `workspace`, + `label` | `tab w6V:t2 renamed "second"` |
| `focus` | exactly one of `pane`, `tab`, `workspace` | `focus on workspace w6V` |

A `pane` or `targetPane` of another session — neither launched nor opened by this one, nor seated in your cwd — is refused before anything moves, in every action, `split` included: `herdr-tools: herdr_layout split pane "beta" — NOT admitted — beta (w2:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator` ([NUT-194](https://linear.app/issue/NUT-194), [Who may reach whom](#who-may-reach-whom)). A destination `tab` or `workspace` is never asked: nobody owns a tab or a workspace, so your own pane moves into another workspace's tab as today. There is no `force`.

What herdr refuses **without** an error is a result, not a throw: `pane w6V:p3 not moved (same_tab)`, `pane w6V:p1 no change (unchanged)`. An id of the wrong kind, or one that does not exist, is the server's reason, the id that was sent, plus the valid ids of the kind that was expected — nothing is decided locally (lists reduced here):

```
herdr-tools: herdr_layout — pane.move: pane_not_found — pane w6V:t1: source pane not found; valid panes: w6V:p1, w6V:p2, w6V:p3; agents: t57-probe (w6V:p2), …
herdr-tools: herdr_layout — pane.move: workspace_not_found — workspace w9Z: workspace w9Z not found; valid workspaces: w5Q "pi-herdr", w6V "t57-scratch"
```

Verified live on herdr 0.9.5: a move to a tab always splits inside it (right unless told otherwise, beside `targetPane` when given); a cross-workspace move renumbers the pane; a tab left empty by a move is closed by herdr and the line says so; a zoom `toggle` on a tab with a single pane is **not** an error — herdr answers `changed: true` with the pane simply focused and unzoomed, and the line reads `pane w6V:p1 zoom off · focus on the pane`. The behaviour on a **blocked** agent (every action works on its pane, nothing closes, stops or interrupts) is proven by the fake-server tests only: pi never reports `blocked`, so it was not verified live. See [Organizing herdr](#organizing-herdr).

## Lifecycle and events

There is no subscription and no event feed, and nothing is written to the session: a launch is watched by **the extension's own watcher** (#92, spec D25), one in-process timer of the pi session, and every notice is a message that starts the launcher's turn.

**What is watched.** Only what this session **prompted**: a `herdr_launch` / `herdr_agent` with a task. An agent launched idle is the user's, never told. The timer starts with the first prompted launch, or with what a `/reload` re-adopts (above) — never at `session_start` for its own sake —, polls every 2 s (`agent get`, by name — a moved agent is still found), one question at a time, and runs only while there is something to watch. A failed question decides nothing.

**What a reading means** (v1's rules, `src/watcher/transitions.ts`):

| Transition | Notice |
|---|---|
| first poll of a prompted launch | already `working`: the clock runs from the prompt, so a turn shorter than the poll is still seen as a settle |
| `working → idle\|done` = **settle** | confirmed by a second read when the first idle read follows `working` at once (anti-blip); then `SETTLED <idle\|done> <name> <pane>` + the agent's last clean lines (≤ 12); with `close: true` the close through `herdr_close`'s own path (D7 included) and `CLOSED <topology> <id>` in the notice — a failed or refused close keeps the record live for `herdr_close` |
| `working → blocked` | `BLOCKED <name> <pane>` + its last lines: it waits for a human, never resolved from here, never closed |
| the agent answers at another pane or tab (moved with [`herdr_layout`](#organizing-herdr), across workspaces or tabs) | `MOVED <name> <old pane> <new pane>` without lines, told once — the pane twice when only the tab changed; the record follows, a move is never `GONE`, and the notice does not consume the settle: [Moving a launched agent](#organizing-herdr) ([NUT-64](https://linear.app/issue/NUT-64)) |
| the record is `closing` — `herdr_close` began removing it ([NUT-204](https://linear.app/issue/NUT-204)) | nothing: the record is not polled from there, and a poll already out — whether herdr answers gone or still answers — marks nothing and tells nothing; `herdr_status` shows the agent `closing`; a refused close gives the record its status back (`live`, or `gone`) with the reason in its line, and a `herdr_close` on a record already `closing` waits for that close and answers with its result |
| pane gone (closed by hand, herdr restarted) or its agent gone (pi exited) | `GONE <name> <pane>` without lines: the record is marked `gone` ([NUT-169](https://linear.app/issue/NUT-169)) — never polled again, still closable by name without `force` (its worktree and workspace go through `herdr_close`, D7 included), and the launch file keeps it until that close; the same mark a `/reload` gives a record whose agent is gone |
| the clock runs out | `TIMEOUT <name> <pane>`: nothing is closed, the agent stays; a settle after it is still told, once |

The clock is the prompt's (`timeout`, a duration: `30s`, `45m`, `2h`): the deadline is fixed when the record is seeded (`promptedAt + timeoutMs`), it runs through a blocked phase, is disarmed when the agent settles or when it expires (once), and a later working phase has no clock.

```
SETTLED done responde-solo w3:p1

PROBE-READY

(herdr-tools: close it with herdr_close, or pass it another round with herdr_send)
```

**How the notice arrives.** `pi.sendMessage` with `display: true` and `triggerTurn: true` (custom type `herdr-tools`): it starts a turn of an idle launcher, and the TUI labels it with its type. Nothing else starts a turn; the tools themselves never wait for a settle (`herdr_ask` is the one call that waits, for its own answer). In print mode (`pi -p`) the process ends with the turn, so a notice cannot start a new one: a driver script waits with `herdr_status({ scope: "<name>" })` until the agent reads `idle | done`, and a settle that arrives meanwhile is read as steering.

**What a restart means.** The run panes of `herdr_run` are in memory only and gone on every start; the `herdr_open` openings are not ([NUT-150](https://linear.app/issue/NUT-150)): like the agents it **launched** ([NUT-169](https://linear.app/issue/NUT-169)), their records — the panes this session created inside them included — live in the pane's launch file and the next instance in the same pane — after a `/reload`, a `/new` or a `/resume` — re-adopts them all, watcher and clock included for the agents still listed, the gone ones kept for `herdr_close` (above); an opening or a pane herdr no longer has is dropped at load (nothing to clean). Only from **another** pane is a launch no longer «ours»: then closing it takes `herdr_close` with `force: true`. To pick up where it was: `herdr_status({ scope: "<name>" })`, `herdr_read({ target: "<name>" })`, then `herdr_send` / `herdr_ask` for another round, and `herdr_close` when it is done — from that other pane the round is admitted only while you sit in the agent's cwd ([Who may reach whom](#who-may-reach-whom), D-E). A worktree launched before the restart is on disk at `~/.local/share/herdr/worktrees/<repo>/<name>`: `herdr_close` with `force` applies the D7 rule to it as to any worktree launch whose workspace herdr still knows.

**Shutdown.** `session_shutdown` stops the watcher and lets the launch file go, nothing else: nothing is closed on `quit` / `new`, and nothing is written to the session. What was launched stays in herdr (and a worktree stays on disk) — the next session in this pane still owns it through the launch file; from anywhere else, close it with `force`.

## Organizing herdr

Layout is one tool, `herdr_layout`, over the ids `herdr_status` prints. Two recipes; each ends with the `herdr_status` that proves it (both run live on herdr 0.9.5, [#57](https://github.com/kcurtet/pi-herdr/issues/57) — the lines as herdr answered, the ids reduced to the recipe's own steps).

**Separate a workspace in two.** `w5Q` holds the agents of two concerns; the second one gets a workspace of its own. Open it empty and move each pane that belongs there; the pane the opening left stays, and the `herdr_status` that proves it says so:

1. `herdr_open({ topology: "workspace", cwd: "/tmp", label: "t57-scratch" })` → `Opened workspace w6V "t57-scratch" (tab w6V:t1, pane w6V:p1), without focus, cwd /tmp. …`
2. `herdr_layout({ action: "move", pane: "t57-probe", newTab: true, workspace: "w6V", label: "probe" })` — by name, from another workspace → `pane w6V:p2 moved to new tab w6V:t2 "probe" (workspace w6V) (before w5Q:p4Q) · tab w5Q:t44 closed (it was left empty)`. The process kept running: nothing was killed or restarted, only the pane id changed (the name did not).

```
herdr_status({ scope: "w6V" })
workspace w6V "t57-scratch" · 2 tabs · 2 panes · done
  tab w6V:t1 "1" · 1 pane
    ○ w6V:p1 (no agent) /tmp (opened by this session)
  tab w6V:t2 "probe" · 1 pane
    ● t57-probe pi w6V:p2 done ~/dev/.hd-worktrees/t57-layout
      …
      READY
```

`w6V:p1` is the pane `herdr_open` opened and nobody used: every pane this session creates inside an opened workspace or tab — the one `herdr_open` leaves, and those of `herdr_layout({ action: "split" })` there — is recorded with the opening ([NUT-150](https://linear.app/issue/NUT-150)), so `herdr_close` closes one of them **alone** by its pane id, without `force` (refused while an agent lives in it), and the workspace or tab still closes **whole** by its id or label; a cross-workspace `move` that renumbers a recorded pane updates the record.

**Move an agent with its pane to another workspace.** The same move on its own, for one agent that has outgrown its workspace: `herdr_layout({ action: "move", pane: "t57-probe", newTab: true, workspace: "w6V", label: "probe" })` → the line above. Afterwards `herdr_status` shows the agent under the new workspace, and its name still resolves everywhere a pane is expected (`herdr_layout({ action: "rename", pane: "t57-probe", label: "probe-moved" })` → `pane w6V:p2 renamed "probe-moved"`).

**Moving a launched agent.** The same move on an agent this session **launched** — across workspaces or tabs — is followed by name ([NUT-64](https://linear.app/issue/NUT-64)): the watcher asks `agent get` by name, so a move is never `GONE`. At its next poll (2 s) it answers `MOVED <name> <old pane> <new pane>` — the pane twice when only the tab changed — a message that starts the launcher's turn, once per move, and the launch record follows, the launch file included: the settle after it carries the new pane (`SETTLED <state> <name> <new pane>`), `herdr_status` marks the agent `(launched by this session)` under the pane it is in now, and `herdr_close({ targets: ["<name>"] })` closes that **pane** — by its id alone, so the now-empty workspace a plain `topology: "workspace"` launch had opened stays open; a move to another tab of the same workspace keeps the pane id, and the record's tab follows all the same. Run live on herdr 0.9.5: `Launched nut64-sleep in wAN:p3 (tab wAN:t3 …)` → `pane wAP:p2 moved to new tab wAP:t2 "moved" (workspace wAP) (before wAN:p3) · tab wAN:t3 closed (it was left empty)` → the notice `MOVED nut64-sleep wAN:p3 wAP:p2` → `nut64-sleep closed (pane wAP:p2)`. A **worktree** launch keeps its worktree's workspace as what `herdr_close` cleans up (the D7 rule needs it): only its pane follows — do not move one across workspaces. An agent moved **into** a worktree's workspace, beside its builder, is seen at that builder's close ([when the workspace closes](#herdr_close-targets-string-force)): the builder's worktree is kept and the close refused until the guest is closed.

## Messaging between agents: the honest contract

Both ends must be pi agents carrying this extension (a launched pi does when its `extensions` says so). The bus is herdr itself: a message is **typed into the receiver's pane** (`agent.prompt`) with a frame that says who is talking, and the receiver's pi takes it as a new turn (idle/done) or as steering (working). Each pi knows its own pane through `HERDR_PANE_ID`; `herdr_status` lists everybody; the launch trailer tells a child who its orchestrator is. Any direction works: child → parent, siblings, parent → child. A receiver without a name is addressed by its pane_id.

```
[Message from <name> <pane>] <text>                                   (an unnamed sender: [Message from <pane>])
[Question from <name> <pane> — answer briefly now; your answer is delivered to <name or pane>] <question>
```

**It is not RPC.** The answer is the other agent's last turn, approximated by its last clean lines after the echo of the question; it may include its reasoning, and the other agent decides what it does with a message. Timeouts only cut deadlocks.

### `herdr_send({ to, text, requestId? })`

The receiver's state is **verified** (`agent.get`) before anything is typed — and before that, since [NUT-191](https://linear.app/issue/NUT-191), the admission question of [Who may reach whom](#who-may-reach-whom): a receiver of another session is refused, nothing is typed, and there is no `force`:

| Receiver (verified) | What happens | Response |
|---|---|---|
| `idle` \| `done` | prompt now → a new turn | `Sent to beta (w2:p1, idle): delivered — it processes it as a new turn.` |
| `working` | prompt now → **steering**: processed when the tool call in course ends, inside that same turn (verified live: it **replaces** the instruction that turn was still holding) | `… delivered — enters as steering: …` |
| `blocked` or still launching (`launch_pending`, not `interactive_ready`) | **nothing is typed** — the call is an error (D27: there is no queue) | `herdr-tools: herdr_send to "beta" — beta (w2:p1, blocked) — is blocked (waiting for a human's approval or input); nothing typed (D27: no queue): retry later or tell a human` |

If herdr itself refuses the prompt (`agent_blocked`, `agent_not_ready` arrived after the verification), the agent is read again and the error says its current state. A receiver that vanished is an unknown target. There is no `interrupt`: aborting a tool call is a decision for a human at the pane, or `herdr_keys` with `esc` once the receiver was verified working.

### `herdr_ask({ to, text, timeoutMs?, lines?, requestId? })`

| Receiver (verified) | What happens |
|---|---|
| `blocked` already | **error at once**, no queue (nobody would answer): `herdr-tools: herdr_ask to "beta" — is blocked (…): no question is asked or queued. Its last lines: …` |
| still launching | error: ask again in a few seconds |
| `idle` \| `done` | `agent.prompt` with a server-side wait (`until: idle, done, blocked`) |
| `working` | the question enters as steering (`agent.prompt` without wait) and `agent.wait` rides its settlement |

Before the table, the admission question of [Who may reach whom](#who-may-reach-whom) (since [NUT-192](https://linear.app/issue/NUT-192)): a receiver of another session — neither launched nor opened by this one, nor seated in your cwd — is refused with `herdr-tools: herdr_ask to "beta" — NOT admitted — …` before anything is typed, and the call returns at once (no `force`).

Then one `agent.get` (the authority) and a clean read: `answered` (`Answer from beta (w2:p1, done):` + the lines after the echo of the question), `blocked` (it got blocked while waiting: its last lines) or `timeout` (`<timeoutMs>` elapsed: its current state and last lines; the question stays in its turn) — none of the last two is an error. `timeoutMs` defaults to 120000, max 300000 (herdr's cap); `lines` defaults to 40, min 1. Two questions to the same receiver are **both accepted** (since #63 the one-in-flight guard is gone: the second enters as steering behind the first).

The echo of the question is looked for in the read and the answer is what comes after it. If the echo is not found, or there is nothing after it (seen live once: the read at `done` did not carry the answer yet), the text says so with a `⚠` instead of selling you an empty answer — it may be the previous turn; read again with `herdr_read` or ask again.

**What is not observable with pi on herdr 0.9.5 (ruling D-b):** a pi never reports `blocked` (its state manifest only has `working` rules), so the `blocked` path of `herdr_send` (an error of the call, D27: nothing is typed, nothing is queued) and of `herdr_ask` (immediate error) are covered by the tests against the fake server and kept by contract (`agent_blocked` is what herdr answers); they cannot be exercised live. Other agent kinds may report `blocked`.

### `requestId`: a repeated call is delivered once ([NUT-190](https://linear.app/issue/NUT-190))

Both tools take an optional `requestId` — the caller generates it, `<caller pane>:<slug>` — and become idempotent with it. The caller pane keeps a **delivery ledger**: the last 128 ids it had typed, with the time of each delivery, in `<cacheRoot>/herdr-tools/deliveries/<HERDR_PANE_ID>.json` (read at every call, so the next instance in the same pane — a `/reload`, a `/resume` — knows what the previous one delivered; without a pane or a cache root it lives in memory only). A retry after a timeout, or a reloaded session that asks again, is then answered instead of typed twice:

| The call | What happens | What it answers |
|---|---|---|
| a fresh `requestId` | typed once; the id is recorded **before** the prompt | `delivered`, with `deliveredAt` (ISO) in the result and the tool's `details` |
| a `requestId` the ledger knows | **nothing is typed**, nothing is waited or read | `herdr_send`: `Sent to …: duplicate`-shaped line, `delivery: "duplicate"`, `deliveredAt` = the time of the first delivery; `herdr_ask`: `outcome: "duplicate"` at once — read the answer with `herdr_read` |
| a target that is gone | nothing typed | the usual error, prefixed `not_found:` |
| the prompt herdr refuses (`agent_blocked`, `agent_not_ready`, …) | the id is **released**: nothing reached the receiver | the error of today; the retry is a first delivery |
| no `requestId` | today's behaviour | today's result, no `delivery` key |

The id is known per **target and id** (the same id to two agents is two deliveries) and per **caller pane** (two panes never mix ledgers). The ledger is a convenience: a missing, unreadable or half-shaped file is empty, a write that cannot happen is swallowed — the tools work without it. The frame typed into the receiver is unchanged.

## Who may reach whom

Every mutating tool asks one question before anything is typed or moved: *may this caller reach this target?* ([NUT-191](https://linear.app/issue/NUT-191), a slice of the spec [NUT-61](https://linear.app/issue/NUT-61); `src/session/admission.ts`). Today `herdr_send`, `herdr_ask`, `herdr_keys`, `herdr_run` (with a `pane`) and `herdr_layout` (every pane it names as `pane` or `targetPane`, in the seven actions; never a tab or a workspace — nobody owns those, so the caller's own pane moves into another workspace's tab as today) ask it; a bare pane counts the same as an agent, and `herdr_run` without `pane` opens its own pane without asking. The caller is the session's pane (`HERDR_PANE_ID`), never an argument; the target is resolved first, by name for an agent and by pane id otherwise; the answer is **read live at every call** from two sources — the session files under the cache root and the herdr tree — and never cached. Admitted when any of these holds:

1. **this session launched it or opened it** — the target's record is in this session's file (`~/.cache/herdr-tools/launches/<your pane>.json`: a `herdr_launch` / `herdr_agent` record, an opening of `herdr_open` with the panes created inside it, a run pane of `herdr_run` (while it lives); live or `gone`);
2. **the target is seated in this session's cwd** — the cwd `herdr_status` reports for it is this pi's own cwd, compared as real paths (a builder and its reviewer, [NUT-178](https://linear.app/issue/NUT-178), correct each other without the orchestrator);
3. **this session was launched or opened by it** — the reverse of rule (1), since [NUT-242](https://linear.app/issue/NUT-242): this session's own record (by `HERDR_PANE_ID`) is in the TARGET's file (`~/.cache/herdr-tools/launches/<its pane>.json`: a `herdr_launch` / `herdr_agent` record, an opening of `herdr_open`; live or `gone`). A worktree builder asks its orchestrator mid-turn and reports with `herdr_send` — its worktree is not the launcher's cwd, so no other rule reached it. By pane id only: a stranger of the same name in another cwd is not the launcher's.


Nobody else: a worker never reaches another session's worker, and a launched agent reaches only the session that launched it — not its launcher's launcher, nor its siblings by this rule. There is **no `force`** on `herdr_send`, `herdr_keys`, `herdr_run` ([NUT-193](https://linear.app/issue/NUT-193)) or `herdr_layout` ([NUT-194](https://linear.app/issue/NUT-194)): a refusal is final for the caller and names the legitimate path. `herdr_ask` asks the same question since [NUT-192](https://linear.app/issue/NUT-192): a target of another session is refused before anything is typed, and the refusal is the ask's answer at once — the caller never waits for a question that was not typed. `herdr_close` keeps its rule of today (its own records without `force`, anything else with it). Reads stay open: `herdr_status` and `herdr_read` answer every session.

A refusal is one line, as the code prints it (here with `herdr_send`'s own prefix):

```
herdr-tools: herdr_send to "beta" — NOT admitted — beta (w2:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator
herdr-tools: herdr_send to "beta" — NOT admitted — beta (w2:p1) was launched by hand; ask the user
herdr-tools: herdr_send to "beta" — NOT admitted — beta (w2:p1) was launched by w5Q:p1, which is gone; ask the user
```

- the **first** when the target's record sits in another session's file: its pane is named — ask that session to relay, or its orchestrator;
- the **second** when no file holds the target (the user typed it by hand, or a shell): only rule 2 reaches it;
- the **third** when the record's session has no live agent in the tree (it quit, or moved to another pane): ask the user.

A session without `HERDR_PANE_ID` has no file, so **nothing is admitted to it** — not even by the cwd rule: every mutating call that names a target is refused with the line above for that target's owner (or «launched by hand»); the tools that open their own pane (`herdr_open`, `herdr_run` without `pane`) keep working. **Known limit (D-E):** a restarted orchestrator is another session — admission is by the pane the record names, so an orchestrator that restarts in another pane loses admission over what it launched before (only its cwd pair may reach those); inheriting by cwd is not an identity. An agent whose record is still `pending` (its creation in flight) exists for nobody but its launcher: for the others it is «does not exist», as today.

## Without herdr

Outside a herdr pane (a pi in a plain terminal), or when the socket is unreachable or the protocol is not 22, the **tools are registered all the same** and every call fails with one clear error before any other validation:

```
herdr-tools: no herdr (HERDR_ENV absent)
herdr-tools: no herdr (HERDR_SOCKET_PATH absent)
herdr-tools: no herdr (socket <socket path> unreachable — ECONNREFUSED)
herdr-tools: no herdr (protocol 23 ≠ 22)
```

No notice is sent at `session_start`: the extension registers no start or shutdown handler for it, and the first failing call is the notice. When herdr comes back mid-session the next call simply works. A saved machine that is unreachable is a different error, with its reason (`herdr-tools: machine <label> inalcanzable (…)`), never the local tree in its place.

Inside herdr this cannot happen by accident: herdr puts `HERDR_ENV=1` (and the pane ids) into **every** pane it spawns, and the `env` argument of `tab.create` does not override them (verified live: a pane created with `env: {HERDR_ENV: ""}` still ran pi with `HERDR_ENV=1`; `workspace.create` was not probed). "Without herdr" means a pi started in a terminal that is not a herdr pane.

## Development

```bash
npm ci
npm test            # vitest, 21 files / 497 tests against a fake herdr, no real herdr; no pi except typecheck-pi.test.ts, which runs the real typecheck:pi (≈5 s) when an install exists and is skipped otherwise
npm run typecheck   # tsc --noEmit against the repo's own (older) pi types
npm run lint        # eslint, ONE rule: no-extra-semi (`;;` escapes tsc and has happened twice here)
npm run typecheck:pi # tsc against the REAL installed pi (see below) — what runs in herdr
```

**Typecheck against the real pi.** The repo installs an older `@earendil-works/pi-coding-agent` (1.4.0); the extension runs on pi 1.12.0, whose API differs. `npm run typecheck:pi` (`scripts/typecheck-pi.mjs`) typechecks `index.ts`, `src/` and `tests/` against the installed pi: it takes the highest version under `~/.pi/agent/install/releases/<version>` (or `PI_INSTALL_DIR=<that directory>`), writes a temporary tsconfig that extends the repo's one and maps the pi packages through `paths` to the types entry each declares (`exports["."].types`, else `types`: `pi-coding-agent/dist/index.d.ts`, `typebox/build/index.d.mts`, …), and runs `tsc --noEmit` on it. It prints the install it used; the exit code is tsc's (2 when no install is found). Before closing a ticket it must exit 0.

There is no automated integration test against a real herdr: that verification is manual, per ticket, with the real binary (two pi at most, everything closed afterwards, `herdr agent list` clean) — see [Verified live vs not](#verified-live-vs-not).

### The fake herdr (`tests/fake-herdr.ts`)

`startFakeHerdr()` opens a unix socket in a temp directory and speaks the real wire protocol line by line (one JSON line per connection). It keeps the **snapshot authoritative** and records every request. Tests never talk to a real herdr.

```ts
const fake = await startFakeHerdr({ snapshot, reads, worktreesOnDisk: true });  // worktreesOnDisk: worktree.create/remove run REAL git
fake.socketPath;                        // → extension(pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, … } })
fake.requests;                          // every request, in order (assert on method + params)
fake.on("agent.get", (req) => ({ result: { … } }));          // script or replace the handler of one method
fake.answerOnce("agent.start", { result: { … } });           // the next call answers this, then the default resumes
fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
fake.after("tab.create", (req, reply) => { … });             // runs after every reply of a method (script what the new pane "prints")
fake.setSnapshot(snapshot); fake.setStatus(paneId, "done"); fake.removePane(paneId); fake.removeAgent(paneId);
fake.setReads({ "w1:p1": "text" }); fake.setReadFailure("w1:p1", { code: "agent_not_idle", message: "…" });
fake.scriptSetup(paneId, "OK" | "FAIL" | "never", output);    // a setup command typed into a pane prints a sentinel (or never does)
fake.holdLaunch({ readyAfterMs: 3000 });                     // agent.start answers launch_pending, like the live server
```

**Adding a method to the fake.** For one test, `fake.on("<method>", (req) => ({ result: { type: "…", … } }) | { error: { code, message } })` — `req.params` is whatever arrived. For a method many tests need, add a default handler to `defaultHandlers()` in `tests/fake-herdr.ts` next to the others (`["agent.get", (req) => …]`), updating the snapshot when the real server would. A method with no handler answers `{error:{code:"invalid_request", message:"unknown method \`<method>\`"}}`, like a real refusal — so an unscripted call fails loudly in the test that made it.

**Testing the glue.** `tests/index.test.ts` has `fakePi()`, a structural stand-in of the `ExtensionAPI` surface the extension uses (`registerTool`, `on`, `sendMessage`): it records the tools and the sent messages, and `emit("session_shutdown")` runs the handlers. The extension takes seams as its second argument: `extension(pi, { env, cwd, agentDir, selfExtension, transport, cacheRoot, watchPollMs })` — every test passes a temporary `agentDir` so the real user's presets are never read, and a temporary `cacheRoot` so the real `~/.cache` is never touched. The watcher is tested with an injected clock and a poll shortened through its seam (`tests/watcher.test.ts`).

**Test layout:** unit tests per module (`readclean` with the real TUI fixtures in `tests/fixtures/`, `duration`, `piargs`, `presets`, `tiers`, `transport`, `machine` (against `tests/fake-herdr-cli.ts`, a fake `herdr --machine`), `worktree-helpers` (the launch's pure git helpers against real git), `watcher` (the pure diff and the timer), `launches` (the launch file, the re-adoption at load and the watcher re-armed after a `/reload`), `admission` (who may reach whom, from files on disk and a snapshot), `client` and `client-mutations` over the socket) and intention tests against the fake (`launch`, `agent`, `close-worktree`, `layout`, `open-run-keys`, `send-ask`, `intents`, `index`). Tests inject clocks and shorten the production waits through the `*WaitMs` / `*RetryMs` / `*Ms` seams of each module; a few poll with short `setTimeout`s.

### Limits of the code (kept on purpose, checked in review)

- **No `as any`** anywhere (`src/`, `index.ts`, `tests/`); the wire is `unknown` until proven (`isRecord`, `peek`).
- **No `console.`** in `src/` or `index.ts`: everything the user must see goes through `pi.sendMessage`; a thrown error inside a handler never reaches the user in pi 1.12, so handlers report instead of throwing.
- **No import of pi under `src/`**: `index.ts` is the only file that imports `@earendil-works/pi-coding-agent`; everything below is tested without pi.
- **No CLI for the protocol, no `child_process`** except `src/transport/cli.ts` (`herdr --machine <label> <args>`, one child process per request, its own process group, killed at the deadline) and `src/git.ts` (`execFile("git", args)` without a shell, `GIT_TERMINAL_PROMPT=0`, 15 s timeout): the local herdr is only ever talked to over its socket.
- **One error format** (`src/errors.ts`), never swallowed: every failed close or cleanup is reported.
- TypeScript as pi loads it: explicit `.ts` extensions in imports, no parameter properties (Node's own type stripping refuses them).

## Architecture

```
index.ts                     the ONLY file that imports pi: TypeBox schemas + registerTool (12 tools),
                             the watcher's arm/stop, sendMessage
   │  calls
   ▼
src/intents/                 one module per tool — validate, then act, then render the text the model reads
   status · read · close · open · run · keys · layout · send · ask · launch · agent (a preset → the launch's argument object)
   agent-start (start, readiness, prompt) · worktree (the launch's worktree plan and its undo)
   identity (who I am, frames, trailer) · receiver · names (slug) · task (task/taskRef) · format
   │  use
   ▼
src/watcher/                 the extension's own watcher
   watcher.ts      ONE timer per session: polls every live prompted launch, delivers the notices, closes on close:true
   transitions.ts  the pure diff (one poll's reading vs the previous: settle, blocked, gone, timeout)
   │  use
src/session/                 what the session remembers
   launches.ts     this session's `herdr_launch` / `herdr_agent` records (name, ids, branch, promptedAt, deadline), written through the store on every change
   launch-store.ts the launch file: <cacheRoot>/herdr-tools/launches/<pane>.json, atomic (NUT-169)   readopt.ts  re-adopted at load: found by name stays live, else `gone` (kept for herdr_close); pending → unlocated
   owned.ts        openings of `herdr_open` with the panes created inside them (NUT-150, in the same file) / run panes of `herdr_run` (memory only)
   admission.ts    who may reach whom (NUT-61): the one admission question, read live from every session's file and the tree — `herdr_send` since NUT-191, `herdr_keys` and `herdr_run` since NUT-193
   src/presets.ts  the shipped and the user's presets, the schema     src/machine.ts  the saved machines
   src/duration.ts the one parser of `timeout`                         src/piargs.ts   the child's argv (flags, names → paths)
   src/tiers.ts    frontier / standard / fast                         src/git.ts       the only git runner (behind a `Git` interface)
   src/readclean.ts cleanAgentRead (TUI chrome out)                   src/errors.ts    the one error format
   │  use
   ▼
src/client/                  the protocol, one wrapper per method: agent · pane · topology (tab/pane/workspace) · layout
                             worktree · session (snapshot) · machine (a saved machine, read-only) · herdr.ts (the client: availability, ping gate, wire timeouts)
   │  uses
   ▼
src/transport/               socket.ts (one connection per request) · envelope.ts (the JSON envelope, shared)
                             cli.ts (`herdr --machine <label>`, one child per request) · ping.ts (protocol check) · resolve.ts (env → socket path, "no herdr")
src/herdr-types.ts           hand-written subset of the schema
```

Dependency rule: **transport ← client ← intents / watcher ← index.ts**; nothing below `index.ts` knows pi. A future MCP adapter would reuse everything under `src/`. The socket is only touched in `src/transport/`; the intents receive the `HerdrClient` interface (the tests inject the fake through the real socket).

What is NOT here (non-goals): an MCP server, a herdr plugin (the reverse direction), a CLI fallback for the local tree, a `local` backend, a config file of defaults (the presets are the config), a job layer of any kind. `docs/TASK-TEMPLATE.md` is the template of a launch's `taskRef`.

## Verified live vs not

Facts the extension depends on, observed against the real server on this machine (herdr 0.9.5, protocol 22, pi 1.12.0 — the 3.0.0 pass is recorded in NUT-55):

- **Every tool once, against the 3.0.0 build**: `herdr_status` (tree, `scope`, `machine: "panther"`), `herdr_read`, `herdr_agent` (preset `scratch`), `herdr_launch` (plain, with `timeout: "3m"`), `herdr_open`, `herdr_run` (anchored regex), `herdr_keys`, `herdr_layout` (rename), `herdr_send`, `herdr_ask`, `herdr_close` (by name and by workspace id, without `force`) — the literal lines are in the ticket's «Evidence».
- **Worktree launch (#59)**: `worktree.create {cwd, branch, base, path, label, focus:false, trust_repository:true}` answered `worktree_created`; the worktree at the convention path on branch `<name>` from `main`; `npm ci` ran in the worktree's pane before the agent started; the agent's cwd was the worktree. A `cwd` that is a linked worktree is refused with `linked_worktree_source` before anything is created (seen live: the message names the main checkout and `worktree:false`).
- **The builder recipe (NUT-148)**: four builders ran this way on 2026-12-28/29 — launched from the main checkout with the worktree (`herdr_agent` with the `worker` preset), each on its own worktree and branch at `~/.local/share/herdr/worktrees/<repo>/<name>`, its workspace shown by herdr nested under the orchestrator's; `herdr_status` lists each as `workspace <id> "<name>"` with its agent's `cwd` at the worktree path (the tree is flat: the nesting is herdr's display).
- **The presets are the rule, a raw launch the exception (NUT-179)**: verified live on 2026-12-29 through this branch's code against the real herdr and git — `herdr_launch({ task, cwd: <main checkout> })` with no `worktree` key opened no worktree and no branch (`git worktree list` unchanged; the agent landed beside the orchestrator working in that `cwd`, NUT-178, and `herdr_close` closed the pane); `herdr_agent({ preset: "worker", task, cwd: <main checkout> })` created the worktree at the convention path on branch `<name>`, ran `npm ci` in its pane, and `herdr_status` showed its own workspace `w9M "nut179-worker"`; `herdr_close` removed the worktree and the branch.
- **Readiness**: `agent.start` answers at once with `launch_pending: true`; the server clears it by itself (~3 s for pi) and then `agent.prompt` is accepted. Before that `agent.prompt` answers `agent_not_ready` and sends nothing, so the extension polls `agent.get` until `interactive_ready === true` (≤ 60 s) and never prompts a pending launch. `agent.wait` is not a readiness gate (it answered `idle` ~500 ms after the launch).
- `tab.create` / `pane.split` answer before the pane's shell is up; `agent.start` on such a pane answers `agent_pane_busy` (retried, ≤ 15 s).
- `agent.read` requires `source`; on a **working** agent its history is refused with `agent_not_idle` (the visible screen is read instead, behind a marker).
- `pane.wait_for_output` out of time answers the **error** `timeout` (no result without `matched_line`); a `glob` match is refused with `invalid_request`; `source: "recent"` counts the typed command line as output. It matches raw screen rows (gutter, padding), where an anchored regex never matched — which is why `herdr_run` reads the clean lines and matches them itself (NUT-57); the method is no longer called.
- `agent.wait` answers `{type:"agent_info"}` although the schema promises `wait_matched`: both are accepted.
- Keys: `keys` must be an array; `ctrl-c` is `invalid_key` (it is `ctrl+c` / `control+c` / `C-c`); `home`, `end`, `insert`, `delete`, `pageup` do not exist; herdr answers `ok` to any valid key, even to an idle agent (which is why the extension never sends `esc` to one).
- A cwd that does not exist makes herdr fall back to `$HOME` in silence: the extension validates `cwd` first.
- `worktree.create` always opens a workspace; **on a repository herdr did not know yet it opens two**: an empty one for the repository itself (label = repo name, one bare pane with `cwd` = the repo root) and the worktree's. `worktree.remove` closes only the worktree's, so the repository's workspace stays in the session (verified live, [#51](https://github.com/kcurtet/pi-herdr/issues/51)); NUT-151 closes it at cleanup, only while nothing lives in it (D2). `worktree.remove` refuses a dirty checkout with `dirty_worktree_requires_force` (the launch's undo of a failed setup sends `force: true` for that reason — verified live: without it `dirty_worktree_requires_force`, with it `"forced": true`), **never deletes the branch**, and does **not** protect unmerged commits (hence the merged check before it and `branch -d` after it); `branch -d` refuses while the worktree is still mounted. `trust_repository` made no observable difference; the launch always passes it.
- A setup runs in the pane's **interactive shell** (fish, bash, zsh…): the sentinel line is a portable `a && b || c`, never `( … )` (a command substitution in fish); `source: "recent"` would match the echo of the typed line, so the typed line only ever carries `__HERDR_SETUP_%s__` and the wait is an anchored regex.
- **The watcher**: a prompted launch's settle arrives as `SETTLED done <name> <pane>` with the agent's lines, through the extension's own timer — seen live for `herdr_agent` (scratch), for `herdr_launch` (plain, with `timeout: "3m"`) and after a `herdr_send` round — and a launched agent moved with `herdr_layout` is answered `MOVED <name> <old> <new>`, its record following, `herdr_close` by name closing the new pane (NUT-64). Not verified live: `TIMEOUT` on a real long agent (the clock and its once-only expiry are covered by `tests/watcher.test.ts` with an injected clock), `BLOCKED` and `GONE` on the real server, and `close: true` closing a real tab.
- **Saved machine**: `herdr_status({ machine: "panther" })` is read through `herdr --machine` with the same renderer; `herdr_read` on a machine was not exercised live.
- **Not verified live (fake only)**: the rollback paths of a worktree launch (setup failure, the 10-min cap, a pane gone during the setup), the `-2` suffix on an existing branch or directory, `herdr_layout` on a **blocked** agent (pi never reports `blocked`), the `blocked` paths of `herdr_send` / `herdr_ask` (ruling D-b: a pi cannot report it), a `herdr_close` that finds a worktree dirty or unmerged (D7's «kept» lines), a malformed creation reply (#69), and the second machine's mutations (`herdr --machine` carries the reads only).
- After every `tab.close` the herdr server logs `WARN herdr::app::actions: PaneDied for unknown pane`: an internal race processing the PTY death of a pane that is already closed. It is benign and not an API error; nothing to do in the extension.
- Pi 1.12 + `esc`: an abort leaves the typed message in the receiver's editor, so the extension never sends `esc` to an agent — the reason `interrupt` is gone (D27, see the migration table): a `blocked` receiver is an error of the call, and a tool call is aborted by hand at the pane.

## Migration from 1.x

Nothing between 1.0.0 and 3.0.0 was released: 3.0.0 consolidates the 2.0.0 draft (the v1 state layer deleted, #65) and v3 (presets by default, the extension's own watcher, no job layer — #91–#94). Clean rename, no aliases — a prompt using an old name gets "unknown tool".

| 1.x | 3.0.0 |
|---|---|
| `herdr_dispatch` | `herdr_launch` (with a task), or `herdr_agent` with a preset |
| `herdr_delegate` (2.0 draft: launch + wait in one call) | `herdr_launch` + read the settle the watcher brings, or `herdr_ask` for the answer in the call |
| `herdr_watch` / `herdr_unwatch` | nothing to call: a prompted launch's settle arrives by itself (the watcher, #92) |
| `keepOpen` | `close: false` (default): the tab stays; `close: true` closes on a clean settle |
| `herdr-tools.json`, `/herdr` | gone (#65): no config file; the presets (`herdr_agent`, `~/.pi/agent/herdr-tools/presets.json`) are the config |
| `hd/<name>` branch, `<repo>/../.hd-worktrees/<name>` | branch `<name>` at `~/.local/share/herdr/worktrees/<repo>/<name>` (#59) |
| `tier`, `model`, `thinking`, `skills`, `extensions`, `contextFiles`, `appendSystemPrompt` as params of the dispatch | the same, as params of `herdr_launch` (or fixed by a preset) |
| `interrupt: true` on `herdr_send` / `herdr_ask` | gone (D27): a `blocked` receiver is an error of the call; abort a tool call by hand at the pane |
| session entries `herdr-dispatch` / `dispatch-record` | neither written nor read: nothing re-arms at `session_start` (see [Lifecycle](#lifecycle-and-events)) |
| `settled` / `blocked` / `gone` events of the dispatch lifecycle | `SETTLED` / `BLOCKED` / `GONE` / `TIMEOUT` messages of the watcher — only for what this session prompted |
| the shutdown closing live dispatches on `quit` / `new` | nothing is closed at shutdown |

The previous-previous extension (`pi-dispatch`, pre-1.0) is two generations back and has no migration path either. The instructions that orchestrate with these tools (a global `AGENTS.md`, project memory notes) live outside this repo and are updated by hand — see [`docs/migration-agents-md.md`](docs/migration-agents-md.md) for the proposed edit.

## Tracker

Specs, tickets and residuals live in [GitHub Issues](https://github.com/kcurtet/pi-herdr/issues); the spec of this extension is [#32](https://github.com/kcurtet/pi-herdr/issues/32). Changes per version: [CHANGELOG.md](CHANGELOG.md).
