# Ledger — plan: docs/specs/008-agent-context-prompt/plan.md

Task 2: complete (commit 686abd6, tests: npx vitest run → 464 passed / 19 files, tsc --noEmit limpio)

Ruling: la validación temprana de appendSystemPrompt whitespace-only va JUNTO a la de task (antes de assertHerdrEnv) — el plan lo dice ("junto a la de task") y garantiza cero llamadas herdr, no solo cero creates; coste si me equivoco: ninguno, el orden task→appendSystemPrompt→env es consistente con "valida inputs antes de tocar el mundo".

Task 1: complete (commit 9526501, tests: npx vitest run → 455 passed / 19 files, tsc --noEmit limpio)

Ruling: el plan pedía actualizar TODAS las expectativas exact-array de piargs/dispatch; además de las toEqual hay una expectativa posicional en tests/piargs.test.ts ("extensions lista + exempt → dedup") que fijaba `args.at(-1) === entry` — actualizada a `args.slice(-2)` ([entry, "--no-context-files"]) porque el flag nuevo va tras todo el bloque de -e; coste si me equivoco: ninguno, es la misma regla de orden que fija D3.

Ruling: el push de `--no-context-files` va FUERA del if de extensions y al final de buildPiArgs (tras exenciones de estado y pi-herdr) — el plan ("tras el bloque de extensiones, fuera del if") lo fija; con extensions:true no hay -e, pero el flag se emite igual (contextFiles es ortogonal); coste: ninguno, pi no depende del orden.
