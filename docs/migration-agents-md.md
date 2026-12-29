# Migration of the external references: `~/.pi/agent/AGENTS.md` and the memory notes

Everything in this file lives **outside the repository**: nothing here was edited. The exact edits are proposed for the orchestrator to apply (ticket NUT-55, release 3.0.0). After 3.0.0 there are no aliases: a prompt that calls `herdr_dispatch`, `herdr_delegate`, `herdr_watch`, `herdr_unwatch`, `/herdr` or `keepOpen` gets «unknown tool» or a validation error.

## 1. `~/.pi/agent/AGENTS.md` — proposed edit (the «AGENTS.md draft» of NUT-55)

Two changes: the SDD rule that names the dispatch tool (line 46), and the section «herdr (interactive terminal)» (lines 49–51), which still describes the 1.x tools (`herdr_dispatch`, `herdr_watch` / `herdr_unwatch`, `/herdr`). Apply by hand — the file has 51 lines today and the same 51 after.

**Line 46 — today:**

```
- Review with fresh context (agent dispatched via `herdr_dispatch`), no blind self-review. The orchestrator consolidates: merge to main only after a MERGE verdict, with the full suite green on main after every merge.
```

**Line 46 — proposed:**

```
- Review with fresh context (agent launched via `herdr_agent({ preset: "reviewer", task })`), no blind self-review. The orchestrator consolidates: merge to main only after a MERGE verdict, with the full suite green on main after every merge.
```

**Lines 49–51 — today:**

```
## herdr (interactive terminal)

When `HERDR_ENV` is present you run inside a pane of herdr and the `herdr-tools` extension lets you operate it with eleven tools — one call per intention, over herdr's socket (no `herdr …` shell commands): `herdr_status` (how every workspace/tab/pane/agent is doing), `herdr_read` (clean output of an agent or pane), `herdr_dispatch` (launch an agent with a task in ONE call; its result arrives later as a `settled`/`blocked`/`gone` event that starts your turn — keep working), `herdr_send` / `herdr_ask` (message another pi agent without waiting / ask it and get its answer), `herdr_watch` / `herdr_unwatch` (events of an agent you did not dispatch), `herdr_open` / `herdr_run` / `herdr_keys` (empty tab, pane or workspace; a command in a pane; key presses), `herdr_close` (what this session created; anything else needs `force: true`). `/herdr` shows and sets the dispatch defaults (`/herdr config <key> <value>`, `/herdr config reset [key]`). A dispatched pi gets the same tools and is told who its orchestrator is, so it can `herdr_ask` you instead of guessing. Contract and limits: the extension's README (`kcurtet/pi-herdr`).
```

**Lines 49–51 — proposed:**

```
## herdr (interactive terminal)

When `HERDR_ENV` is present you run inside a pane of herdr and the `herdr-tools` extension lets you operate it with eleven tools — one call per intention, over herdr's socket (no `herdr …` shell commands): `herdr_status` (how every workspace/tab/pane/agent is doing, locally or on a saved machine with `machine`), `herdr_read` (clean output of an agent or pane), `herdr_agent` (launch an agent by preset — `worker`, `reviewer`, `orchestrator`, `master`, `scratch` — with a task in ONE call; its settle arrives by itself as a `SETTLED`/`BLOCKED`/`GONE`/`TIMEOUT` message that starts your turn — keep working), `herdr_launch` (the same without a preset, with the child's pi flags, `timeout` and `close`), `herdr_send` / `herdr_ask` (message another pi agent without waiting / ask it and get its answer), `herdr_open` / `herdr_run` / `herdr_keys` / `herdr_layout` (empty tab, pane or workspace; a command in a pane; key presses; move, swap, resize, zoom, split, rename, focus), `herdr_close` (what this session created; anything else needs `force: true`). Builders are loaded with the `worker` preset from the main checkout — `herdr_agent({ preset: "worker", task, cwd: <main checkout> })`: herdr creates the worktree and the agent appears as a workspace nested under yours; a raw `herdr_launch` creates a worktree only when asked; never create worktrees by hand (with `worktree: true`, a `cwd` that is already a worktree is refused). A launched pi gets the same tools and is told who its orchestrator is, so it can `herdr_ask` you instead of guessing. Contract and limits: the extension's README (`kcurtet/pi-herdr`).
```

The wording is a proposal: it is global instructions loaded into every session, so it stays one paragraph; the README carries the contract. The user's rule (NUT-148, NUT-179) is the sentence «builders are loaded with the `worker` preset from the main checkout; a raw `herdr_launch` creates a worktree only when asked; never create worktrees by hand».

## 2. Other residual references found by grep (outside the repo)

Search run on 2026-12-28 (read-only): `grep -rn -E 'herdr_dispatch|herdr_delegate|herdr_watch|herdr_unwatch|/herdr\b|pi-dispatch|keepOpen' --include='*.md'` over `~/.pi/agent`, without `sessions/`, `install/`, `git/`, `npm/`, `archive-pi-memory/`, the `.retired-*` / `.recovery-*` backups and `herdr-tools/briefs/`. The bare `dispatch` is also the ordinary noun in Spanish and English notes, so it was left out of the pattern; the `dispatch_*` names of pi-dispatch are history (USER.md:1011 already says so). The tables quote the user's notes as they are written — in Spanish, verbatim, so that each line can be found by grep; the proposed appends are in English.

### Active instructions (a name that no longer exists after 3.0.0)

| File:line | Today | Proposed |
|---|---|---|
| `~/.pi/agent/AGENTS.md:46` | `agent dispatched via \`herdr_dispatch\`` | section 1 above |
| `~/.pi/agent/AGENTS.md:51` | the 1.x section (`herdr_dispatch`, `herdr_watch` / `herdr_unwatch`, `/herdr`) | section 1 above |
| `~/.pi/agent/pi-hermes-memory/USER.md:57` | «Delegación de reviews/checks/builder-checks: usar `herdr_dispatch` (agente visible en pane) por defecto, no `pi -p` vía monitor» — a preference loaded into every session | append: «2026-12-28: `herdr_dispatch` → `herdr_agent({ preset: "reviewer" | "worker", task })`; the settle arrives by itself (SETTLED)» |

### The user's v2 decisions that 3.0.0 superseded (history — append, do not rewrite)

These notes record decisions for the 2.0 draft that v3 replaced (#91–#94). Rewriting them would falsify the log; the suggestion is one line appended to each, or one note at the top of USER.md saying that everything dated 2026-12-27 about `herdr_delegate` / `keepOpen` refers to the 2.0 draft and that 3.0.0 is `herdr_launch` / `herdr_agent` with the watcher.

| File:line | What it says | What 3.0.0 does |
|---|---|---|
| `USER.md:1077`, `:1081`, `:1093` | `herdr_delegate` is a BATCH — `tasks: [{ task \| taskRef, …overrides }]` with top-level defaults and per-item overrides | `herdr_delegate` is gone (#94): one `herdr_launch` or `herdr_agent` per agent; the settle of each arrives by itself (the extension's watcher) — nothing to batch |
| `USER.md:1229`, `:1241` | a `progress` option for `herdr_delegate` — a pulse for the orchestrator | not built; with the watcher every settle, `BLOCKED`, `GONE` and `TIMEOUT` is a message, and `herdr_status({ scope })` / `herdr_read` are the pulse on demand |
| `USER.md:1181`, `:1201`, `:1225` | `keepOpen` to keep an agent for another round | `keepOpen` is gone: `close: false` is the default (the agent stays; `herdr_send` / `herdr_ask` for another round, `herdr_close` when done); `close: true` closes on a clean settle |
| `USER.md:1011` | «Correspondencia de nombres tras herdr-tools v1 (2026-12-27): la extensión pi-dispatch dejó de existir…» | append: «2026-12-28, 3.0.0: `herdr_dispatch` → `herdr_launch` / `herdr_agent`; `herdr_watch` / `herdr_unwatch` / `herdr_delegate` → nothing (the extension's watcher); `/herdr` and `herdr-tools.json` → the presets» |

### Not re-checked in this pass

The notes of `~/.pi/agent/projects-memory/nyx/` (`MEMORY.md:63`, `:69`, `skills/nyx-sdd-pipeline/SKILL.md:17`) named `dispatch_stop` / `dispatch_prompt` on 2026-12-26 and were listed in the 1.0.0 migration; whether they were updated then was not verified today — a `grep -rn 'dispatch_stop\|dispatch_prompt' ~/.pi/agent/projects-memory` answers it.

### In the repository

After 3.0.0 the old names appear in the README only inside «Migration from 1.x»; in the CHANGELOG in the sections that record their removal (3.0.0) and in the `[1.0.0]` section, whose «### Tools» list names what 1.0.0 shipped — history, not an instruction.
