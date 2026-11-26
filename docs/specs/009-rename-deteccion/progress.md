# Ledger — plan: docs/specs/009-rename-deteccion/plan.md

Task 1: complete (commit 23be27e, tests: npx vitest run → 487 passed / 19 files, tsc --noEmit limpio). loadConfigWithFallback (lectura pura, cero auto-escritura del nuevo), validate enum backend con patrón board on|off, CONFIG_KEYS/VALUE_SPECS con backend, index.ts escribe SIEMPRE a pi-dispatch.json y lee con fallback del legacy.

Ruling (warning de legacy): el string es el literal exacto del plan ("config legacy pi-herdr.json ignorada"), no basename(legacyPath) — el plan fija el texto; coste si me equivoco: si el path legacy se reubica algún día, el texto nombra un fichero equivocado (cosmético, re-localizable).

Ruling (concatenación de warnings): con ambos ficheros presentes, el warning de legacy ignorada se AÑADE a los warnings del nuevo (join visible en el mismo canal) — el plan no fija el orden; coste: ninguno, solo orden de aparición.

Ruling (pinnings de tabla): los exact-array que fijan las keys (completions posición 1 en command.test.ts, builtin de mergeInput y el helper r() de piargs.test.ts) se actualizaron para incluir `backend` — el plan no los citaba pero son pinnings legítimos de la tabla CONFIG_KEYS/BUILTIN; coste: ninguno.

Nota: los tests de index.test.ts existentes escriben `pi-herdr.json` en PI_HOME aislado → tras el cambio cubren el fallback legacy (R4) sin retoques: la migración de lectura ya está ejercitada por la suite.
