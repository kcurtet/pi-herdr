# Plan de implementación: Rename a pi-dispatch y detección de entorno

> Ejecutar con la skill `executing-plans`, tarea a tarea. Pasos con checkbox `- [ ]`.

**Objetivo:** La extensión se llama pi-dispatch: tools `dispatch_*`, `/dispatch`, config `pi-dispatch.json` (fallback legacy), env `PI_DISPATCH_SCOPE`, y el dispatch resuelve su backend (`auto|herdr|local`; local reservada para 010).

**Arquitectura:** Cero cambios de flujo: mismo pipeline, mismos calls herdr cuando el backend es herdr. Dos piezas nuevas: carga de config con fallback de fichero legacy y `resolveBackend` sustituyendo a `assertHerdrEnv`. El rename es mecánico y total (sin aliases).

**Stack:** TypeScript, extension API de pi (typebox), vitest.

**Spec:** `docs/specs/009-rename-deteccion/spec.md` — el plan argumenta desde ella.

## Restricciones globales

- Backend: solo config/builtin (`DispatchInput` NO gana param backend); builtin `auto`; valores `auto|herdr|local`; inválido → warning + builtin.
- `auto` = herdr si `HERDR_ENV=1`, si no local; `local` → error claro "aún no implementado (spec 010)"; `herdr` forzado sin `HERDR_ENV` → error antes de side effects.
- Config: escrituras SIEMPRE a `pi-dispatch.json`; lectura con fallback a `pi-herdr.json` solo si el nuevo no existe; ambos → nuevo gana + warning "config legacy ignorada".
- Rename limpio: ningún identificador `herdr_*` (tools) ni prefijo `pi-herdr:` queda; `PI_HERDR_SCOPE` legacy aceptado.
- El state ext `herdr-agent-state.ts` NO se renombra (fichero de herdr; se referencia igual).
- Mensajes en español, tono del repo. Suite + typecheck verdes tras cada tarea.

## Foco de revisión

- R1 regresión: flujo dentro de herdr byte-idéntico (mismas calls herdr) → tests de dispatch existentes SIN retoques de comportamiento (solo strings renombrados) (T2/T3).
- Gate con config explícita aunque iguale el builtin: no aplica aquí (backend no es param), pero `backend: "herdr"` sin env debe lanzar aunque herdr sea el modo que auto elegiría... no: auto sin env elige local (error pendiente). Test específico del forced-herdr (T2).
- Fallback legacy: solo LECTURA; ningún test debe ver escrituras al fichero legacy (T1).
- Dual-read de customTypes: el restore de una sesión VIEJA (entries `herdr-dispatch-*`) sigue funcionando tras el rename; sesiones NUEVAS escriben `dispatch-*` (T4).
- Wizard/status con la key nueva: `/dispatch` muestra backend con origen, opciones auto|herdr|local (T1).

### Tarea 1: Config nueva ruta + fallback legacy + key `backend`

**Ficheros:**
- Modificar: `src/config.ts` (DispatchDefaults/ResolvedDefaults/BUILTIN/validate + helper de carga con fallback)
- Modificar: `index.ts:117-118` (path `pi-dispatch.json` + path legacy)
- Modificar: `src/command.ts` (CONFIG_KEYS, VALUE_SPECS con enum backend)
- Test: `tests/config.test.ts`, `tests/command.test.ts`

**Interfaces:**
- Produce: `DispatchDefaults.backend?: "auto"|"herdr"|"local"`; `ResolvedDefaults.backend: "auto"|"herdr"|"local"`; `BUILTIN.backend = "auto"`.
- Produce: `loadConfigWithFallback(newPath: string, legacyPath: string): { defaults: DispatchDefaults; warnings: string[]; dagr: DagrFlags }` — nuevo existe → loadDefaults(new); no existe y legacy sí → loadDefaults(legacy) (mismos defaults/warnings/dagr, cero escritura); ambos → loadDefaults(new) + warning `config legacy pi-herdr.json ignorada`; ninguno → loadDefaults(new) ({}).

- [ ] **Paso 1: tests que fallan** (config.test.ts): fallback hereda defaults del legacy y NO escribe; ambos → nuevo gana + warning exacto; ninguno → {}. `backend: "local"`/`"herdr"`/`"auto"` pasan validate; `"x"` → warning y descarte. command.test.ts: `/herdr` bare muestra `backend auto (builtin)`; `config backend herdr` persiste; wizard lista auto|herdr|local; valor inválido → error.
- [ ] **Paso 2: ejecutar y verificar fallo** — `npx vitest run tests/config.test.ts tests/command.test.ts` (types sin key, helper inexistente).
- [ ] **Paso 3: implementar** — helper en config.ts (usa loadDefaults existente); index.ts pasa ambos paths al wiring del getConfig/configPath; validate enum propio (patrón board on|off); VALUE_SPECS `backend: { parse: enum, options: () => ["auto","herdr","local"] }`.
- [ ] **Paso 4: verde** — `npx vitest run && npm run typecheck`.
- [ ] **Paso 5: commit** `feat(config): ruta pi-dispatch.json con fallback legacy + key backend (spec 009 D3/D2)` + ledger task 1.

### Tarea 2: `resolveBackend` + gate de dispatch + guard global

**Ficheros:**
- Modificar: `src/herdr.ts` (resolveBackend sustituye export de assertHerdrEnv — o convive durante la tarea y se borra al final)
- Modificar: `src/dispatch.ts` (gate: resolveBackend en el sitio de assertHerdrEnv)
- Modificar: `index.ts` (tools de scope global: guard informativo si backend local)
- Test: `tests/dispatch.test.ts`, `tests/global.test.ts`

**Interfaces:**
- Produce: `resolveBackend(env: Record<string, string|undefined>, backend: "auto"|"herdr"|"local"): { mode: "herdr"|"local" }` — lanza `pi-herdr: backend "herdr" forzado pero la sesión no corre dentro de herdr (HERDR_ENV unset)` y `pi-herdr: backend local aún no implementado (llega con la spec 010) — usa herdr o espera a 010`.
- Consume: `effective.backend` de T1 (mergeInput ya lo resuelve al estar en BUILTIN).

- [ ] **Paso 1: tests que fallan** (dispatch gates): sin env + sin config → rejects /spec 010|local/ con cero creates; config `backend: "herdr"` sin env → rejects /forzado|HERDR_ENV/ cero side effects; dentro de herdr sin config → flujo actual intacto (mismo startCall); config `backend: "herdr"` dentro de herdr → OK. global.test.ts: scope global + sin HERDR_ENV → herdr_agents/watch devuelven mensaje "requiere herdr" (sin lanzar).
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar** — resolveBackend pura; dispatch la usa donde estaba assertHerdrEnv (borrarla: solo la usa dispatch); guard en index.ts sobre los handlers de scope global (resolveBackend con defaults de getConfig).
- [ ] **Paso 4: verde + regresión** (la suite entera cubre el flujo herdr actual).
- [ ] **Paso 5: commit** `feat(dispatch): resolveBackend auto|herdr|local sustituye assertHerdrEnv (spec 009 D2)` + ledger task 2.

### Tarea 3: Rename mecánico total

**Ficheros:**
- Modificar: `package.json`, `index.ts`, `src/command.ts`, `src/config.ts`, `src/dispatch.ts`, `src/global.ts`, `src/herdr.ts`, `src/registry.ts`, `src/resources.ts`, `src/setup.ts`, `src/slug.ts`, `src/worktree.ts`, `src/board.ts` (comentarios), README.md
- Test: todos los `tests/*.test.ts` que asierten strings

**Interfaces:**
- Produce: tools `dispatch`, `dispatch_prompt`, `dispatch_read`, `dispatch_agents`, `dispatch_stop`, `dispatch_watch`, `dispatch_unwatch`; schemas `$id` `Dispatch*Params`; comando `/dispatch`; env `PI_DISPATCH_SCOPE` (con `PI_HERDR_SCOPE` legacy aceptado en scopeFrom); exención dagr `"pi-dispatch"`; prefijo de mensajes `pi-dispatch:`.
- NO renombrar: módulo `src/herdr.ts` ni sus wrappers internos (seam del CLI herdr — 010 lo refactoriza a backends), el state ext `herdr-agent-state.ts`, fixtures de tests que capturan salida del CLI herdr real.

- [ ] **Paso 1: test canario que falla** — index.test.ts/global.test: registro de tools responde a los nombres nuevos (p.ej. handler lookup por nombre "dispatch") y NINGÚN `herdr_*` queda registrado; `PI_DISPATCH_SCOPE=global` activa el modo global. (El resto de strings se corrigen al pasar la suite: el rename es la tarea, no deuda.)
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: barrido mecánico** — tool names/$ids/labels/promptSnippets/promptGuidelines (citan nombres de tools: actualizarlos), registerCommand("dispatch"), ~40 prefijos `pi-herdr:` → `pi-dispatch:`, scopeFrom nueva+legacy, `dispatch.ts:243` exención, package.json name, README título/install (dir `pi-dispatch`)/tabla de tools, strings de tests.
- [ ] **Paso 4: verde completo** — `npx vitest run && npm run typecheck`.
- [ ] **Paso 5: commit** `feat(rename): pi-herdr → pi-dispatch — tools dispatch_*, /dispatch, PI_DISPATCH_SCOPE, mensajes (spec 009 D1)` + ledger task 3.

### Tarea 4: customTypes dual-read + README + cierre

**Ficheros:**
- Modificar: `src/registry.ts` (RECORD_TYPE/CLOSE_TYPE → `dispatch-record`/`dispatch-close` + reader acepta ambos), `src/settle.ts` (event → `dispatch-event`; verificar sin readers), `src/board.ts` (comentario)
- Modificar: `README.md` (secciones restantes: nombre, flujo, migración del install, nota AGENTS.md del usuario)
- Test: `tests/registry.test.ts`, `tests/settle.test.ts`

- [ ] **Paso 1: tests que fallan** — registry: restore desde entries con customType VIEJO (`herdr-dispatch-record/close`) y NUEVO (`dispatch-record/close`) recupera records en ambos; settle: emite `dispatch-event`. [Verificación previa: grep de readers del event type — board/index/settle no leen entries de evento; documentarlo en el ledger si aparece alguno.]
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar** — constantes nuevas + `const LEGACY_RECORD_TYPE`/`LEGACY_CLOSE_TYPE` aceptados en el restore; settle emite el nuevo.
- [ ] **Paso 4: verde + README** (migración: rename del dir de install, config legacy se lee sola, AGENTS.md del usuario referencia tools nuevas — actualización manual fuera del repo).
- [ ] **Paso 5: commit** `feat(registry): customTypes dispatch-* con dual-read legacy + README migración (spec 009 D1/R5)` + ledger task 4 + cierre del plan.
