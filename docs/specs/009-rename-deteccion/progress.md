# Ledger — plan: docs/specs/009-rename-deteccion/plan.md

Task 2: complete (commit 8476704, tests: npx vitest run → 496 passed / 19 files, tsc --noEmit limpio). resolveBackend pura en herdr.ts (auto|herdr|local), gate de dispatch backend-aware con el mismo contrato de cero side effects, guard informativo herdrOnly para la rama global de herdr_agents y herdr_watch. assertHerdrEnv borrada (export + tests).

Ruling (local siempre lanza): resolveBackend lanza el error 010 SIEMPRE que el modo resuelto sea local (auto-sin-env o "local" explícito, con o sin HERDR_ENV) — el tipo de retorno {mode:"herdr"|"local"} es la forma contractual para 010, pero hoy la función jamás devuelve local; así el dispatch (test: /spec 010|local/) no duplica el mensaje y el guard global la envuelve en try/catch; coste si me equivoco: la spec 010 convierte ese throw en return en UN punto de la función.

Ruling (guard, alcance): herdrOnly se aplica a la RAMA GLOBAL de herdr_agents y a herdr_watch completo (las que cascan sin herdr); herdr_unwatch no lleva guard — no toca herdr (solo el map local) y ya es no-throw; coste: sin herdr unwatch responde "No estaba vigilando X", informativo igual.

Ruling (orden del gate): el gate se movió tras getConfig/mergeInput (necesita effective.backend, que BUILTIN ya resuelve a "auto") — getConfig es lectura pura, el contrato de cero side effects previos se mantiene; validación de task/appendSystemPrompt sigue antes; coste: ninguno observable.

Ruling (unit de resolveBackend): los tests unit de la función pura viven en dispatch.test.ts (letra del plan: "Test: tests/dispatch.test.ts, tests/global.test.ts"); el describe de assertHerdrEnv en herdr.test.ts se reemplazó por un smoke mínimo (no lanza dentro de herdr) para no perder el pinning del caso feliz; coste: ninguno.

Task 1: complete (commit 23be27e, tests: npx vitest run → 487 passed / 19 files, tsc --noEmit limpio). loadConfigWithFallback (lectura pura, cero auto-escritura del nuevo), validate enum backend con patrón board on|off, CONFIG_KEYS/VALUE_SPECS con backend, index.ts escribe SIEMPRE a pi-dispatch.json y lee con fallback del legacy.

Ruling (warning de legacy): el string es el literal exacto del plan ("config legacy pi-herdr.json ignorada"), no basename(legacyPath) — el plan fija el texto; coste si me equivoco: si el path legacy se reubica algún día, el texto nombra un fichero equivocado (cosmético, re-localizable).

Ruling (concatenación de warnings): con ambos ficheros presentes, el warning de legacy ignorada se AÑADE a los warnings del nuevo (join visible en el mismo canal) — el plan no fija el orden; coste: ninguno, solo orden de aparición.

Ruling (pinnings de tabla): los exact-array que fijan las keys (completions posición 1 en command.test.ts, builtin de mergeInput y el helper r() de piargs.test.ts) se actualizaron para incluir `backend` — el plan no los citaba pero son pinnings legítimos de la tabla CONFIG_KEYS/BUILTIN; coste: ninguno.

Nota: los tests de index.test.ts existentes escriben `pi-herdr.json` en PI_HOME aislado → tras el cambio cubren el fallback legacy (R4) sin retoques: la migración de lectura ya está ejercitada por la suite.
