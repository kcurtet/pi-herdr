# Task template (`task` of `herdr_launch` and `herdr_agent`)

The `task` is the **only** thing the agent sees. Every task that takes >30 min or touches published artifacts follows this structure. Each section exists because of a real failure (autopsy of the clips pipeline, 2026-12-17, repo `clipping`): 3 rounds of re-render for a task that fixed no format and cited a precedent without looking at it.

**How to use it:** fill in the file (e.g. `tasks/<task>.md`) and launch it with `herdr_launch({ taskRef: <path> })` or `herdr_agent({ preset: "worker", taskRef: <path> })`; what is specific to this run goes in `task` as «notes of this run». The sections marked ★ are the ones that, when missing, produce extra rounds.

---

## Task: <short name>

**★ Goal** — One sentence, with a verb and a result. If it needs two sentences, they are two tasks.

**★ Source of truth (read BEFORE improvising)** — Path(s) of the spec or precedent that rules: which doc defines the format/convention. *A precedent is never cited without having been looked at*: if no spec exists, say so and the agent proposes one before producing.

**★ Inspect the material first** — What to look at before deciding anything (a frame at real size, an `ls`, a test) and what is expected to be found out. Without inspection there are no format decisions.

**★ Sample before the batch (GO/no-GO)** — One rendered/executed unit + an artifact to look at (frame, table, file). The agent stops here and waits for your GO, or continues alone if the sample meets the criterion below. *No batch without an approved sample.*

**★ Verifiable success criterion** — Command + expected output (or artifact + what it must satisfy by eye). What cannot be checked this way cannot be taken for granted.

**Output format** — File(s) and where, table, frames, report: what must exist when finished and how you read it.

**★ Time-box** — «Deliver in X min with what you have, no further analysis». If it runs out: stop and report the state. Set it also as the launch's `timeout` (`"45m"`): when it runs out a `TIMEOUT` notice arrives, nothing is closed.

**Hard rules** — What not to touch (published files, backups, credentials, other people's files), what not to decide alone.

**Unforeseen decision** — If something appears that this task does not decide (product, format, scope): **stop and report** with options and your recommendation. Do not decide for the user.

---

## Minimal example (clips factory)

```markdown
## Task: SEGA trailer clips

★ Goal — Produce the trailer clips of <game> in the channel's format and leave the report.
★ Source of truth — docs/SPEC-FORMATO-CLIP.md (exact numbers). The Spyro precedent is NOT a
  visual reference (blur-pad by accident): do not imitate it without looking at a frame.
★ Inspect the material first — Extract a frame of the master at real size: burnt-in subs? vertical? where is the action?
★ Sample before the batch — Render ONE clip, extract a frame, look at it and leave it in the report. My GO before the batch.
★ Success criterion — ffprobe: 1216×2160, duration 28-32 s, audio -14 LUFS ±1. Frame: a single layer of text legible on a phone.
Output format — clips/*.mp4 + report.md with one frame per clip.
★ Time-box — 60 min. If at 60 there is no batch, stop and report.
Hard rules — Do not touch published/*.mp4. Backups -oldsubs.mp4 before re-rendering.
Unforeseen decision — Stop and report with options; do not decide format or subs on your own.
```

## After launching (for the orchestrator)

- The result ARRIVES BY ITSELF: the extension's watcher tells you with `SETTLED <idle|done> <name> <pane>` and its last lines, and that notice starts your turn; with `close: true` the agent is already closed. There is no need to ask «how is it going».
- `herdr_status` (the tree and the state of everybody) and `herdr_read` (the clean output of one) to look without waiting.
- `herdr_send` for another round to a launched agent (each round brings another `SETTLED`); `herdr_ask` when you need its answer.
- `herdr_close` to close ahead of time (a `blocked` one, an agent you no longer want): a launch with a worktree is removed only if the checkout is clean and the branch is at its base (D7).
- A pi child carries these same tools (unless `extensions: true`) and receives the trailer `[herdr] Orchestrator: …`: its «unforeseen decision» may arrive as a `herdr_ask` to you.

## Checklist before launching (for the orchestrator)

- [ ] Goal in one sentence? Source of truth with a path? Inspection first?
- [ ] **Verifiable** success criterion (command/artifact + expected)?
- [ ] Time-box? Sample before the batch if it is production in volume?
- [ ] Output format fixed? Hard rules? What to do in the face of an unforeseen decision?
- [ ] If you cite a precedent or pass a parameter: have you looked at it/tested it yourself first?
