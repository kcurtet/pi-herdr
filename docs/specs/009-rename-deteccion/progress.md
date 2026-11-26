# Ledger — plan: docs/specs/009-rename-deteccion/plan.md

Revisión (doble eje, contexto fresco): Estándares MERGE + Spec MERGE. Incidente del sed de T3 verificado reparado por ambos revisores (imports del seam, stateExt, state dir, glob de dagr, regexes; R1 intacto: startCalls y byte-idénticos verdes). Fixes aplicados: typo `};;` (command.ts, clase de artefacto YA vista en 008 — issue de lint), literal duplicado del error local-pending extraído a constante LOCAL_PENDING (swap de 010 en un punto), guard herdrOnly en dispatch_unwatch (letra D5: las tools globales informan 'requiere herdr') + test. 504/504 + tsc limpio.

Minors diferidos a issues: toasts "herdr:" y WIDGET_ID "herdr-board" (user-facing, fuera de la letra de D1/R6); lint no-extra-semi (};; aparecido 2 veces de 2 implementadores distintos); description de la tool dispatch "Requiere correr dentro de herdr" ya apuntada a 010. Aceptado por revisores: dual-read como deuda de migración con caducidad; resolveBackend declara mode local sin devolverlo hoy (forma contractual 010).

Task 4: complete (commit 895b815, tests: npx vitest run → 503 passed / 19 files, tsc --noEmit limpio). RECORD_TYPE/CLOSE_TYPE → dispatch-record/dispatch-close con LEGACY_* aceptados en fromEntries (dual-read), settle/index emiten dispatch-event, board.ts comentario, README: sección Migración + backend en defaults + intro de backend. Plan 009 cerrado (T1–T4): 4 commits de tarea + 4 chore(ledger).

Ruling (grep previo de readers del event, paso 8): NINGÚN reader de entries con customType herdr-dispatch-event — los emisores son settle.ts (details) e index.ts (embudo sendMessage + re-arm); el único lector de entries es Registry.fromEntries (record/close), y board recibe los eventos por parámetro, no consultando entries. Sin reader no contemplado → NO se añade dual-read al event, solo se cambia el emisor (como preveía el plan: "verificar sin readers"); coste si me equivoco: un lector externo del event en entries perdería los nuevos — no existe (grep en repo).

Ruling (cobertura del dual-read en la factory): el liveEntry de tests/index.test.ts se deja con customType VIEJO a propósito — así el resume vía factory (session_start) ejercita la rama legacy del dual-read, además de los tests unit de registry; coste: ninguno.

Ruling (README install): `pi install github:kcurtet/pi-herdr` se mantiene — la URL es el REPO fuente, que no cambia de nombre; lo que cambia es el dir de la extensión (pi-dispatch, tras reinstalar o renombrando la copia manual), documentado en la sección Migración; coste si me equivoco: si el repo github se renombrara algún día, el comando del README quedaría viejo (redirección de github lo cubriría).

Minor diferido: la description de la tool `dispatch` sigue diciendo "Requiere correr dentro de herdr (HERDR_ENV=1)" — veraz hoy, pero la spec 010 (backend local) la reescribirá de todos modos junto al área; no se toca en 009 para no especular el wording del multi-backend.

Task 3: complete (commit 0a49330, tests: npx vitest run → 498 passed / 19 files, tsc --noEmit limpio). Barrido mecánico total: tools dispatch_* (+labels/$ids Dispatch*Params), /dispatch, prefijo pi-dispatch: en ~40 mensajes, PI_DISPATCH_SCOPE con legacy, exención dagr "pi-dispatch", package.json name, README título/install/tabla, strings de tests.

Ruling (customTypes de mensaje no-persistentes): herdr-config-warning / herdr-reconcile-warning / herdr-watch-event se renombran a dispatch-* en ESTA tarea — son surface propia, no se persisten como entries (sendMessage) y el grep de readers solo encuentra tests; el plan solo reserva para T4 los entries persistentes (record/close/event); coste si me equivoco: un filtro externo que leyera esos customTypes dejaría de verlos — no existe reader conocido.

Ruling (NO renombrado, fuera de superficie): módulo src/herdr.ts y wrappers internos (incl. herdrWaitSpawn/waitArgs/localRun/HerdrEnvelope — restricción del plan), state ext herdr-agent-state.ts, keys de config herdr_dagr/herdr_dagr_children (la spec las cita por su nombre actual en el caso límite de migración), env PI_HERDR_DAGR_STATE_DIR y state dir ~/.local/state/herdr-dagr (sistema dagr de herdr), WIDGET_ID "herdr-board" y prefijos "herdr:" de toasts/avisos del board y Watches (nombran al sistema herdr, no a la extensión — el plan cuenta "~40 prefijos pi-herdr:"), URL del repo github:kcurtet/pi-herdr en package.json/repository y en el install del README (el repo fuente no cambia; el DIR de install sí, documentado). Coste: cosmético/nombres internos; ningún surface de tool/comando/mensaje queda con nombre viejo.

Ruling (makeHerdrCommand → makeDispatchCommand, herdrExtension → dispatchExtension): renombres internos de API de módulos propios (command.ts no es seam del CLI herdr); el plan lista command.ts en el barrido y "rename total"; coste: ninguno, son exports internos usados solo por index y tests.

Ruling (scopeFrom): la nueva PI_DISPATCH_SCOPE manda SOLO si está presente (aunque su valor sea inválido) — "ambas → gana el nuevo" interpretado como precedencia de la variable, no del valor; coste: PI_DISPATCH_SCOPE="basura" + legacy global no activa global (coherente con "la nueva manda").

Incidente del barrido (corregido in situ): el sed `/herdr → /dispatch` dañó rutas reales (state dir herdr-dagr, glob del binario dagr, imports ./herdr.ts y regexes de tests cuyo delimitador empezaba por /herdr) — revertidos línea a línea contra HEAD; la suite verde y el grep de restos confirman el estado final.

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
