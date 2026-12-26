# Migration of the external references: `~/.pi/agent/AGENTS.md` and the memory notes

Everything in this file lives **outside the repository**: nothing here was edited. The exact edits are proposed for the orchestrator to apply (ticket #41, spec #32 §12: "fuera del repo: actualizar las referencias al nombre de tools antiguas"). After the rename there are no aliases: a prompt that calls `dispatch`, `dispatch_prompt`, `dispatch_read`, `dispatch_stop`, `dispatch_agents`, `dispatch_watch`, `dispatch_unwatch` or `/dispatch` gets "unknown tool".

## 1. `~/.pi/agent/AGENTS.md` — proposed unified diff

Two changes: the SDD rule that names the dispatch tool (line 45), and the section "Interactive Terminal" (lines 48–51), which describes a `herdr` shell command and says nothing about the tools. It is replaced by the eleven tools and `/herdr`.

To apply it, extract lines 12–27 of the block below (the `---` / `+++` headers through the last `+` line) to a file and run `patch ~/.pi/agent/AGENTS.md < <that file>` — verified: it applies cleanly, `patch --dry-run` exits 0 — or apply it by hand:

```diff
--- /home/kx/.pi/agent/AGENTS.md
+++ /home/kx/.pi/agent/AGENTS.md
@@ -42,10 +42,9 @@
 - No code without an approved spec (GitHub issue) and tickets (GitHub issues) with vertical slices.
 - `.allium` contracts in the repo (behavior surface, `allium check`); decisions live in the GitHub issues.
 - Progress ledger in `.sdd/<feature>/progress.md`; rulings and deviations documented there.
-- Review with fresh context (agent dispatched via `dispatch`), no blind self-review. The orchestrator consolidates: merge to main only after a MERGE verdict, with the full suite green on main after every merge.
+- Review with fresh context (agent dispatched via `herdr_dispatch`), no blind self-review. The orchestrator consolidates: merge to main only after a MERGE verdict, with the full suite green on main after every merge.
 - At the end: verify the full suite, turn leftovers into issues, close the branch with the matching skill.
 
-## Interactive Terminal
-
-When the `HERDR_ENV` environment variable is present, you can use the `herdr` command to open the CachyOS interactive terminal. This terminal lets you run commands, inspect the system, and perform administrative tasks safely and in a controlled way.
+## herdr (interactive terminal)
 
+When `HERDR_ENV` is present you run inside a pane of herdr and the `herdr-tools` extension lets you operate it with eleven tools — one call per intention, over herdr's socket (no `herdr …` shell commands): `herdr_status` (how every workspace/tab/pane/agent is doing), `herdr_read` (clean output of an agent or pane), `herdr_dispatch` (launch an agent with a task in ONE call; its result arrives later as a `settled`/`blocked`/`gone` event that starts your turn — keep working), `herdr_send` / `herdr_ask` (message another pi agent without waiting / ask it and get its answer), `herdr_watch` / `herdr_unwatch` (events of an agent you did not dispatch), `herdr_open` / `herdr_run` / `herdr_keys` (empty tab, pane or workspace; a command in a pane; key presses), `herdr_close` (what this session created; anything else needs `force: true`). `/herdr` shows and sets the dispatch defaults (`/herdr config <key> <value>`, `/herdr config reset [key]`). A dispatched pi gets the same tools and is told who its orchestrator is, so it can `herdr_ask` you instead of guessing. Contract and limits: the extension's README (`kcurtet/pi-herdr`).
```

The file has 51 lines today; the result has 50. The wording of the new section is a proposal: it is global instructions loaded into every session, so it is deliberately one paragraph; the README carries the contract.

## 2. Other residual references found by grep (outside the repo)

Search run on 2026-12-26 from `#41` (read-only): `grep -rn 'dispatch_prompt\|dispatch_read\|dispatch_stop\|dispatch_agents\|dispatch_watch\|dispatch_unwatch\|/dispatch\|\bdispatch\b\|pi-dispatch'` over `~/.pi/agent` and `~/.agents`, without `sessions/`, `install/`, `git/` (the installed package itself), `npm/` and the memory backups. The bare `dispatch` is also the ordinary noun ("un dispatch", "sub-dispatch") in Spanish and English notes, so its hits are read by hand: excluding the new `herdr_*` names and the archives (`archive-pi-memory/`), the only hits that **name the tool** are `AGENTS.md:45` (the hunk above) and `USER.md:369` (first row below).

### Active instructions (a name that no longer exists after the update)

| File:line | Today | Proposed |
|---|---|---|
| `~/.pi/agent/pi-hermes-memory/USER.md:369` | `… pi-herdr (la extensión que implementa `dispatch`, ~/dev/pi-herdr) …` — a description in the present tense, loaded into every session | **Active reference**: rewrite in the same step as `AGENTS.md` (it names the tool that no longer exists after the update) — `pi-herdr (la extensión que implementa las tools `herdr_*`, ~/dev/pi-herdr)` |
| `~/.pi/agent/projects-memory/nyx/skills/nyx-sdd-pipeline/SKILL.md:17` | `6. Ronda de arreglo única con el implementador vivo (dispatch_prompt): …` | `(herdr_send)` — a second round to a live dispatch is `herdr_send`; with `interrupt: true` it also aborts the tool call in course |
| `~/.pi/agent/projects-memory/nyx/MEMORY.md:63` | `Regla de Kevin: MAX 1 agente en vuelo, cerrar siempre con dispatch_stop tras settle (ya en failure memory).` | append, do not rewrite: "2026-12-26: `dispatch_stop` → `herdr_close`; sin `keepOpen` el despacho se cierra solo al asentar" |
| `~/.pi/agent/projects-memory/nyx/MEMORY.md:69` | `Regla estricta: MÁXIMO 1 agente en vuelo, dispatch_stop al settle.` | idem |
| `~/.pi/agent/pi-hermes-memory/USER.md:421` and `:561` (same note twice) | `… cancelar los agentes en Z.ai (dispatch_stop), relanzar en openai-codex …` — also says `kind: codex` falls with pi-dispatch's validation → `kind: pi` + `model:` | append: "`dispatch_stop` → `herdr_close`"; and re-check whether `kind: codex` is now accepted by `herdr_dispatch` (any non-pi kind is; without pi flags) |
| `~/.pi/agent/pi-hermes-memory/USER.md:929` and `:979` (same note twice) | `… reutilizar el agente vivo con dispatch_prompt (conserva contexto) en vez de crear delegates` | append: "`dispatch_prompt` → `herdr_send` (el agente vivo es un despacho `keepOpen`)" |

### Historical notes (lessons about the old extension — history, not instructions)

They describe behaviour of `pi-dispatch` that the rewrite changed (steering swallowed by the `esc`, `dispatch_agents` returning every historical record, `agent_not_idle` on a working agent…). Rewriting them would falsify the log; the suggestion is one note at the top of each file saying that everything before 2026-12-26 about `dispatch*` refers to `pi-dispatch` and that the current contract is the extension's README.

- `~/.pi/agent/pi-hermes-memory/failures.md` — 67 lines: `dispatch_prompt` ×32, `dispatch_stop` ×18, `dispatch_read` ×14, `dispatch_agents` ×3.
- `~/.pi/agent/projects-memory/pi-monitor/MEMORY.md:33` — `(5) git worktree remove may be needed after dispatch_stop if the worktree survives`.
- `~/.pi/agent/projects-memory/nutux-labs/MEMORY.md:47` — `… despierta al experto que tenga correo (dispatch_prompt)`.
- `~/.pi/agent/projects-memory/pi-herdr/MEMORY.md:13` — describes the OLD code of main (`pi-dispatch` 0.1.0) on purpose ("referencia tras decidir borrar el local").
- `~/.pi/agent/pi-hermes-memory/.USER.md.retired-*` / `.recovery-*` (≈45 files) — backups of the memory extension; leave them.

### In the repository

After this ticket the only remaining occurrences are the legacy-config migration in `src/config.ts` (`LEGACY_CONFIG_FILENAME`, `pi-dispatch.json`) and the tests of that migration (`tests/config.test.ts`, `tests/piargs-dispatch.test.ts`), which have to name the file they migrate. The README mentions the old names only in its migration section.
