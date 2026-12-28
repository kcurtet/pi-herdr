# pi-herdr — `herdr-tools`

A [pi](https://github.com/earendil-works/pi) extension to **operate [herdr](https://github.com/herdrdev/herdr) from an agent**: see how every agent and pane is doing, launch agents with a task in one call, read their output, let two agents talk to each other, close what is done. One tool call per intention, answers already digested for the model.

- **11 tools, one family**: `herdr_status`, `herdr_read`, `herdr_dispatch`, `herdr_open`, `herdr_run`, `herdr_keys`, `herdr_close`, `herdr_send`, `herdr_ask`, `herdr_watch`, `herdr_unwatch` — plus the `/herdr` command for the dispatch defaults.
- **Events, not polling**: one `events.subscribe` connection per pi session; every pushed line is a signal to re-read the snapshot. A dispatched agent's `settled` / `blocked` / `gone` arrives as a message that starts a turn of an idle orchestrator.
- **Auto-close**: without `keepOpen`, a dispatched agent's tab/pane/workspace closes by itself when it settles. `blocked` never closes (a human decides in the pane).
- **Native worktree, conservative cleanup**: `worktree: true` gives the agent its own herdr workspace on branch `hd/<name>`; the dependency install runs before the agent starts (detected by lockfile); on settle the worktree and branch are deleted **only if clean and merged** — otherwise kept and said so.
- **Messaging between pi agents**: `herdr_send` (no wait) and `herdr_ask` (waits for the answer). The bus is herdr itself (`agent.prompt`); it is not RPC — see [the honest contract](#messaging-between-agents-the-honest-contract).
- **No polling loop for the lifecycle (push events), no CLI, no runtime dependencies**: everything goes over herdr's unix socket; readiness and the setup wait are bounded probes; types of the protocol are hand-written; git runs from the process (no shell).

Everything a tool returns is text for the model, **in Spanish** (it is what pi shows the model); the examples below are literal. The extension's own files (this README, comments, CHANGELOG) are in English.

## Requirements

| | |
|---|---|
| herdr | 0.9.5, socket protocol **22** (checked on every first call with `ping`; another protocol is `sin herdr (protocolo Y ≠ 22)`) |
| pi | verified with 1.12.0 (`@earendil-works/pi-coding-agent`) |
| Where it runs | inside a herdr pane: `HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`, `HERDR_WORKSPACE_ID` (every pane inherits them). Outside herdr the tools still register and fail with a clear error — see [Without herdr](#without-herdr). |
| Node / git | git is run by the worktree cleanup only; no other external command |

## Load it

```bash
pi install git:github.com/kcurtet/pi-herdr   # once (it is a package of ~/.pi/agent/settings.json on this machine)
pi update --extensions                        # reconcile the installed checkout after main moves
pi -e /path/to/checkout/index.ts              # try a branch for one invocation, no settings change
```

The package is `pi-herdr` (`pi.extensions: ["./index.ts"]`). A pi dispatched by `herdr_dispatch` gets this extension too by default (see [pi flags](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking)), so children can `herdr_ask` their orchestrator.

## The tools

Every tool returns text meant to be read by the model and fails by **throwing** one `Error` with a single format (spec §10):

```
herdr-tools: <what> — <why>                      our own validation or local failure
herdr-tools: herdr <method>: <code> — <message>  herdr answered an error envelope (code kept literally)
herdr-tools: sin herdr (<reason>)                HERDR_ENV ausente · HERDR_SOCKET_PATH ausente · socket <path> inaccesible — <ERRNO> · protocolo Y ≠ 22
```

`target` / `to` / `scope` / `targets` take an **agent name** or a **pane_id** (`w1:p2`), exactly as `herdr_status` prints them. An agent without a name is addressed by its pane_id. Nothing is ever decided on an unknown target: the error lists what exists.

| Tool | Intent | Params | Returns | Main errors |
|---|---|---|---|---|
| `herdr_status` | How everything (or one branch) is going | `scope?`, `lines?` (15) | workspaces → tabs → panes tree; per agent `● name kind pane state cwd "title"` + its clean last lines | unknown `scope` (lists what exists) |
| `herdr_read` | Clean output of an agent or pane | `target`, `lines?` (200), `source?` | the last `lines` clean lines | unknown target; screen unreadable while working |
| `herdr_dispatch` | Launch an agent with a task, in one call | see [Dispatch](#herdr_dispatch--one-call-one-agent-one-life) | ids + task id; **the result arrives as an event** | everything is validated before any effect |
| `herdr_open` | Open an empty workspace / tab / pane | `cwd?`, `label?`, `topology?` (tab), `direction?` (right) | `{workspaceId, tabId, paneId}` | `cwd` that does not exist; unknown topology |
| `herdr_layout` | Organize what exists: move, swap, resize, zoom, split, rename, focus — one action per call | `action`, then `pane?` / `tab?` / `workspace?` / `newTab?` / `targetPane?` / `direction?` / `ratio?` / `amount?` / `mode?` / `label?` / `cwd?` | one line with the ids as they are now | id of the wrong kind (the server's reason + the valid ids); never closes anything |
| `herdr_run` | Type a command in a pane, optionally wait for a line | `command`, `pane?`, `cwd?`, `waitOutput?`, `keep?` | the matched line + the last clean lines, or TIMEOUT (not an error) | `match`+`regex` at once, invalid regex, unknown pane |
| `herdr_keys` | Send key presses to a pane or agent | `target`, `keys: string[]` | `ok` | invalid key (lists the grammar), unknown target |
| `herdr_close` | Close what this session created (anything with `force`) | `targets: string[]`, `force?` | one line per target | never throws per target; own pane is refused |
| `herdr_send` | Leave a message to another agent, no wait | `to`, `text`, `interrupt?` | `delivered` / `queued` (job `taskId`) / `interrupting` (job `taskId`) / `not-queued` + notes | empty `to`/`text`; unknown receiver; own pane |
| `herdr_ask` | Ask another agent and get its answer | `to`, `text`, `timeoutMs?` (120000), `lines?` (40) | the answer, or `blocked` / `timeout` (not errors) | receiver already blocked |
| `herdr_watch` | Non-blocking subscription on **one** agent or pane, delivered by pi-monitor's job notifier | `agent` \| `pane`, `keep?`, `match?` \| `regex?`, `lines?` | `Vigilando a beta (w2:p1) — job <taskId>`, then a message: `SETTLED …` / `IDLE …` / `DONE …` / `MATCH …` / `GONE` | a target that does not exist; own pane; `keep` with `match`/`regex`; `match`/`regex` on an agent |
| `herdr_unwatch` | Stop a v1 in-process watch (the `(vigilado)` marks); v2 jobs stop with `monitor_stop` | `targets?` (all when omitted) | one line per target | an explicitly empty list |

Read-only tools (`herdr_status`, `herdr_read`, `herdr_watch`, `herdr_unwatch`) carry `readOnlyHint`; `herdr_close` carries `destructiveHint`. Each result also carries a `details` object with the ids and outcomes (e.g. `herdr_dispatch` → `{agent, taskId, paneId, tabId, workspaceId, keepOpen, initialBlocked, worktree?, setupNote?}`; `herdr_ask` → `{to, outcome, target, paneId, state, answer, echoFound?}`) for whoever reads them programmatically.

### `herdr_status({ scope?, lines? })`

One snapshot read, then one `agent.read` per listed agent (at most 20; beyond that `(+N agentes sin leer: … — usa scope)`). Without `scope`:

```
herdr 0.9.5 · 2 workspaces · 4 paneles · 3 agentes · foco w1:p1

workspace w1 "pi-herdr" (focused) · 1 tab · 2 paneles · working
  tab w1:t1 "1" (focused) · 2 paneles
    ● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"
      todo listo
      186 passed
    ○ w1:p2 (sin agente) ~/dev/pi-herdr
workspace w2 "nyx" · 1 tab · 2 paneles · idle
  tab w2:t1 "nyx" · 2 paneles
    ● beta pi w2:p1 idle ~/dev/nyx
      listo
    ● w2:p2 claude done ~/dev/nyx
      done
```

- States: `idle | working | blocked | done | unknown`. `done` = finished and not yet seen; it is not collapsed into `idle`.
- `lines: 0` = the tree only. A **working** agent is read through its visible screen (herdr refuses its history with `agent_not_idle`), marked `(agente working — pantalla visible)`.
- `scope` = workspace_id, tab_id, pane_id or agent name: that branch only, with the agent's details (`focused`, `interactive_ready`, `state_change_seq`, `state_labels`, session, terminal title).
- Marks: `(vigilado)` / `(vigilado, keep)` for the v1 in-process watch targets (a v2 `herdr_watch` job leaves no mark — its identity is the `monitor` `taskId`); `(abierto por esta sesión)` / `(run de esta sesión)` for bare panes `herdr_open` / `herdr_run` created.
- Unknown scope: `herdr-tools: herdr_status scope "x" — no existe; workspaces: …; tabs: …; agentes: …`.

### `herdr_read({ target, lines?, source? })`

`target` = agent name (`agent.read`) or pane_id (`pane.read`); `source` ∈ `visible | recent | recent_unwrapped | detection` (default `recent_unwrapped` = the agent's history; `visible` = its current screen). `lines` default 200, `0` returns an empty string. Always through `cleanAgentRead`: no box rules, statusline, spinners or padding of pi's TUI; the common indentation is removed (a code block keeps its relative indent). A working agent falls back to the visible screen behind the marker line, like `herdr_status`. An empty read is `(sin salida capturada)`.

Unknown target: `herdr-tools: herdr_read target "x" — no existe; agentes: alpha (w1:p1, pi, working), …; paneles sin agente: w1:p2`.

### `herdr_dispatch` — one call, one agent, one life

```
herdr_dispatch({ task: "…", taskRef?, name?, cwd?, topology?, kind?, keepOpen?,
                 worktree?, setupCommand?,
                 skills?, extensions?, contextFiles?, appendSystemPrompt?, tier?, model?, thinking? })
```

**What it does, in order** (each step only after the previous succeeded; everything validatable is validated **before** anything is created):

1. Validates (task, params, config, name, cwd, the pi flags resolved to paths, the worktree plan).
2. Reserves a task id `hd-<n>` (per session, never shared by two dispatches) and the agent name.
3. Creates the topology: `tab` (default; a new tab in **this session's workspace**), `pane` (split right of **this session's pane**) or `workspace` (new, label = name). With `worktree: true`, herdr opens a workspace of its own and `topology` is ignored (the response says so when one was asked for).
4. With a worktree: runs the setup in the root pane and waits for its sentinel.
5. `agent.start` (retried while the pane's shell is not up yet, ≤ 15 s), waits until herdr reports the agent `interactive_ready` (or `blocked`: a pi that starts blocked counts as ready for the prompt), then `agent.prompt` with the task.
6. Registers the dispatch (in memory and in the session) and returns.

```
Despachado responde-solo en w1:p3 (task hd-1 · tab w1:t2). Recibirás el resultado como evento; sigue con tu trabajo.
Despachado keep-test en w1:p3 (task hd-1 · tab w1:t2 · keepOpen). Recibirás el resultado como evento; sigue con tu trabajo. keepOpen: el pane queda abierto tras cada settle; ciérralo con herdr_close.
Despachado responde-solo en w3:p1 (task hd-1 · worktree /repo/../.hd-worktrees/responde-solo). responde-solo vive en el workspace w3 (worktree …, rama hd/responde-solo; la topology "pane" pedida se ignora con worktree). Setup OK (pnpm install --frozen-lockfile, 304 ms). Recibirás el resultado como evento; sigue con tu trabajo.
```

**The result is NOT in the response.** It arrives as a lifecycle event — `settled (idle|done)` with the agent's clean output, `blocked`, `gone` — that starts a turn of an idle orchestrator ([Lifecycle and events](#lifecycle-and-events)). Without `keepOpen` the tab/pane/workspace closes by itself on settle; with `keepOpen: true` it stays for more rounds (`herdr_send`) and every settle notifies.

**Params** (hierarchy **param > config > builtin**, config in [`herdr-tools.json`](#configuration-herdr-toolsjson)):

| Param | Default | Notes |
|---|---|---|
| `task` / `taskRef` | — | `task` = the task text. `taskRef` = path to a reusable task file (`~/…` expanded; relative to **your** cwd; [`docs/TASK-TEMPLATE.md`](docs/TASK-TEMPLATE.md) is the template). The file **is** the task; if both come, `task` is appended under `## Notas de esta vez`. Neither, or an unreadable/empty file → error, nothing created. |
| `name` | slug of the task | `^[a-z][a-z0-9_-]{0,31}$`. Slug = first 3 words of ≥ 3 chars without ES/EN stopwords, `t-` prefix if it starts with a digit; a collision with a live agent gets `-2`…`-99`. An explicit name that collides → error suggesting `-2`. |
| `cwd` | your cwd | must exist (herdr would silently fall back to `$HOME`). |
| `topology` | `tab` | `tab` needs `HERDR_WORKSPACE_ID`, `pane` needs `HERDR_PANE_ID`. |
| `kind` | `pi` | any herdr agent kind. With `kind ≠ pi` the pi flags (`skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`, `model`, `thinking`) are an error as params, and only reported when they come from the config. |
| `keepOpen` | `false` | `true` = the pane stays after each settle. |
| `worktree` | `false` | see [Worktree, setup, cleanup](#worktree-setup-and-conservative-cleanup). |
| `setupCommand` | `"auto"` with a worktree | idem. |
| `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`, `model`, `thinking` | see [pi flags](#pi-flags-of-the-child-skills-extensions-contextfiles-appendsystemprompt-tiermodelthinking) | pi only. |

**Rollback.** If the setup, `agent.start` or the initial prompt fails after something was created, the extension undoes it: the worktree is cleaned up conservatively first, then the tab/pane/workspace is closed, and the error names what happened to each (`herdr-tools: herdr_dispatch rollback (tab w1:t3) — <cause>; tab w1:t3 cerrado`). If the close fails too, **both** failures are named and the dispatch stays registered as live so `herdr_close` can finish the job — a tab left open silently is worse than a long message. A target that no longer exists (`tab_not_found` …) counts as closed. An initial prompt refused with `agent_blocked` is not a failure: the dispatch stays live, the response says `ATENCIÓN: el prompt inicial fue rechazado con agent_blocked — …` and the `blocked` event arrives like any other.

**Trailer.** A child pi that carries this extension (always, unless `extensions: true`) gets the task followed by:

```
---
[herdr] Orquestador: <your name, or "pane <id>">. Para preguntarle algo sin bloquear a un humano: herdr_ask({to: "<your name or pane>"}). Para informar sin esperar respuesta: herdr_send({to: "<your name or pane>"}).
```

so it can ask you (a question that needs a decision) or report, without a human relay. Without `HERDR_PANE_ID` there is nobody to answer to and no trailer is added.

#### pi flags of the child: `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier`/`model`/`thinking`

The child pi starts **clean** by default: `--no-skills --no-extensions -e <herdr state integration> -e <this extension> --no-context-files` — the task carries the context, and the child gets the herdr tools; each `-e` is injected only when its file exists (when present: `<agentDir>/extensions/herdr-agent-state.ts`, and this extension). Everything is validated and resolved to paths **before** anything is created.

| Param | `false` (default) | `true` | list / value |
|---|---|---|---|
| `skills` | `--no-skills` | pi's native discovery | `--no-skills --skill <path>…`; names resolve like pi does (`<agentDir>/skills`, `~/.agents/skills`), a missing one is an error listing the available |
| `extensions` | `--no-extensions` + the two injections above (never duplicated) | pi's native discovery, **nothing injected** (no herdr tools in the child, no trailer) | `--no-extensions -e <path>…`; names resolve from `<agentDir>/extensions`, installed `owner/repo` packages, `settings.json` `extensions[]`/`packages[]`, `builtin:<name>`, or a path |
| `contextFiles` | `--no-context-files` (no AGENTS.md at all, global or repo) | pi discovers AGENTS.md/CLAUDE.md natively | — |
| `appendSystemPrompt` | absent | — | text or path handed to `--append-system-prompt` (pi reads the file if it exists) |
| `tier` | — | — | `frontier` = `--thinking high`, `standard` = no flags, `fast` = `--thinking low` (builtin; overridable per tier in the config) |
| `model`, `thinking` | — | — | `provider/id` and `off…max`, explicit; they win over the tier field by field |

Flag order on the child's argv: skills → extensions → context → append → `--model X --thinking Y`.

#### Worktree, setup and conservative cleanup

`worktree: true` (the param or the config) makes herdr open the worktree **and a workspace around it** (`worktree.create`): branch `hd/<name>` from the repo's HEAD, checkout at `<repo>/../.hd-worktrees/<name>`, label = name. The agent lives in that workspace's root pane, `cwd` = the checkout. `cwd` must be inside a git repo; a leftover `<repo>/../.hd-worktrees/<name>` from an earlier dispatch is refused (delete it or use another `name`).

**`setupCommand`** — what the root pane runs **before** the agent starts, in the user's interactive shell of that pane (fish, bash, zsh…):

| Value | Runs |
|---|---|
| omitted / `"auto"` | detected by lockfile at the repo root, by priority: `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `bun.lock` / `bun.lockb` → `bun install`, `yarn.lock` → `yarn install --immutable`, `uv.lock` → `uv sync --locked`, `package-lock.json` → `npm ci`. No known lockfile → error before anything is created (it suggests `"none"` or a literal). |
| `"none"` | nothing (`Sin setup (setupCommand "none").` in the response) |
| any other text | the literal, typed as ONE line; only its **end** certifies the setup |

A literal must be one complete line: no line breaks, must not start with `#` (a comment — nothing would run and it would die in the 10-minute timeout), must not contain `;` (an earlier command could fail and still print OK — chain with `&&`; a trailing `;` is trimmed), must not end in `&`, `|`, `&&`, `||` or `\`. `npm ci && npm run build` is fine. `||` is accepted: `npm ci || true` yields OK by the semantics of your own command.

The typed line is `<cmd> && printf '__HERDR_SETUP_%s__\n' OK || printf '__HERDR_SETUP_%s__\n' FAIL` (the same precedence in POSIX sh, bash, zsh and fish); the wait matches the anchored regex `^__HERDR_SETUP_(OK|FAIL)__\s*$` over the pane's recent output (10 min max), and the **last** sentinel of the pane decides. The response carries `Setup OK (<cmd>, <duration>)`, with `; <duration> esperando otro setup` when it waited in the queue: setups of concurrent dispatches run **one after another** (one queue per process; a failure never reaches the next one). A FAIL or a timeout rolls the dispatch back and the error ends with the pane's output (`herdr-tools: herdr_dispatch setup "npm ci" — falló en el panel w3:p1 (__HERDR_SETUP_FAIL__); worktree … conservado: …; workspace w3 cerrado; salida del panel: …`).

> Environments created by the setup (`.venv/`, `node_modules/`, …) must be in the repo's `.gitignore`: anything the setup leaves untracked makes the checkout **dirty**, and the cleanup keeps the worktree (see below) on every settle ([#31](https://github.com/kcurtet/pi-herdr/issues/31)).

**Cleanup** (when the dispatch ends without `keepOpen`: settle, `gone`, `herdr_close`, shutdown at `quit`/`new`, or a resume that finds the agent gone) — never forced, never losing work:

1. `git -C <checkout> status --porcelain` (from this process, no shell) → dirty → **kept**: `worktree <dir> conservado: tiene cambios sin commitear (dirty: ?? a,  M b …) — revisalos a mano`.
2. `git -C <repo> branch --merged HEAD` → branch not merged → **kept**: `worktree <dir> conservado: la rama hd/<name> tiene commits sin fusionar en HEAD de <repo> — revísala a mano`.
3. Otherwise `worktree.remove {workspace_id}` (no `force`; it closes the workspace with the agent inside) and then `git -C <repo> branch -d -- hd/<name>` (never `-D`; if git refuses, the branch stays and the note says so) → `worktree <dir> y rama hd/<name> eliminados`.

What became of the worktree always travels as a note: in the `settled`/`gone` event, in the `herdr_close` line, or in the shutdown notice. When herdr no longer knows the workspace (closed by hand, herdr restarted) nothing removes the checkout: the note says so and gives the command to run by hand. A cleanup that throws is a `⚠` note, never a lost notification.

### `herdr_launch({ task?, taskRef?, name?, cwd?, worktree?, setupCommand?, topology?, kind?, timeout?, close?, label?, … })`

Starts an agent in herdr in one call and returns at once: nothing waits for it here, nothing is persisted (the session remembers it in memory, so `herdr_close` closes it by name without `force`; with a worktree it closes the workspace only — the checkout and the branch stay, `git worktree remove <path> && git branch -d <name>` when you are done with them). Shared params with `herdr_dispatch`; the task is optional (no task → the agent starts idle). Without a worktree: a new workspace labelled with the agent's name (default), or `label: <text>` for another label, or `topology: tab | pane`.

**The watcher (#92).** A launch with a task is followed by the extension itself: one 2 s timer asks `agent get` for each live launch of this session and, when the agent settles (`working → idle | done`), a message starts your turn with `SETTLED <estado> <nombre> <panel>` and its last clean lines (≤ 12). The same timer tells `BLOCKED` (it waits for a human — never resolved from here), `GONE` (closed or vanished) and `TIMEOUT` (with `timeout: 30s | 45m | 2h`, a clock while it works — nothing is closed, the agent stays; a settle after it is still told). v1's anti-blip stays: an idle read right after `working` is read again before it counts. With `close: true` a clean settle closes what was launched (`CLOSED <topology> <id>` in the notice) — never on BLOCKED, GONE or TIMEOUT, those are yours to close. `herdr_delegate` items are not watched here: their settle is their job's (pi-monitor). Nothing runs before the first prompted launch, and nothing survives the session.

**Rollback (without a worktree).** When `agent.start` or the initial prompt fails after the workspace / tab / pane was created, the launch closes it and the error names what became of it (`herdr_launch rollback (workspace w3 · pi) — <cause>; workspace w3 · pi cerrado`); if the close fails too, both failures are named and the record stays live so `herdr_close` can finish the job. A creation herdr ran but answered malformed (no id for what was asked, #69) is the odd case: an id the reply did carry closes it (`… cerrado`), and without one the record stays live, unlocated and with the error in its note — `herdr_close` then closes the workspace, or the tab of this session's workspace, that carries its label (a label on any other kind authorizes nothing), or says to look it up by hand and close it by id with `force: true` (`… NO cerrado: la respuesta no trajo su id y puede seguir en herdr — sigue siendo de esta sesión; ciérralo con herdr_close`; for a pane, which carries no label, `ciérralo a mano: herdr_status + herdr_close con force:true por su id`). That close by id ends the record with what it closed, and so does `herdr_close` with `force: true` on its name when nothing carries it — the name is free again.

**Worktree (default inside a git repo).** When `cwd` is inside a git repository (detected with `git rev-parse --show-toplevel`, before anything is created) the agent works in a worktree of its own, inside a herdr workspace of its own:

| | |
|---|---|
| branch = directory = label = agent name | `<name>` (the task's slug, `pi` without a task, or `name`; no `hd/` prefix). An existing branch **or** directory counts like a live agent: the next free `-2…-99` is taken for all four together. |
| path | `~/.local/share/herdr/worktrees/<repo>/<name>` — `<repo>` is the **main checkout's** directory name (`git rev-parse --git-common-dir`, so a launch from a linked worktree of `pi-herdr/` lands under `pi-herdr/`, not under that worktree's name) |
| base | the repository's `origin/HEAD` (`git symbolic-ref refs/remotes/origin/HEAD`), else `main` |
| `topology` | does not apply: the worktree's pane lives in its own workspace (the result says so) |
| `--trust-repository` | is always passed, because the repository is your own `cwd` — never as a retry |
| `worktree: false` | a normal launch in `cwd` with `topology` (default `workspace`) |
| `worktree: true` outside a repo | validation error, nothing created; without the flag outside a repo → a normal launch, with a `note` in the result |

**Setup before the agent.** `setupCommand` is one line typed into the worktree's pane (through the `herdr_run` path: the command's final line decides) **before** `agent.start`. Absent or `"auto"` → detected by the lockfile: `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `bun.lock`/`bun.lockb` → `bun install`, `yarn.lock` → `yarn install --immutable`, `uv.lock` → `uv sync --locked`, `package-lock.json` → `npm ci`; no known lockfile → nothing (the result's `setup` says `none`). `"none"` → nothing. An empty string → a validation error. Not allowed in a literal: `;` (an earlier command could fail and still print OK), a leading `#` (a comment: nothing would run), line breaks, a trailing connector. Cap: 10 minutes.

A failed setup (FAIL, the 10-min cap, the pane gone) undoes everything — `worktree.remove` **with `force: true`** (the only place the launch forces: the pane may have left half an install behind; a dirty checkout would otherwise answer `dirty_worktree_requires_force`), then `git branch -d <name>` (refused when unmerged → `rama <name> conservada: <git's reason>`), the launch record — and **the agent is never started**: `herdr_launch rollback (workspace <id> · <name>) — herdr_launch setup "<cmd>" — <why>; <the END of the pane's output, ≤ 2000 chars>; worktree <name> eliminado (rama <name> eliminada), workspace <id> · <name> cerrado`. A pane that vanishes while the setup runs is one of these failures: the step fails as `herdr pane.wait_for_output: pane_not_found — …` (or, before the line is typed, `herdr_run pane "<id>" — no existe`) and the same undo follows. If the undo itself fails the error ends with the by-hand commands (`herdr worktree remove --force --workspace <id>` … `y git branch -d <name>`) and the record stays, so `herdr_close` still knows the launch (it never touches a checkout); a workspace herdr no longer knows (`workspace_not_found` on `worktree.remove`) counts as closed instead: the branch is deleted, the record closed, and the error notes «el checkout puede seguir: `git worktree remove --force <path>`». A failed `worktree.create` creates nothing: herdr's error travels as it came. When the agent fails to **start** after a good setup the same undo runs, but without `force`: the agent may already have written to the checkout, and a checkout the setup left dirty is refused — the error carries the by-hand commands.

The result carries `cwd` (the worktree path), `branch`, `setup` and `note`; the agent's `cwd` is the worktree.

Verified live on herdr 0.9.5 (Lynx, #59): `worktree.create {cwd, branch, base, path, label, focus:false, trust_repository:true}` answered `worktree_created`; the worktree at the convention path on branch `<name>` from `main`; `npm ci` ran in the worktree's pane before the agent started; the agent's cwd was the worktree. Not verified live: the rollback path (setup failure, cap) and the `-2` suffix on an existing branch — covered by the fake only.
### `herdr_agent({ preset, task?, taskRef?, cwd?, name?, worktree?, timeout? })` — launch by preset (D26, #93)

The same launch as `herdr_launch`, with the argument object built from a **preset** instead of spelled out field by field. A preset exists to cut context, not to restrict (D26b): no preset is read-only and none restricts tools — each lists only what its layer needs (fewer extensions, fewer skills, a short system prompt), so the child's context starts smaller than the orchestrator's. `preset` is the only required field; what the call passes on top (`worktree`, `timeout`) wins over the preset's default, and `task` / `taskRef` / `cwd` / `name` mean what they mean in `herdr_launch`. Without a task the agent starts idle.

Five ship with the extension (`presets/*.json`; the defaults the ruling of #93 fixed):

| preset | extensions | skills | worktree | topology · label | prompt |
|---|---|---|---|---|---|
| `master` | `pi-herdr`, `pi-monitor` | `to-spec`, `to-tickets`, `writing-for-agents` | false | workspace · `$project` | talks to the user, turns requests into specs and tickets, delegates the rest |
| `orchestrator` | `pi-herdr`, `pi-monitor` | `writing-for-agents`, `code-review`, `finishing-a-development-branch` | false | workspace · `$project` | investigates, writes the errands, delegates, reviews, merges — the workers write the code |
| `worker` | `pi-herdr` | — | **true** | workspace · — | executes the errand as written, in its worktree; answers `herdr_ask`, informs with `herdr_send` |
| `reviewer` | `pi-herdr` | `code-review` | false | workspace · — | bugs and risks with file:line, nothing else |
| `scratch` | **true** (everything installed) | **true** | false | tab (this session's workspace) · — | none: «ábreme un pi aquí para hablar» |

- **The user's file, read on every call** (no reload): `~/.pi/agent/herdr-tools/presets.json`, an object of presets by name. An entry with a shipped name replaces it whole; a new name joins the list. The same schema as the shipped files: `description`, `extensions` (`true` = inherit everything, a list = only those, `[]` = none), `skills` (likewise), `contextFiles`, `model?`, `thinking?`, `appendSystemPrompt?`, `worktree`, `topology`, `label?` (`"$project"` = the basename of the agent's `cwd`), `timeout?` (`30s`, `45m`, `2h`). A malformed file is an error naming the file and the path inside (`…/presets.json: reviewer.skills — debe ser true (heredar) o una lista de nombres (recibido "code-review")`), never a fallback to the shipped value.
- **Unknown preset**: `herdr_agent preset "boss" — desconocido; disponibles:` followed by one line per preset, `name — description` (the shipped ones first, then the user's) — nothing created, nothing asked of herdr. A user preset that omits `topology` gets a workspace of its own (D24).
- **The result is `herdr_launch`'s**: the ids, `blocked`, `note`, the rollback on failure, and the launch record this session keeps, so `herdr_close` closes it by name without `force`.

### `herdr_delegate` — one-shot delegation, in a batch (spec D3/D4, #60; keep rounds and clock, #61)

```
herdr_delegate({ tasks: [ { task | taskRef, name?, cwd?, topology?, tier?, kind?, skills?,
                           extensions?, contextFiles?, appendSystemPrompt?, model?, thinking?, worktree?, setupCommand?, keep?, timeoutMinutes? }, … ],
                 …any launch param as the default of every item, keep?, timeoutMinutes? })
```

A one-shot errand is a dispatch whose final output is all you want, not a live agent. Per item it does what `herdr_launch` does **without sending anything** (agent.start, registry, never `agent.prompt`) and starts a **pi-monitor job** through the `monitor` tool — a nested call from inside the tool, through pi's own validation and hooks — which is the only one that submits the task (D3): `herdr agent prompt <name> <text> --wait --until idle --until done --until blocked` in the background, with its watchdog and its own clock. When the agent settles the job prints a short protocol and closes what was launched:

```
SETTLED <idle|done> <name> <pane> <tab> <completion_seq>
<up to 10 clean lines of the agent: the last ones, without rules, statusline, prompt or blank lines, 500 characters each>
CLOSED <tab | pane>
```

The other endings: `BLOCKED <name> <pane> <tab>` (two cases, the tab stays): the prompt was not sent because the agent was already waiting for a human, or it went blocked mid-turn (a tool approval) — nothing is read, its turn is intact; `STALLED …` (not `working` within 5 s; the tab stays), `TIMEOUT …` (the prompt's own `--timeout`, or the job's clock below; both end the same way since #61: the agent's last lines, if it had emitted any, then what was launched is closed — before, the prompt's timeout was a bare `TIMEOUT` and nothing closed; exit 4), `GONE …` (the agent disappeared while the job waited; exit 3), `REJECTED <name> … — <herdr code>` (exit 4; on a worktree child the end step runs first — the cleanup rule, then the close — the prompt was never typed, nothing of value exists), except `agent_busy`: the agent is alive and working (someone typed in its pane in the second before the job's prompt) → `REJECTED <name> … — agent_busy: the agent is working; tab kept`, no end step, like `BLOCKED`. `BLOCKED` and `STALLED` keep a worktree too: no cleanup call, no line — the human decides. The job ends on all of them; on SETTLED it also closes: `herdr pane close <pane>` for a pane launch (it is a split of the orchestrator's own tab), `herdr tab close <tab>` for a tab or workspace. If herdr refuses the close: `TAB-CLOSE-FAILED <id> — herdr refused the close: <herdr's first answer line>` (exit 1): close it with `herdr_close`.

- **The worktree cleanup rule (#64, spec D7)**: an item with `worktree: true` (or inside a git repo, #59's default) works in a worktree the launch creates, with its own `setupCommand` (`auto` by lockfile, `none`, or a literal) — per item, or as the batch's default. At the end step (a one-shot settle, `TIMEOUT`, or `REJECTED` with a code other than `agent_busy`), **before** the close, the job looks at the checkout, read-only, and removes it only when it has no uncommitted changes (untracked files count) **and** its branch is merged into its base (the branch it was created from): `herdr worktree remove --workspace <workspaceId>`, never forced → `WORKTREE_REMOVED <path> (branch <name> deleted)`, then `CLOSED <tabId>` (the removal closed the workspace). The branch is the job's to delete, right after the removal, with `git branch -d <name>` (never `-D`: a leftover branch is a collision for the next launch of the same name); when git refuses, the same line says `(branch <name> kept: <git's first line>)` and the exit code does not change. Anything else → `WORKTREE_KEPT <path> <reason>` (`dirty` | `unmerged` | `git: <first stderr line>` | `herdr: <code>` — the error code from herdr's stderr JSON), the checkout stays on disk and its workspace stays open for a human — herdr closes a workspace with its last tab, so a plain tab in the checkout takes the agent's place before its tab is closed (`CLOSED <tabId>`); when that spare tab cannot be created, the line `workspace <ws> may have closed (its spare tab was not created)` follows the `WORKTREE_KEPT` line. The worktree is recognised as «ours» by its path alone (the launch's convention, `~/.local/share/herdr/worktrees/<repo>/<name>`), never by a record: another cwd gets no cleanup step at all. One thing to know about that `branch -d` (checked live): herdr's `worktree create` makes the branch from the **local** default branch (`branch: Created from main`) with **no upstream**, so git compares it with the checkout's HEAD — when the base is not the repo's checked-out branch, a branch fully merged into its base can still be kept as «not fully merged», and the line says so.

- **`keep: true` — the rounds (#61)**: after a settle the job does not close: it prints `KEPT <tab | pane>` instead of `CLOSED` and stays for the next turn — `herdr agent wait <name> --until working --until blocked` (the turn started; no notice for it), then `--until idle --until done --until blocked` (its settle: `SETTLED`, the lines, `KEPT` again), round after round. You send the next turn with `herdr_send` and end it with `herdr_close`; the job ends by itself only on `GONE` (the agent vanished while a round waited), the clock, or a blocked child. The keep job runs **without `notifyOn`**: every protocol and read line is an event — the protocol line one of its own (the job pauses after it), the lines after it batched — round after round. The agent is never closed on a settle; only the clock (TIMEOUT) closes it.
- **`timeoutMinutes` — the job's clock (#61)**: a number of minutes (any positive value; the seconds are rounded up), the job's own deadline and never pi-monitor's `timeout_ms`. When it runs out while the job waits — on the prompt or on a keep round — the `herdr` child is killed and the end step prints `TIMEOUT <name> <pane> <tab>`, the agent's last lines and `CLOSED` (exit 4). A blocked child does not pause it. Absent: no clock, the job waits as long as pi-monitor's ttl allows (7 days). Both params are a top-level default of the batch and a per-item override, like the launch params, and belong to the job: the launch never sees them.
- **The gone watchdog (#61)**: while a `herdr` child of the job waits, the job polls `herdr agent get <name>` every 2 s; `agent_not_found` kills the child and the job ends with `GONE` (exit 3). Only that answer counts — a herdr that cannot be run is not a gone agent (the job fails loudly, exit 4). The end step is single-shot: the clock, the prompt's own timeout and the watchdog can race to it and it runs once. `monitor_stop` signals the whole process group: the job and its `herdr` child die together, nothing leaks — and the tab and the agent stay: `herdr_close` ends it.

- **What the call returns**: one entry per item, in order — `{ index, name, paneId, tabId, workspaceId, cwd, taskId }` or `{ index, error }` — and a text `N de M encargos en marcha (…)`. Each job's notice does **not** come in the call: it arrives as a pi-monitor message when the job ends and triggers your turn (R-60e). The job runs **without `notifyOn` and without `untilExit`** (#86): every protocol and read line is an event, batched by pi-monitor at 2 s, and the final notice carries the last 15 lines the watch saw, delivered or not — a long settle keeps the reply's tail and `CLOSED` in it (pi-monitor ≥ aa0f9d5; an older one shows the first 15 events instead). Each protocol line (`SETTLED`, `TIMEOUT`, …) arrives as an event of its own — the job pauses 2.5 s after printing it, past the 2 s batch — and the final notice carries the last 15 lines: with a long reply, its head is in the job's log (`herdr_read`), not in a notice. Until then the agents show in `herdr_status` as launched by this session; `monitor_list` lists the jobs (`taskId`).
- **In order, one at a time, each on its own** (R-60c): a failed item is undone alone — `herdr_launch`'s rollback (closes its workspace, drops the record) — and the next one runs; its entry carries the `error`. An item without `task` nor `taskRef` is that item's `error`, not the batch's. Same for a task over 100 KiB once encoded for the job's command (backslashes doubled, newlines as `\n`; `taskRef` content included): it travels inside that command, and a larger one would die with E2BIG (Linux's MAX_ARG_STRLEN, 128 KiB) after the agent was launched.
- `name` is per item only (not a default of the batch: it could only collide). A task that starts with `-` reaches herdr as the text (`herdr agent prompt` takes it; `--` is not accepted).
- **Without pi-monitor nothing is launched** (R-60a): every entry carries the install line (`pi install git:github.com/kcurtet/pi-monitor`, then `/reload` or restart pi) and the pure-CLI recipe: `herdr_launch` **with** the task, `herdr agent wait <name>` until it settles, `herdr_read`, `herdr_close`.
- The task travels inside the job's command encoded for `printf '%b'` (backslashes doubled, newlines as `\n`), plus the same `[herdr] Orquestador: …` trailer `herdr_launch` adds: the child knows whom to ask (`herdr_ask`) without blocking anyone.
- Why the agent's lines are read with a window of `3·lines + 20` lines and not `lines`: the snapshot queue of `herdr agent read` is the TUI's chrome (rules, prompt with the cwd, statusline, timeline) and the agent's reply sits above; seen live in #60's first verification.

### `herdr_open({ cwd?, label?, topology?, direction? })`

Opens an **empty** workspace, tab or pane without stealing the focus. `tab` (default) in this session's workspace; `pane` = split of this session's pane, `direction` `right` (default) or `down`; `workspace` = new. `cwd` defaults to your cwd and must exist; `label` defaults to the basename of `cwd` (panes carry no label).

```
Abierto tab w1:t2 "nyx" (pane w1:p3, workspace w1), sin foco, cwd /tmp/nyx. Está vacío (sin agente): ejecuta en él con herdr_run({pane:"w1:p3"}) o envía teclas con herdr_keys. Ciérralo con herdr_close.
```

What it opens is registered as **this session's**: `herdr_close` closes it without `force`.

### `herdr_run({ command, pane?, cwd?, waitOutput?, keep? })`

Types `command` + `enter` in a pane. Without `pane` it opens its own pane (split right of this session's pane, `cwd` defaults to yours) and closes it when the call is over, unless `keep: true`; a given `pane` must exist and is never closed. Your own pane is refused (it is a pi: the command would be a prompt to yourself).

- Without `waitOutput`: fire-and-forget — `Ejecutado en w1:p3: npm test (fire-and-forget; usa waitOutput si necesitas su salida).` (an own pane stays open: close it with `herdr_close`).
- With `waitOutput` — exactly one of `match` (substring) or `regex` (Rust regex, anywhere-match on a line); `timeoutMs` default 600000 = 10 min, also the max; `lines` default 40, min 1:

```
Ejecutado en w1:p3: npm test
Coincidió en 7 ms (substring "3 passed"): 3 passed

$ npm test
RUN v3.0
✓ tests/a.test.ts
3 passed

(pane propio w1:p3 cerrado)
```

When nothing matches before `timeoutMs`, herdr answers the error `timeout` and the tool turns it into a result, not a throw: `… TIMEOUT tras 1500 ms esperando substring "never appears" — salida hasta ese momento:` followed by the pane's output (the command may still be running).

In a pane that has just opened, the shell's own greeting (a banner, the last login line…) is part of the recent output the `lines` come from: raise `lines`, or anchor what you wait for.

**Gotcha (verified live):** the typed command line (`❯ echo FIN`) is part of the pane's recent output — a `match` that appears in the command itself matches at once. Use an anchored regex (`^FIN$`) or a text that is not in the command.

### `herdr_keys({ target, keys: string[] })`

Key presses to a pane (by pane_id: `pane.send_keys`) or to an agent (by name: `agent.send_keys`). `keys` is an array; the grammar is herdr's, validated here first:

- names: `enter`, `return`, `esc`, `escape`, `tab`, `backspace`, `bs`, `space`, `up`, `down`, `left`, `right`, `minus`, `plus`, `comma`, `period`, `semicolon`, `slash`, `backslash`, `quote`, `f1`…`f99`;
- one character: `h`, `7`, `+`, `ñ`;
- `mod+…+base` with `ctrl|control|shift|alt|super|meta|cmd`: `ctrl+c`, `shift+tab`, `alt+x`; `C-c` = `ctrl+c`;
- **no hyphens**: `ctrl-c` is invalid, it is `ctrl+c`; `home`, `end`, `insert`, `delete`, `pageup` do not exist; raw text is not a key (use `herdr_run`).

`Teclas enviadas a w2:p1: ctrl+c, up, enter`. Your own pane is refused; an unknown target lists what exists.

### `herdr_close({ targets: string[], force? })`

Closes, by name, id or label, **what this session created**: dispatched agents (their worktree is cleaned up first — the line carries its notes), `herdr_open`'s panes/tabs/workspaces, the kept panes of `herdr_run`. One line per target, idempotent, never throws for one target:

```
keep-test cerrado (tab w1:t2)
keep-test ya estaba cerrado
w1:p3 cerrado (pane w1:p3)
w1:p1 NO cerrado — no lo creó esta sesión (pane w1:p1) y hay vivo ahí: alpha (w1:p1, pi, working); usa force:true para cerrarlo igual
nyx NO cerrado — no lo creó esta sesión (workspace w2 "nyx") y hay vivo ahí: beta (w2:p1, pi, idle), w2:p2 (claude, done, sin nombre); usa force:true para cerrarlo igual
w1:p2 NO cerrado — es tu propio panel: no te cierres a ti mismo
w1:t1 NO cerrado — contiene tu propio panel (w1:p2): cierra los demás pane_ids uno a uno
nobody no existe — workspaces: w1 "pi-herdr"…; tabs: …; paneles sin agente: …; agentes: …
```

Anything this session did **not** create (opened by hand, by another pi, another session's dispatch) needs `force: true`; without it nothing of theirs is closed and the response says what lives there. A blocked dispatched agent can be closed this way. Your own pane is never closed, not even with `force`. After a resume, panes opened before it are no longer "ours": closing them takes `force`.

### `herdr_layout({ action, pane?, tab?, workspace?, newTab?, targetPane?, direction?, ratio?, amount?, mode?, label?, cwd? })`

One **action** per call over the ids exactly as `herdr_status` prints them — pane (`w6V:p2`), tab (`w6V:t2`), workspace (`w6V`) — or an **agent name wherever a pane is expected**. One herdr command per action; the answer is one line with the ids **as they are now** (a move between workspaces renumbers the pane: the line says the new id and `antes` the old one). Nothing here closes, restarts or interrupts a process — to close, `herdr_close`; the only exception is what herdr does by itself when a move empties a tab, and the line reports it (`tab w5Q:t3V cerrado (quedó vacío)`). The zoom focuses its pane: that is how herdr works, nothing else takes the focus.

| `action` | Takes | Answer (verbatim) |
|---|---|---|
| `move` | `pane` + `tab` — it enters that tab as a split: `direction` `right` (default) / `down`, `targetPane` to anchor it beside one pane of that tab, `ratio` 0..1; **or** `pane` + `newTab: true` (+ `workspace`, `label`) | `pane w6V:p3 movido a tab w6V:t1 debajo de w6V:p1 (0.3)` · `pane w6V:p2 movido a tab nueva w6V:t2 "2" (workspace w6V)` |
| `swap` | `pane` + `direction` (the neighbour that way: `left|right|up|down`), **or** `pane` + `targetPane` (the explicit pair) | `pane w6V:p1 intercambiado con w6V:p3` |
| `resize` | `pane` + `direction` (any), `amount?` | `pane w6V:p1 redimensionado hacia up (0.1)` |
| `zoom` | `pane`, `mode?` `toggle` (default) / `on` / `off` | `pane w6V:p1 zoom on` · `pane w6V:p1 zoom off` |
| `split` | `pane`, `direction?` (right), `ratio?`, `cwd?` (the split pane's) | `pane w6V:p2 creado a la derecha de w6V:p1 (0.4) en tab w6V:t1, sin foco` |
| `rename` | exactly one of `pane`, `tab`, `workspace`, + `label` | `tab w6V:t2 renombrado "second"` |
| `focus` | exactly one of `pane`, `tab`, `workspace` | `foco en workspace w6V` |

What herdr refuses **without** an error is a result, not a throw: `pane w6V:p3 no movido (same_tab)`, `pane w6V:p1 sin cambio (unchanged)`. An id of the wrong kind, or one that does not exist, is the server's reason, the id that was sent, plus the valid ids of the kind that was expected — nothing is decided locally (lists reduced here):

```
herdr-tools: herdr_layout — pane.move: pane_not_found — pane w6V:t1: source pane not found; paneles válidos: w6V:p1, w6V:p2, w6V:p3; agentes: t57-probe (w6V:p2), …
herdr-tools: herdr_layout — pane.move: workspace_not_found — workspace w9Z: workspace w9Z not found; workspaces válidos: w5Q "pi-herdr", w6V "t57-scratch"
```

Verified live on herdr 0.9.5: a move to a tab always splits inside it (right unless told otherwise, beside `targetPane` when given); a cross-workspace move renumbers the pane; a tab left empty by a move is closed by herdr and the line says so; a zoom `toggle` on a tab with a single pane is **not** an error — herdr answers `changed: true` with the pane simply focused and unzoomed, and the line reads `pane w6V:p1 zoom off · foco en el pane`. The behaviour on a **blocked** agent (every action works on its pane, nothing closes, stops or interrupts) is proven by the fake-server tests only: pi never reports `blocked`, so it was not verified live. See [Organizing herdr](#organizing-herdr).

### `herdr_watch({ agent | pane, keep?, match? | regex?, lines? })` / `herdr_unwatch({ targets? })`

A non-blocking subscription on **one** agent or **one** pane, delivered by pi-monitor's job notifier (the `monitor` tool — `pi install git:github.com/kcurtet/pi-monitor`): the call returns at once with the job's `taskId`, and the notice arrives as a message that triggers your turn. Nothing is ever killed, closed or interrupted; the job has no timeout — it ends with `monitor_stop <taskId>` or its 7-day TTL.

- `agent` (name or pane id as `herdr_status` prints them), one shot: already `idle|done|blocked` → `IDLE <name> <state>` at once (a settle is never fabricated); `working` → `SETTLED <state> <name> <pane> <completion_seq>` + its last clean lines when it settles (`blocked` counts as a settle; its last field is `-` when herdr gives no `completion_seq`, as with `blocked`: `SETTLED blocked <name> <pane> -`). With `keep: true` it waits for the next turn whatever the state and notifies on **every** settle.
- `pane` (a pane with a shell, agent or not — for an agent pane prefer `agent`), the default predicate «its command ended»: polls `pane process-info` every 2 s until the shell is the foreground again → `DONE <pane>` + the last clean lines; already at the prompt → `IDLE <pane>` at once; with `keep: true`, after each `DONE` it waits again. **Known limit**: a command that never forks (a builtin loop, `source`, `read`) keeps the shell in the foreground — it reads as `IDLE`/`DONE` while it runs; use `match`/`regex` for those.
- `match` / `regex` (pane only, mutually exclusive, no `keep`): `pane wait-output` with `herdr_run`'s `waitOutput` semantics (the typed command line is output too — anchor with `^…$`) → `MATCH <pane> <line>` + the last lines. For another line, call again.
- `lines` (default 10, max 12): the clean lines the notice carries after the protocol line (the notice budget).
- Exactly one target per call. **A target that does not exist at call time is refused at once** with what exists (agents and bare panes) and nothing is started; `GONE` is only for a target that vanishes after the job started. Your own pane is refused.
- **`keep` with `match`/`regex` is refused**: «`keep` es para el predicado "command ended"; para `match`/`regex`, llama sin `keep` y vuelve a llamar cuando quieras otra línea» — `wait-output` has no cursor, a second wait would match the same line again.
- Without pi-monitor loaded nothing is started: one line with the install line and the pure-CLI recipe (`herdr agent wait <name> --until idle --until done --until blocked`, then `herdr_read`; for a pane, `herdr pane process-info --pane <id>` polled until the foreground is the shell, or `herdr pane wait-output <id> --match <text>`).
- Result: `Vigilando a beta (w2:p1) — job mon-3. …`; `details` = `{ taskId, description, logs, target, paneId, name?, keep }` (the `monitor` job's identity and log files).

`herdr_unwatch` is the remnant of the v1 in-process watch (the one `herdr_status` marks `(vigilado)`): by name or pane_id, or all when `targets` is omitted. A v2 job is stopped with `monitor_stop <taskId>`. It closes nothing.

## Lifecycle and events

A dispatch is watched from the moment it is registered. **No decision is ever taken on an event's payload**: each line herdr pushes is only a signal that the snapshot may be stale (50 ms debounce, one read at a time; another signal during a read asks for one more). The snapshot is diffed against the last status seen per pane, and only then does something happen:

| Transition | Effect for a dispatch | Effect for a watch |
|---|---|---|
| `working` | confirms the start; **no settle is accepted before a `working` was seen** (the idle between `agent.start` and the first turn is not a settle) | — |
| `working → idle\|done` = **settle** | re-checked with `agent.get` first when the settle closes something (a dispatch without `keepOpen`), when a watch reports it or inside an `interrupt` grace; a `keepOpen`-only dispatch takes the snapshot's word (still working = blip, suppressed with zero effects); reads the agent's clean output; without `keepOpen`: worktree cleanup → close of the tab/pane/workspace → record closed; then emits `[name] settled (idle)` | same verification and output; emits `[label] settled (done)`; the watch ends unless `keep` |
| `blocked` | `[name] blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo.` **Never closes.** | `[label] blocked — …` followed by the agent's last lines |
| pane gone (closed by hand, herdr restarted) or its agent gone (pi exited) | worktree cleanup, record closed **without a close call**, `[name] gone — <pane cerrado \| agente ausente>. El despacho queda cerrado.` | `[label] gone — <reason>. La vigilancia termina.` |

```
[keep-uno] settled (idle)

<the agent's last clean lines, 200 by default>

(keepOpen: el pane queda abierto — para otra ronda usa herdr_send y recibirás otro settled; ciérralo con herdr_close)
```

The output of a settle is the agent's last clean turn, echo of the task included (200 lines by default; an empty read is `(sin captura de salida — léelo con herdr_read si sigue vivo)`). Notes travel with the event: the worktree's fate, a close that failed (`⚠ close de tab w1:t3 falló: … — el despacho sigue vivo: ciérralo con herdr_close`), `keepOpen`.

Lifecycle events are **the only messages that start a turn** of an idle orchestrator (`triggerTurn: true`, custom message type `herdr-dispatch`; the TUI labels each one with its type, e.g. a line `[herdr-dispatch]` above `[name] settled (done)`). Warnings (config problems, a subscription that could not be opened, a dispatch that could not be closed at shutdown, a queued message that was delivered) are shown without a turn (`herdr-tools-error` and siblings).

**Subscription.** One `events.subscribe` connection per session with the global kinds (`pane.created`, `pane.closed`, `pane.exited`, `tab.closed`, `workspace.closed`, `worktree.removed`) plus one `pane.agent_status_changed` per watched pane (herdr has no global status kind). The set is rebuilt whenever the watched panes change. A connection that dies is reopened with a bounded backoff (250 ms → 2 s); when the attempts are exhausted the feed stays quiet until the next successful tool call starts it over (no retry loop against a herdr that is down). A rejected handshake (a watched pane vanished meanwhile: herdr rejects the whole request) re-reads the snapshot first, then retries.

**Resume.** Every dispatch is an entry of the pi session (`herdr-dispatch` when it opens or moves, `herdr-dispatch-close` when it closes; never sent to the LLM). On `session_start` the registry is rebuilt from the branch, herdr is pinged, **reconciled** with one snapshot — a record whose agent is gone is closed (its worktree cleaned up exactly once), one found `done` settles now (you get the event you missed), any other is watched again — and then the subscription opens. A one-line notice summarises it (`herdr-tools: vigilancia re-armada para: …`). Sessions written by the previous extension are read the same way (`dispatch-record` / `dispatch-close` and their `herdr-` variants). If herdr is down at start, the records stay live and unwatched and the notice says so.

**Shutdown.** On `session_shutdown` with reason `quit` or `new` everything live is closed, idempotently, one failure never stopping the rest; what could not be closed and which worktrees were kept is reported (`herdr-tools: despachos que NO se cerraron en el shutdown — ciérralos a mano: …`, `herdr-tools: worktrees conservados al cerrar — …`). Those two notices are written to the session, but with pi 1.12.0 **they are not painted in the TUI before the runtime is torn down** (verified live, [#52](https://github.com/kcurtet/pi-herdr/issues/52)): after a `/quit`, look for a kept worktree on disk, not on the screen. On `reload`, `resume` and `fork` the dispatches stay live for the next start to reconcile. Watchers are released at every shutdown. Panes opened by `herdr_open`/`herdr_run` are not closed at shutdown.

## Organizing herdr

Layout is one tool, `herdr_layout`, over the ids `herdr_status` prints. Two recipes; each ends with the `herdr_status` that proves it (both run live on herdr 0.9.5, [#57](https://github.com/kcurtet/pi-herdr/issues/57) — the lines as herdr answered, the ids reduced to the recipe's own steps).

**Separate a workspace in two.** `w5Q` holds the agents of two concerns; the second one gets a workspace of its own. Open it empty and move each pane that belongs there; the pane the opening left stays, and the `herdr_status` that proves it says so:

1. `herdr_open({ topology: "workspace", cwd: "/tmp", label: "t57-scratch" })` → `Abierto workspace w6V "t57-scratch" (tab w6V:t1, pane w6V:p1), sin foco, cwd /tmp. …`
2. `herdr_layout({ action: "move", pane: "t57-probe", newTab: true, workspace: "w6V", label: "probe" })` — by name, from another workspace → `pane w6V:p2 movido a tab nueva w6V:t2 "probe" (workspace w6V) (antes w5Q:p4Q) · tab w5Q:t44 cerrado (quedó vacío)`. The process kept running: nothing was killed or restarted, only the pane id changed (the name did not).

```
herdr_status({ scope: "w6V" })
workspace w6V "t57-scratch" · 2 tabs · 2 paneles · done
  tab w6V:t1 "1" · 1 paneles
    ○ w6V:p1 (sin agente) /tmp (abierto por esta sesión)
  tab w6V:t2 "probe" · 1 paneles
    ● t57-probe pi w6V:p2 done ~/dev/.hd-worktrees/t57-layout
      …
      READY
```

`w6V:p1` is the pane `herdr_open` opened and nobody used, and it stays: a workspace this session opened is closed **whole** by its `herdr_close` (the record it keeps is the workspace, not its panes — refused while an agent lives in it), and a pane of it cannot be closed on its own. Pane-level closing of an opened workspace is not in the extension yet.

**Move an agent with its pane to another workspace.** The same move on its own, for one agent that has outgrown its workspace: `herdr_layout({ action: "move", pane: "t57-probe", newTab: true, workspace: "w6V", label: "probe" })` → the line above. Afterwards `herdr_status` shows the agent under the new workspace, and its name still resolves everywhere a pane is expected (`herdr_layout({ action: "rename", pane: "t57-probe", label: "probe-moved" })` → `pane w6V:p2 renombrado "probe-moved"`).

**Gotcha (verified live):** a **dispatched** agent moved this way is reported `gone — pane cerrado` by this session's lifecycle: the dispatch record follows the pane id herdr renumbered, and the feed takes its disappearance for the agent's. The agent is alive where the line said it went (`herdr_status` proves it), but it is no longer covered by the registry — closing it takes `herdr_close` with `force` on its new pane or workspace. For a dispatched agent **with a worktree** it is worse: the `gone` path runs the worktree cleanup before it marks the record closed (the `gone` path of the dispatch lifecycle, `cleanupWorktreeOf`; see #65), so the worktree the agent is still working in is cleaned under it. That is a lifecycle bug, not `herdr_layout`'s — the fix belongs to [#65](https://github.com/kcurtet/pi-herdr/issues/65); until it lands, do not move a worktree dispatch across workspaces this way.

## Messaging between agents: the honest contract

Both ends must be pi agents carrying this extension (a dispatched pi does by default). The bus is herdr itself: a message is **typed into the receiver's pane** (`agent.prompt`) with a frame that says who is talking, and the receiver's pi takes it as a new turn (idle/done) or as steering (working). Each pi knows its own pane through `HERDR_PANE_ID`; `herdr_status` lists everybody; the dispatch trailer tells a child who its orchestrator is. Any direction works: child → parent, siblings, parent → child. A receiver without a name is addressed by its pane_id.

```
[Mensaje de <name> <pane>] <text>                                   (an unnamed sender: [Mensaje de <pane>])
[Pregunta de <name> <pane> — responde brevemente ahora; tu respuesta se entrega a <name or pane>] <question>
```

**It is not RPC.** The answer is the other agent's last turn, approximated by its last clean lines after the echo of the question; it may include its reasoning, and the other agent decides what it does with a message. Timeouts only cut deadlocks.

### `herdr_send({ to, text, interrupt? })`

The receiver's state is **verified** (`agent.get`) before anything is typed:

| Receiver (verified) | What happens | Response |
|---|---|---|
| `idle` \| `done` | prompt now → a new turn | `Enviado a beta (w2:p1, idle): entregado — lo procesa como turno nuevo.` |
| `working` | prompt now → **steering**: processed when the tool call in course ends, inside that same turn (verified live: it **replaces** the instruction that turn was still holding) | `… entregado — entra como steering: …` |
| `blocked` or still launching (`launch_pending`, not `interactive_ready`) | nothing is typed (`agent.prompt` would answer `agent_blocked` / `agent_not_ready`): a **pi-monitor job** (the `taskId` is in the response) waits for the receiver's first `working` or its `idle|done` and types the message then (steering, or a new turn). Its notice on settle says `DELIVERED <receiver> <state>`, `REJECTED agent_blocked <receiver>` (it turned blocked before: nothing typed, not re-queued — you decide) or `GONE <receiver> <pane>` | `Enviado a beta (w2:p1, blocked): en cola — está blocked (…); el job mon-7 lo entrega en cuanto pase a working (steering) o idle|done (turno nuevo); …` |

The job is a shell built like `herdr_delegate`'s ([jobs](#herdr_delegate--one-shot-delegation-in-a-batch-spec-d3d4-60-keep-rounds-and-clock-61)): one `herdr` child at a time, quoted binaries, a single-shot end step, nothing leaked on `monitor_stop`; its builder and protocol constants live in `src/jobs/mailbox.ts`.

A receiver that nobody watches (not your dispatch, not a watch) gets the message but you get **no event** from it beyond the job's own notice. A receiver that vanished makes the job end with `GONE`.

**`interrupt: true`** only acts on a receiver **verified working**, and it is a job too: the message is left in its editor (no `enter`), then `esc` (abort of the tool call in course), a 5-second grace, the wait for its settle, and an `enter` only when the receiver is verified `idle|done` (never blocked, never your own pane) — verified live with pi 1.12.0 (ruling D-a of #40): the abort leaves the message **in the editor, unsent**, and that `enter` submits it as a **new turn**. The response is `… interrupt en curso (job mon-7) — …`; the job's notice says `INTERRUPTED <receiver> <state>` or `INTERRUPT_FAILED <receiver> — <step>` (when the message is still in its editor, it says so: an `enter` with `herdr_keys` sends it) — or `DELIVERED <receiver> <state>` when the receiver had already settled by the time the job ran (the tool's verification is stale by then: the job verifies again, and on `idle|done` the message goes as a new turn, no `esc`; on `blocked`, `INTERRUPT_FAILED`, nothing typed). An `esc` is never sent to an idle/done/blocked receiver (herdr would accept it and the receiver's pi would clear its editor): the message goes as any other and the response says the interrupt was ignored. Trade-off of the `enter`: text a human had typed in the receiver's editor goes with the message.

**Without pi-monitor** (no `monitor` tool in this pi): the immediate forms work exactly the same; `queued` and `interrupt` answer one line with the install command (`pi install git:github.com/kcurtet/pi-monitor`, then restart pi or `/reload`) and the recipe to run by hand — `herdr agent wait <pane> --until working --until idle --until done && herdr agent prompt <pane> <texto>` for a queued send; for an interrupt only the **continuation**, `herdr pane send-keys <pane> esc && sleep 5 && herdr agent wait <pane> --until idle --until done && herdr pane send-keys <pane> enter` (nothing is started): the message already went in as steering and no `esc` follows, so nothing is aborted and nothing stays in the editor — re-typing it would deliver it twice. (A manual interrupt from scratch, with no `herdr_send` before it, is the full sequence: `herdr pane send-text <pane> <texto> && herdr pane send-keys <pane> esc && sleep 5 && herdr agent wait <pane> --until idle --until done && herdr pane send-keys <pane> enter`.)

### `herdr_ask({ to, text, timeoutMs?, lines? })`

| Receiver (verified) | What happens |
|---|---|
| `blocked` already | **error at once**, no queue (nobody would answer): `herdr-tools: herdr_ask to "beta" — está blocked (…): no se pregunta ni se encola. Sus últimas líneas: …` |
| still launching | error: ask again in a few seconds |
| `idle` \| `done` | `agent.prompt` with a server-side wait (`until: idle, done, blocked`) |
| `working` | the question enters as steering (`agent.prompt` without wait) and `agent.wait` rides its settlement |

Then one `agent.get` (the authority) and a clean read: `answered` (`Respuesta de beta (w2:p1, done):` + the lines after the echo of the question), `blocked` (it got blocked while waiting: its last lines) or `timeout` (`<timeoutMs>` elapsed: its current state and last lines; the question stays in its turn) — none of the last two is an error. `timeoutMs` defaults to 120000, max 300000 (herdr's cap); `lines` defaults to 40, min 1. Two questions to the same receiver are **both accepted** (since #63 the one-in-flight guard is gone: the second enters as steering behind the first).

The echo of the question is looked for in the read and the answer is what comes after it. If the echo is not found, or there is nothing after it (seen live once: the read at `done` did not carry the answer yet), the text says so with a `⚠` instead of selling you an empty answer — it may be the previous turn; read again with `herdr_read` or ask again.

**What is not observable with pi on herdr 0.9.5 (ruling D-b):** a pi never reports `blocked` (its state manifest only has `working` rules), so the `blocked` paths of `herdr_send` (queued job) and `herdr_ask` (immediate error) are covered by the tests against the fake server and kept by contract (`agent_blocked` is what herdr answers); they cannot be exercised live. Other agent kinds may report `blocked`.

## Configuration: `herdr-tools.json`

Defaults of `herdr_dispatch` live in **`<agentDir>/extensions-config/herdr-tools.json`** (`agentDir` = pi's own config dir, `~/.pi/agent` today; `--agent-dir` / `PI_CODING_AGENT_DIR` aware). Flat JSON, every key optional; **param > config > builtin**. The file is read again on every dispatch and every `/herdr` (no cache: it is tiny and a dispatch takes seconds). An invalid value is dropped with a warning and the rest stands — a broken file can never break a dispatch; unknown keys are ignored with a warning. Warnings are shown once per session, without a turn.

| Key | Builtin | Values |
|---|---|---|
| `skills` | `false` | `true` \| `false` \| list of names/paths |
| `extensions` | `false` | `true` \| `false` \| list |
| `topology` | `tab` | `tab` \| `pane` \| `workspace` |
| `kind` | `pi` | any non-empty agent kind (completions offer `pi`, `claude`, `codex`, `gemini`, `cursor`) |
| `keepOpen` | `false` | boolean |
| `worktree` | `false` | boolean |
| `contextFiles` | `false` | boolean |
| `appendSystemPrompt` | absent | text or path |
| `tiers` | see below | `{ frontier|standard|fast: { model?, thinking? } }` — field-by-field override of the builtin |

```json
{
  "topology": "tab",
  "keepOpen": true,
  "tiers": { "frontier": { "model": "zai/glm-5.4" }, "fast": { "model": "zai/glm-5.3-flash", "thinking": "off" } }
}
```

Builtin tiers: `frontier` → `--thinking high`, `standard` → no flags, `fast` → `--thinking low`. **No model id lives in the code**: pi's catalogue has no capability order, so whoever configures decides (`tiers.<tier>.model`). `high` (not `xhigh`/`max`) is the builtin ceiling: pi only offers the higher levels when the model declares them.

Pi flags in the config with `kind ≠ pi` are not an error (reported): they are flags of the pi CLI.

### `/herdr`

```
/herdr                                   # every default with its origin (config | builtin), the tiers, the warnings, the file path
/herdr config topology pane              # set one key — affects the next dispatch
/herdr config skills a,b                 # lists: comma or space separated
/herdr config tiers.fast.model provider/id
/herdr config reset [key]                # back to builtin (everything, without a key: empties the file)
```

With argument completions (keys, then their values: `true|false`, the topologies, the kinds, the thinking levels, your skill and extension names). Keys are the eight above plus `tiers.<tier>.model` / `tiers.<tier>.thinking`; there is no `/herdr reset` alias. Setting or resetting one key never wipes unknown keys you keep on disk; a total reset does on purpose.

```
herdr-tools — defaults de herdr_dispatch (param de la tool > config > builtin):
  skills              false (builtin)
  extensions          false (builtin)
  topology            pane (config)
  kind                pi (builtin)
  keepOpen            false (builtin)
  worktree            false (builtin)
  contextFiles        false (builtin)
  appendSystemPrompt  (ausente) (builtin)
  tiers.frontier      model (ausente) (builtin) · thinking high (builtin)
  tiers.standard      model (ausente) (builtin) · thinking (ausente) (builtin)
  tiers.fast          model zai/glm-5.3-flash (config) · thinking low (builtin)

  fichero             <agentDir>/extensions-config/herdr-tools.json
…
```

### Migration from `pi-dispatch.json`

The previous extension (`pi-dispatch`) kept its defaults in `<agentDir>/extensions-config/pi-dispatch.json` (with a `defaults` wrapper). When `herdr-tools.json` does not exist and the legacy file does, it is read **once**: the valid keys (`skills`, `extensions`, `topology`, `kind`, `keepOpen`, `worktree`, `contextFiles`, `appendSystemPrompt`, `tiers`) move to the new file and the legacy is **renamed** `pi-dispatch.json.migrada` (kept for you, read by nothing again). `backend`, `board`, the dagr flags and anything else are discarded, each named in a warning. If both files exist the new one wins and the legacy is reported until you delete or rename it. A failed write keeps the legacy values for that read and leaves everything for the next one; a failed rename leaves a working new file and a legacy that keeps being reported.

## Without herdr

Outside a herdr pane (a pi in a plain terminal), or when the socket is unreachable or the protocol is not 22, the **tools are registered all the same** and every call fails with one clear error before any other validation:

```
herdr-tools: sin herdr (HERDR_ENV ausente)
herdr-tools: sin herdr (HERDR_SOCKET_PATH ausente)
herdr-tools: sin herdr (socket <socket path> inaccesible — ECONNREFUSED)
herdr-tools: sin herdr (protocolo 23 ≠ 22)
```

At `session_start` one visible notice says so, without a turn (custom type `herdr-tools-unavailable`):

```
herdr-tools: sin herdr (HERDR_ENV ausente) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error.
```

If the session had live dispatches they stay live and unwatched, and the notice names them (`… — ciérralos con herdr_close cuando herdr responda.`). When herdr comes back mid-session, the next successful tool call re-arms the subscription. `/herdr` works without herdr (it only reads and writes the file).

Inside herdr this cannot happen by accident: herdr puts `HERDR_ENV=1` (and the pane ids) into **every** pane it spawns, and the `env` argument of `tab.create` does not override them (verified live: a pane created with `env: {HERDR_ENV: ""}` still ran pi with `HERDR_ENV=1`; `workspace.create` was not probed). "Without herdr" means a pi started in a terminal that is not a herdr pane.

## Development

```bash
npm ci
npm test            # vitest, 21 files / 494 tests against a fake herdr, no real herdr; no pi except typecheck-pi.test.ts, which runs the real typecheck:pi (≈5 s) when an install exists and is skipped otherwise
npm run typecheck   # tsc --noEmit against the repo's own (older) pi types
npm run lint        # eslint, ONE rule: no-extra-semi (`;;` escapes tsc and has happened twice here)
npm run typecheck:pi # tsc against the REAL installed pi (see below) — what runs in herdr
```

**Typecheck against the real pi.** The worktree installs an older `@earendil-works/pi-coding-agent` (1.4.0); the extension runs on pi 1.12.0, whose API differs. `npm run typecheck:pi` (`scripts/typecheck-pi.mjs`) typechecks `index.ts`, `src/` and `tests/` against the installed pi: it takes the highest version under `~/.pi/agent/install/releases/<version>` (or `PI_INSTALL_DIR=<that directory>`), writes a temporary tsconfig that extends the repo's one and maps the pi packages through `paths` to the types entry each declares (`exports["."].types`, else `types`: `pi-coding-agent/dist/index.d.ts`, `typebox/build/index.d.mts`, …), and runs `tsc --noEmit` on it. It prints the install it used; the exit code is tsc's (2 when no install is found). Before closing a ticket it must exit 0.
There is no automated integration test against a real herdr: that verification is manual, per ticket, with the real binary (two pi at most, everything closed afterwards, `herdr agent list` clean).

### The fake herdr (`tests/fake-herdr.ts`)

`startFakeHerdr()` opens a unix socket in a temp directory and speaks the real wire protocol line by line (one JSON line per connection; `events.subscribe` answers `subscription_started` on the same connection and then pushes `{event, data}`). It keeps the **snapshot authoritative** and pushes events the way the real server does: a status change is both a snapshot update and a `pane_agent_status_changed` push. It records every request. Tests never talk to a real herdr.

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
fake.emitEvent("tab_closed", { … }); fake.dropSubscriptions(); fake.loseEvents();
```

**Adding a method to the fake.** For one test, `fake.on("<method>", (req) => ({ result: { type: "…", … } }) | { error: { code, message } })` — `req.params` is whatever arrived. For a method many tests need, add a default handler to `defaultHandlers()` in `tests/fake-herdr.ts` next to the others (`["agent.get", (req) => …]`), updating the snapshot when the real server would and pushing the event it would push (`push("pane_created", …)`). A method with no handler answers `{error:{code:"invalid_request", message:"unknown method \`<method>\`"}}`, like a real refusal — so an unscripted call fails loudly in the test that made it.

**Testing the glue.** `tests/index.test.ts` has `fakePi()`, a structural stand-in of the `ExtensionAPI` surface the extension uses (`registerTool`, `registerCommand`, `on`, `sendMessage`, `appendEntry`/`getBranch`): it records the tools, the sent messages and the session entries, and `emit("session_start" | "session_shutdown")` runs the handlers. The extension takes seams as its second argument: `extension(pi, { env, cwd, agentDir, selfExtension, transport, events })` — every test passes a temporary `agentDir` so the real user's config is never read.

**Test layout:** unit tests per module (`readclean` with the real TUI fixtures in `tests/fixtures/`, `tiers`, `config`, `piargs`, `setup`, `worktree`, `worktree-helpers` (the launch's pure git helpers against real git), `transport`, the lifecycle's pure diff) and intention tests against the fake (`dispatch`, `dispatch-worktree`, `open-run-keys`, `send-ask`, `watch`, `resume`, `launch`, `index`). Tests inject clocks and shorten the production waits through the `*WaitMs` / `*RetryMs` / `*Ms` seams of each module; a few poll with short `setTimeout`s.

### Limits of the code (kept on purpose, checked in review)

- **No `as any`** anywhere (`src/`, `index.ts`, `tests/`); the wire is `unknown` until proven (`isRecord`, `peek`).
- **No `console.`** in `src/` or `index.ts`: everything the user must see goes through `pi.sendMessage` (visible, without a turn); a thrown error inside a handler never reaches the user in pi 1.12, so handlers report instead of throwing.
- **No import of pi under `src/`**: `index.ts` is the only file that imports `@earendil-works/pi-coding-agent`; everything below is tested without pi.
- **No CLI, no `child_process`** except `src/lifecycle/git.ts` (`execFile("git", args)` without a shell, `GIT_TERMINAL_PROMPT=0`, 15 s timeout): herdr is only ever talked to over its socket.
- **One error format** (`src/errors.ts`), never swallowed: every failed close or cleanup is reported.
- TypeScript as pi loads it: explicit `.ts` extensions in imports, no parameter properties (Node's own type stripping refuses them).

## Architecture

```
index.ts                     the ONLY file that imports pi: TypeBox schemas + registerTool (11 tools),
                             /herdr command, session_start / session_shutdown, appendEntry, sendMessage
   │  calls
   ▼
src/intents/                 one module per tool — validate, then act, then render the text the model reads
   status · read · dispatch · open · run · keys · send · ask · close · watch · launch · agent (a preset → the launch's argument object)
   agent-start (start, readiness, prompt) · presets (the shipped and the user's presets, the schema)
   worktree (pure worktree helpers behind the `Git` interface: repo, branch, setup, sentinel)
   identity (who I am, frames, trailer) · receiver · names (slug) · task (task/taskRef) · format
   │  use
   ▼
src/lifecycle/               what happens over time
   lifecycle.ts   transitions → notifications / auto-close / queue (one engine for dispatches and watches)
   transitions.ts the pure diff (snapshot vs last status per pane)
   notify.ts      the texts of the notifications
   registry.ts    this session's dispatches (task ids hd-<n>, names)   persist.ts  …as session entries, and back
   start.ts       session_start: restore → ping → reconcile → subscribe
   watch.ts       watches (memory only)                 owned.ts     panes opened without an agent (memory only)
   launches.ts    this session's `herdr_launch` / `herdr_agent` records (memory only)
   queue.ts       messages waiting for a blocked/launching receiver
   setup.ts       the setup command and its sentinel, one queue per process
   worktree.ts    where the worktree lives, the conservative decision   git.ts  the only git runner
   │  use
   ▼
src/state/feed.ts            ONE subscription per session: every pushed line = "snapshot may be stale" (debounce,
                             serialized, bounded reconnect); the snapshot is the only authority
   │  uses
   ▼
src/client/                  the protocol, one wrapper per method: agent · pane · topology (tab/pane/workspace)
                             worktree · session (snapshot) · herdr.ts (the client: availability, ping gate, wire timeouts)
   │  uses
   ▼
src/transport/               socket.ts (one connection per request) · events.ts (the long-lived subscription)
                             ping.ts (protocol check) · resolve.ts (env → socket path, "sin herdr")

src/config.ts    herdr-tools.json + the pure half of /herdr      src/tiers.ts    frontier / standard / fast
src/piargs.ts    the child's argv (flags, names → paths)        src/herdr-types.ts  hand-written subset of the schema
src/errors.ts    the one error format                             src/readclean.ts     cleanAgentRead (TUI chrome out)
```

Dependency rule: **transport ← client ← state ← lifecycle / intents ← index.ts**; nothing below `index.ts` knows pi. A future MCP adapter would reuse everything under `src/`. The socket is only touched in `src/transport/`; the intents receive the `HerdrClient` interface (the tests inject the fake through the real socket).

What is NOT here (non-goals of v1): an MCP server, a herdr plugin (the reverse direction), a CLI fallback, a `local` backend, the dagr graph and the agent board of the previous extension. `docs/TASK-TEMPLATE.md` is the template of a dispatch's `taskRef`.

## Verified live on herdr 0.9.5 — what the code relies on

Facts the extension depends on, observed against the real server (they differ from what the schema or the docs suggest):

- **Readiness**: `agent.start` answers at once with `launch_pending: true`; the server clears it by itself (~3 s for pi) and then `agent.prompt` is accepted. Before that `agent.prompt` answers `agent_not_ready` and sends nothing, so the extension polls `agent.get` until `interactive_ready === true` (≤ 60 s) and never prompts a pending launch. `agent.wait` is not a readiness gate (it answered `idle` ~500 ms after the launch).
- `tab.create` / `pane.split` answer before the pane's shell is up; `agent.start` on such a pane answers `agent_pane_busy` (retried, ≤ 15 s).
- `agent.read` requires `source`; on a **working** agent its history is refused with `agent_not_idle` (the visible screen is read instead, behind a marker).
- `pane.wait_for_output` out of time answers the **error** `timeout` (no result without `matched_line`); a `glob` match is refused with `invalid_request`; `source: "recent"` counts the typed command line as output.
- `pane.agent_status_changed` **requires `pane_id`** (there is no global status subscription; the generic kinds are accepted alone). `events_lost` is not in the 0.9.5 schema; it is handled defensively as documented.
- `agent.wait` answers `{type:"agent_info"}` although the schema promises `wait_matched`: both are accepted.
- Keys: `keys` must be an array; `ctrl-c` is `invalid_key` (it is `ctrl+c` / `control+c` / `C-c`); `home`, `end`, `insert`, `delete`, `pageup` do not exist; herdr answers `ok` to any valid key, even to an idle agent (which is why the extension never sends `esc` to one).
- A cwd that does not exist makes herdr fall back to `$HOME` in silence: the extension validates `cwd` first.
- `worktree.create` always opens a workspace; **on a repository herdr did not know yet it opens two**: an empty one for the repository itself (label = repo name, one bare pane with `cwd` = the repo root) and the worktree's. `worktree.remove` closes only the worktree's, so the repository's workspace stays in the session (verified live, [#51](https://github.com/kcurtet/pi-herdr/issues/51) — undecided whether the extension should close it). `worktree.remove` refuses a dirty checkout with `dirty_worktree_requires_force` (the launch's undo of a failed setup sends `force: true` for that reason — verified live on herdr 0.9.5: without it `dirty_worktree_requires_force`, with it `"forced": true`), **never deletes the branch**, and does **not** protect unmerged commits (hence the merged check before it and `branch -d` after it); `branch -d` refuses while the worktree is still mounted. `trust_repository` made no observable difference; the launch always passes it (`--trust-repository`, the repository is the caller's own `cwd`), v1's cleanup does not.
- A setup runs in the pane's **interactive shell** (the user's interactive shell: fish, bash, zsh…): the sentinel line is a portable `a && b || c`, never `( … )` (a command substitution in fish); `source: "recent"` would match the echo of the typed line, so the typed line only ever carries `__HERDR_SETUP_%s__` and the wait is an anchored regex.
- **`blocked` is not observable with pi** (ruling D-b): the `pi.toml` manifest only has `working` rules. `blocked` paths are tested against the fake and kept by contract.
- After every `tab.close` the herdr server logs `WARN herdr::app::actions: PaneDied for unknown pane`: an internal race processing the PTY death of a pane that is already closed. It is benign and not an API error; nothing to do in the extension.
- Pi 1.12 + `esc`: an abort leaves the typed message in the receiver's editor (ruling D-a, above).

## Migration from `pi-dispatch`

Clean rename, no aliases — a prompt using an old name gets "unknown tool".

| Before | Now |
|---|---|
| `dispatch` | `herdr_dispatch` |
| `dispatch_prompt` | `herdr_send` (`interrupt: true` keeps the abort) or `herdr_ask` when you want the answer |
| `dispatch_read` | `herdr_read` (any agent or pane, not only yours) |
| `dispatch_stop` | `herdr_close` |
| `dispatch_agents` | `herdr_status` |
| `dispatch_watch` / `dispatch_unwatch` | `herdr_watch` / `herdr_unwatch` |
| — | `herdr_open`, `herdr_run`, `herdr_keys` (new) |
| `/dispatch` | `/herdr` (`config <key> <valor>`, `config reset [key]`) |
| `PI_DISPATCH_SCOPE=global` | gone: every agent is readable and watchable by default |
| `pi-dispatch.json` | migrated once to `herdr-tools.json` (see above); `backend`, `board`, the dagr flags are gone |
| Session entries `dispatch-record` / `dispatch-close` | read on resume (`herdr-dispatch` / `herdr-dispatch-close` are written) |

The instructions that orchestrate with these tools (a global `AGENTS.md`, project memory notes) must be updated by hand: they live outside this repo — see [`docs/migration-agents-md.md`](docs/migration-agents-md.md) for the proposed edit.

### From 1.x (2.0)

The v1 state layer is gone (#65): `herdr_dispatch`, `herdr_unwatch`, the dispatch registry in the session, the event feed, the lifecycle and the `/herdr` command — waiting for an agent is `herdr_watch` / `herdr_delegate` (a pi-monitor job). **`<agentDir>/extensions-config/herdr-tools.json` can be deleted**: nothing reads it any more (the tiers are the builtin three, in code). The CHANGELOG's `[2.0.0]` lists every removal; the rest of this README is brought up to date by #67.

## Tracker

Specs, tickets and residuals live in [GitHub Issues](https://github.com/kcurtet/pi-herdr/issues); the spec of this extension is [#32](https://github.com/kcurtet/pi-herdr/issues/32). Changes per version: [CHANGELOG.md](CHANGELOG.md).
