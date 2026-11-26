# Ledger — plan: docs/specs/008-agent-context-prompt/plan.md

Revisión (doble eje, contexto fresco): Estándares MERGE con minors + Spec MERGE con minors. Rulings del implementador auditados y validados (gate por key-presente, flag ortogonal a extensions, whitespace pre-assertHerdrEnv, BUILTIN undefined explícito, ui.input existe en la API real de pi). Fixes aplicados: typo `};;` en VALUE_SPECS, test R9 (línea de herdr_agents pinta los flags — la spec D6 lo exigía y no tenía cobertura ni preexistente), test R8 (warning ⚠ config visible en /herdr bare). 475/475 + tsc limpio.

Minors diferidos a issues: (1) Shotgun Surgery — las keys "recursos pi" viajan por 5 ficheros (index/command/config/dispatch/piargs); refactor PI_RESOURCE_KEYS compartido, mejor dentro de la spec 009 que reescribe el área; (2) padEnd(19) mágico, derivable de CONFIG_KEYS; (3) gaps de cobertura menores: R6 a nivel dispatch (config contextFiles:true sin param — cubierto por unidades), GWT5 composición a nivel dispatch, GWT7 config-level con espacios (argv lo hace bajo riesgo); (4) centinela options:[] = texto libre, campo explícito freeText si se añaden más keys de texto.

Task 4: complete (commit d7c8e7a, tests: npx vitest run → 473 passed / 19 files, tsc --noEmit limpio). Plan 008 cerrado (T1–T4): 4 commits de tarea + 4 chore(ledger). Sin residuales ni minors diferidos. R9 ya cubierto: piArgs persisten en DispatchRecord y herdr_agents los pinta (tests de record de T1/T2).

Task 3: complete (commit f2cf092, tests: npx vitest run → 473 passed / 19 files, tsc --noEmit limpio)

Ruling: el notify del wizard sin ui.input lleva level "info" (no error) — el plan no fija el nivel; es un hint de alternativa (usa config <key> <valor>), no un fallo de input del usuario; coste si me equivoco: cosmético (un toast info donde iría un warning).

Ruling: el wizard free-text y el hint de "falta el valor" son GENÉRICOS por opts.length === 0 (no hardcodean appendSystemPrompt) — VALUE_SPECS ya decide qué key es texto libre; el plan lo describía solo para appendSystemPrompt pero la implementación por tabla es la del estilo del repo; coste: otra key texto-libre futura sale gratis.

Task 2: complete (commit 686abd6, tests: npx vitest run → 464 passed / 19 files, tsc --noEmit limpio)

Ruling: la validación temprana de appendSystemPrompt whitespace-only va JUNTO a la de task (antes de assertHerdrEnv) — el plan lo dice ("junto a la de task") y garantiza cero llamadas herdr, no solo cero creates; coste si me equivoco: ninguno, el orden task→appendSystemPrompt→env es consistente con "valida inputs antes de tocar el mundo".

Task 1: complete (commit 9526501, tests: npx vitest run → 455 passed / 19 files, tsc --noEmit limpio)

Ruling: el plan pedía actualizar TODAS las expectativas exact-array de piargs/dispatch; además de las toEqual hay una expectativa posicional en tests/piargs.test.ts ("extensions lista + exempt → dedup") que fijaba `args.at(-1) === entry` — actualizada a `args.slice(-2)` ([entry, "--no-context-files"]) porque el flag nuevo va tras todo el bloque de -e; coste si me equivoco: ninguno, es la misma regla de orden que fija D3.

Ruling: el push de `--no-context-files` va FUERA del if de extensions y al final de buildPiArgs (tras exenciones de estado y pi-herdr) — el plan ("tras el bloque de extensiones, fuera del if") lo fija; con extensions:true no hay -e, pero el flag se emite igual (contextFiles es ortogonal); coste: ninguno, pi no depende del orden.
