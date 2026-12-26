# herdr-tools v1 — ledger de progreso

Spec: #32 (kcurtet/pi-herdr) · Rama de integración: `feat/herdr-api` (main intacto hasta #41: pi carga la extensión desde ahí) · Config: `herdr-tools.json` · Contratos: `index.ts` (tools `herdr_*`) + `src/herdr-types.ts` (tipos a mano del schema herdr 0.9.5 / protocolo 22).

## Estado

| Ticket | Estado | Rama / commit | Notas |
|---|---|---|---|
| #33 status / read | integrado | `867e691` | residual de refactor → #42 |
| #34 dispatch / lifecycle | integrado | `6725501` (merge de `hd/herdr-34-dispatch`, 30 commits) | 4 rondas de review; en vivo 4/4 topologías; residuales → #43, #44 |
| #35 watch/unwatch | integrado | `f661871` (merge de `hd/herdr-35-watch`, 21 commits) | 2 reviews frescos + pulido; en vivo: watch → settled (done) + nota keep, unwatch, gone; `blocked` NO verificado en vivo (pi no pidió aprobación) |
| #36 persistencia + reconcile | integrado | `7ae5b23` (merge de `hd/herdr-36-registry`, 8 commits + merge de integración `7fdd23c`) | 2 reviews + pulido + integración con conflictos en `index.ts`/`tests/index.test.ts`/`tests/watch.test.ts` resueltos conservando ambos lados; rulings D1 (done al volver = settle inmediato) y D3 (shutdown cierra solo en `quit`/`new`); en vivo OK con harness (pi `--resume` real sin e2e); residuales → #47 (builder: #45, #46) |
| #39 flags pi + config + /herdr | integrado | `27f54fb` (merge de `hd/herdr-39-flags`, 8 commits) | 1 reviewer (ambos ejes) + ronda 2 de pulido; en vivo: hijo con `extensions:false` llama a `herdr_status`; `tier:fast` → `--thinking low`; `/herdr config topology pane` → siguiente despacho como pane |
| #37 open/run/keys + close genérico | en marcha (worktree `herdr-37-open-run-keys`, builder vivo) | base `34ac0a6` | empieza por la verificación real de `wait_for_output` al timeout y de la sintaxis de teclas |
| #38 worktree · #40 send/ask + trailer · #41 cierre | pendientes | | aristas: 38←37; 40←34+39; 41←todos |

## Rulings y desviaciones

- 2026-12-26 (#33): la skill `build-pi-extensions` no se resuelve por nombre desde `dispatch` (vive en la extensión hermes-memory) → pasar la ruta absoluta.
- 2026-12-26 (#34): `agent.wait` en vivo devuelve `{type:"agent_info"}` (el schema promete `wait_matched`) → se aceptan ambos.
- 2026-12-26 (#34): readiness = sondeo de `agent.get` hasta `interactive_ready === true` (~3 s tras `agent.start`), paridad con el CLI. `agent.wait until idle` resuelve a ~500 ms, antes de la readiness; `timeout_ms` es solo compatibilidad (el servidor responde en ~1 ms con `launch_pending: true` y no espera). Nunca `agent.prompt` con `launch_pending`.
- 2026-12-26 (#34): flags pi por defecto de §4.2 (`--no-skills --no-extensions -e <state ext> --no-context-files`) van ya en argv; #39 los parametriza.
- 2026-12-26 (#34): `events_lost` no existe en schema ni binario → modelado según la doc (error con el id de la suscripción + cierre → resubscribe + snapshot).
- 2026-12-26 (#34): `pane.agent_status_changed` exige `pane_id` (no hay global) → suscripción global (kinds genéricos) + una por pane vivo; el evento solo invalida, la autoridad es el snapshot.
- 2026-12-26 (#34): el atasco de `launch_pending` de la ronda 1 (3/3) no fue reproducible (10/10 sondas OK, incluida la secuencia exacta) → ambiental. Ante recurrencia: `agent.explain` + `agent.get` + timestamp UTC para correlacionar con `~/.config/herdr/herdr-server.log` (log en UTC; local = UTC+1).
- 2026-12-26 (#34, Kevin): (a) readiness = `interactive_ready === true` **o** `agent_status === "blocked"` (un pi que arranca blocked cuenta como listo-para-prompt); (c) el settle conserva el eco del encargo (contrato "últimas N líneas"; #40 lo revisa con el trailer).
- 2026-12-26 (#34): `SLOW_REQUEST_TIMEOUT_MS = 300_000` (máximo de `agent.wait {timeout_ms}`) como constante propia del transporte lento; `AGENT_READY_WAIT_MS` solo para readiness. Registros vivos dejados por un rollback fallido se vigilan solo para `gone`. Historia sin reescribir: el mensaje de `dc7dd69` ("verificado en vivo") era falso, lo subsanó `c7a8d56`.
- 2026-12-26 (#34, proceso): tras un 429 de un builder, "continua" de Kevin = cuota restablecida (misma cuota que el orquestador) → reutilizar el agente vivo con `dispatch_prompt`; reviews y verificaciones por agentes visibles (`dispatch`), no por delegates invisibles.
- 2026-12-26 (#39, orquestador): config en `<agentDir>/extensions-config/herdr-tools.json` (mismo directorio que el legacy `pi-dispatch.json`, migrado una vez y renombrado a `pi-dispatch.json.migrada`); `extensions: true` = herencia nativa SIN inyecciones (letra de §4.2: solo con `false` o lista se inyectan la integración de estado y la propia extensión) — para #40: el trailer solo tiene sentido si el hijo tiene las tools; kind≠pi con flags de pi en el CONFIG no es error (aviso en `configWarnings`), con params sí; sin alias `/herdr reset`; key `worktree` aceptada pero sin efecto hasta #38.
- 2026-12-26 (#36, orquestador): `done` observado al volver (reconcile) = settle inmediato, sin esperar turno; `session_shutdown` cierra despachos solo con `reason` `quit`/`new` (reload/resume/fork los dejan vivos). Aviso con herdr caído: «ciérralos con herdr_close cuando herdr responda»; un solo prefijo `herdr-tools:` por aviso. En el merge con #35/#39: un `session_shutdown` sin payload es `quit` (lo que pi emite al salir); constante `NOTIFICATION_TYPE` → `DISPATCH_NOTE_TYPE`. Historia sin reescribir: `347cd77` incluye expectativas que solo van verdes desde `a275bf5` (intermedio rojo, HEAD verde).
- 2026-12-26 (#35, orquestador): `herdr_unwatch({targets: []})` es error (spec: "todas si omitido"); un target propio (despacho de esta sesión, incluido nombre reservado en vuelo, o el pane propio `HERDR_PANE_ID`) rechaza la llamada entera; un `label` explícito con >1 target es error y un default colisionado se desambigua con cabecera `(<agente>|<pane>)` — la colisión entre LLAMADAS distintas no se desambigua (dos `[pi <dir>]` posibles); commit messages en español (historial mixto, briefs en español).
- 2026-12-26 (proceso, Kevin): la cuota es compartida y limitada — máx. 1 reviewer por ticket/ronda (ambos ejes), 15 min, ≤30 líneas, sin repetir suite ni mutaciones; la verificación en vivo la hace el propio builder.
- 2026-12-26 (incidente): un `cd` fallido a `/tmp/herdr-int` (directorio desaparecido) dejó un `git merge` de #35 en `main` (ceb4319); revertido en el acto con `reset --hard d9e72b8`, nada pusheado; main intacto. Worktree del ledger recreado en `/tmp/herdr-int` y `.gitignore` (`node_modules` sin barra) para que el symlink de los worktrees no ensucie `git status`.

## Verificación por ticket

`npm test` (vitest + fake herdr sobre socket unix) · `npm run typecheck` · typecheck contra el pi real 1.12.0 (tsconfig temporal con `paths` al install; los worktrees instalan pi 1.4.0) · greps: sin `as any`/`console.` en src, sin import de pi en src, sin CLI/child_process.
