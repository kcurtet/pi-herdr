# herdr-tools v1 — ledger de progreso

Spec: #32 (kcurtet/pi-herdr) · Rama de integración: `feat/herdr-api` (main intacto hasta #41: pi carga la extensión desde ahí) · Config: `herdr-tools.json` · Contratos: `index.ts` (tools `herdr_*`) + `src/herdr-types.ts` (tipos a mano del schema herdr 0.9.5 / protocolo 22).

## Estado

| Ticket | Estado | Rama / commit | Notas |
|---|---|---|---|
| #33 status / read | integrado | `867e691` | residual de refactor → #42 |
| #34 dispatch / lifecycle | en pulido (ronda 3) | `hd/herdr-34-dispatch` (base 867e691) | 2 reviews frescos: MERGE-tras-pulido |
| #35 send / ask · #36 persistencia · #37 close genérico · #38 worktree · #39 flags · #40 trailer · #41 main | pendientes | | aristas: 34→{35,36,37,39}; 38←37; 40←34+39; 41←todos |

## Rulings y desviaciones

- 2026-12-26 (#33): la skill `build-pi-extensions` no se resuelve por nombre desde `dispatch` (vive en la extensión hermes-memory) → pasar la ruta absoluta.
- 2026-12-26 (#34): `agent.wait` en vivo devuelve `{type:"agent_info"}` (el schema promete `wait_matched`) → se aceptan ambos.
- 2026-12-26 (#34): readiness = sondeo de `agent.get` hasta `interactive_ready === true` (~3 s tras `agent.start`), paridad con el CLI. `agent.wait until idle` resuelve a ~500 ms, antes de la readiness; `timeout_ms` es solo compatibilidad (el servidor responde en ~1 ms con `launch_pending: true` y no espera). Nunca `agent.prompt` con `launch_pending`.
- 2026-12-26 (#34): flags pi por defecto de §4.2 (`--no-skills --no-extensions -e <state ext> --no-context-files`) van ya en argv; #39 los parametriza.
- 2026-12-26 (#34): `events_lost` no existe en schema ni binario → modelado según la doc (error con el id de la suscripción + cierre → resubscribe + snapshot).
- 2026-12-26 (#34): `pane.agent_status_changed` exige `pane_id` (no hay global) → suscripción global (kinds genéricos) + una por pane vivo; el evento solo invalida, la autoridad es el snapshot.
- 2026-12-26 (#34): el atasco de `launch_pending` de la ronda 1 (3/3) no fue reproducible (10/10 sondas OK, incluida la secuencia exacta) → ambiental. Ante recurrencia: `agent.explain` + `agent.get` + timestamp UTC para correlacionar con `~/.config/herdr/herdr-server.log` (log en UTC; local = UTC+1).
- Pendiente de decisión de Kevin: (a) un pi que arranca `blocked` cuenta como listo-para-prompt (evita rollback a los 60 s); (b) la salida del settle incluye el eco del encargo (contrato "últimas N líneas"; #40 trailer lo revisa).

## Verificación por ticket

`npm test` (vitest + fake herdr sobre socket unix) · `npm run typecheck` · typecheck contra el pi real 1.12.0 (tsconfig temporal con `paths` al install; los worktrees instalan pi 1.4.0) · greps: sin `as any`/`console.` en src, sin import de pi en src, sin CLI/child_process.
