# Ledger — spec: #54

Spec: #54 (kcurtet/pi-herdr) "herdr-tools v2 — launch, delegate, watch: thin tools over herdr and the harness's job notifier" · Base: `main` at `aa68764` (v1.0.0) · Integration: each ticket merges to `main` after a MERGE verdict with the full suite green · Tickets: #56–#67 (list in the spec's comment of 2026-12-27) · Config: none (v1's `herdr-tools.json` is removed by #65).

## Estado

| Ticket | Estado | Rama / commit | Notas |
|---|---|---|---|
| #56 herdr_launch (no worktree) | en curso | `hd/t56-launch` | frontera 1 |
| #57 herdr_layout | en curso | `hd/t57-layout` | frontera 1 |
| #58 máquinas remotas: lecturas | en curso | `hd/t58-remote-reads` | frontera 1 |
| #59 launch con worktree + setup | pendiente | — | ← #56 |
| #60 costura pi-monitor + delegate one-shot | pendiente | — | ← #56; prueba en vivo de la llamada anidada primero |
| #61 settle job completo | pendiente | — | ← #60 |
| #62 watch v2 | pendiente | — | ← #60 |
| #63 buzón como jobs | pendiente | — | ← #60 |
| #64 worktree cleanup en delegate | pendiente | — | ← #59, #61 |
| #65 contrato: borrar capa de estado v1 | pendiente | — | ← #64, #62, #63 |
| #66 máquinas remotas: operaciones | pendiente | — | ← #65, #57, #58 |
| #67 2.0.0 docs + verificación final | pendiente | — | ← #65, #66 |

## Rulings y desviaciones

- 2026-12-27 (spec): `delegate` es un **lote** (`tasks[]`, defaults arriba + overrides por ítem, ítems independientes y en orden, una entrada por ítem); `launch` lleva `task`/`taskRef` **opcionales**; los modelos virtuales en los hijos (`pi.registerVirtualModel`, pi 1.12.0) quedan como spec aparte (#68) — Kevin, 2026-12-27. Coste si me equivoco: reformar la forma de parámetros de `delegate` antes de #60.
- 2026-12-27 (spec): `--trust-repository` se pasa **siempre** en `worktree create` (el repo es el cwd del llamador; nunca como reintento de un comando fallido) — Kevin, 2026-12-27. Coste: un clic de confianza en la UI si herdr cambia la semántica del flag.
- 2026-12-27 (spec): sin lote en `launch` (un hijo por llamada); sin `herdr_unwatch` en el contrato final (lo sustituye `monitor_stop`); la guardia «una pregunta en vuelo por receptor» se retira con el buzón como jobs (#63).
- 2026-12-27 (#56): nombre por defecto sin `task` = `pi` con el mismo sufijo anticolisión (`-2…-99`) — decisión del orquestador en el brief. Coste: cambiar el nombre por defecto; ninguna dependencia.
