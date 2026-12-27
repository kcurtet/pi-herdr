# Ledger — spec: #54

Spec: #54 (kcurtet/pi-herdr) "herdr-tools v2 — launch, delegate, watch: thin tools over herdr and the harness's job notifier" · Base: `main` at `aa68764` (v1.0.0) · Integration: each ticket merges to `main` after a MERGE verdict with the full suite green · Tickets: #56–#67 (list in the spec's comment of 2026-12-27) · Config: none (v1's `herdr-tools.json` is removed by #65).

## Estado

| Ticket | Estado | Rama / commit | Notas |
|---|---|---|---|
| #56 herdr_launch (no worktree) | **fusionado** | `hd/t56-launch` → `4d4f72d` | 2 rondas de review (spec MERGE, std FIX→pulido); suite verde en main 533/533 |
| #57 herdr_layout | **fusionado** | `hd/t57-layout` → `41a31f8` | 2 rondas de review (ronda 2: spec MERGE, std FIX con ítems mecánicos verificados por el orquestador) + 2 pulidos; suite verde en main 632/632 |
| #58 máquinas remotas: lecturas | **fusionado** | `hd/t58-remote-reads` → `a26794d` | 2 rondas de review (ambos ejes MERGE en la ronda 2) + pulido; suite verde en main 571/571 |
| #59 launch con worktree + setup | en revisión (ronda 1 FIX → pulido) | `hd/t59-worktree` @ `611076b` | ← #56 |
| #60 costura pi-monitor + delegate one-shot | en revisión (ronda 1) | `hd/t60-delegate` @ `ef2897f` | ← #56; prueba en vivo de la llamada anidada hecha (step 0) |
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
- 2026-12-27 (#56, review ronda 1): R1 el tráiler del buzón va con **todo** hijo pi, también con `extensions: true`; solo falta `HERDR_PANE_ID` lo suprime (sin guard `existsSync(selfExtension)`: en producción es `import.meta.filename`). R2 hijo ya `blocked` al enviar el prompt → no se envía nada, se conserva y el resultado es **normal** con `blocked: true` + pane (no error: el agente es el entregable). R3 tiers builtin hasta el ticket de config.
- 2026-12-27 (#56, review ronda 2): la etiqueta del rollback lleva `<topology> <id> · <name>` (el modelo cierra por nombre); un record sin localización (`targetId: ""` entre `add` y `markCreated`) no llega a herdr en un `herdr_close` → «aún no existe en herdr — se está creando; reinténtalo» (`LaunchRegistry.find`/`pending`); el tracer bullet fija el tráiler con un hijo que **lleva** la extensión. Diferido: dos `liveNames` (launch/dispatch) y el ≤3 args → #65 (borra la capa v1 y reescribe ese código); `LaunchEnv.registry` lee el registro v1 de dispatch → #65 lo retira. Residual (forma compartida con v1, no del delta): reply malformado de `workspace.create` tras crear → sin rollback → fuga que `herdr_close` no encuentra → issue nuevo.
- 2026-12-27 (#58): excepción a «sin CLI/child_process» en `src/`: el transporte `herdr … --machine` es la vía sancionada por el spec (D13) y vive en `src/transport/cli.ts` con una costura `kind: "mutation"` reservada para #66; un `spawn` directo fuera de ese transporte sigue prohibido. Un protocolo remoto distinto del local (`protocolo 21 ≠ 22`) es `HerdrUnavailableError` («sin herdr (machine …)»), sin reintento; un hijo muerto por señal no se reintenta y nombra la señal («muerto por SIGKILL sin stderr»); exit 0 con stdout vacío y stderr con texto es «sin respuesta (exit 0; stderr: …)», una sola invocación, no «inaccesible»; exit ≠ 0 sin stderr es error de validación, no se reintenta. `tests/watch.test.ts` conserva su propio `fakePi` de propósito (su `session_shutdown` emite otro payload). Las descripciones de herramientas que ve el modelo no llevan números D (no puede resolverlos); las citas viven en comentarios y aquí.
- 2026-12-27 (#58, fusión): conflicto aditivo con #56 en `index.ts` (`herdr_status`: cliente remoto + `home: undefined`, o el local con `launched`/`owned`/`watches`/`machines`) y en `StatusEnv` — resuelto conservando ambos; la suite verde en main tras la fusión es la prueba.
- 2026-12-27 (#57, review + pulidos): un `move` **no toma foco** (verificado en vivo: el foco queda donde estaba; el README no promete lo contrario); herdr 0.9.5 responde a un `targetPane` ausente con su propio código `target_pane_not_found` — la línea enriquecida lleva el `targetPane` resuelto, nunca el origen; `swap` con contraparte ausente es un resultado («no intercambiado (not_found)»), no un error; `zoom toggle` en un tab de un solo panel alterna off/«ya estaba sin zoom (single_pane)» (evidencia en #57); los siete eventos toman `(ctx, args)` con un `LayoutContext {client, snapshotOf}` en vez de 4 posicionales; `oneOf`/`requiredOneOf` sin casts; el agente bloqueado acepta toda acción (layout nunca cierra ni interrumpe). Pendiente para el pase de código limpio: el cast `as LayoutAction` del guard de `action` en `src/intents/layout.ts:94`.

