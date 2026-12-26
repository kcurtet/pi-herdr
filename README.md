# pi-dispatch

Extensión de [pi](https://github.com/earendil-works/pi) que convierte el flujo de despacho de agentes en tools: **una llamada `dispatch` = tab nueva + agente + prompt + vigilancia + cierre automático**.

Backend herdr (visible): requiere correr dentro de herdr (`HERDR_ENV=1`), o forzarlo con `backend: "herdr"` en config. El backend local (headless, sin herdr) llega con la spec 010; sin herdr el dispatch falla con un error claro que lo explica.

## Tools

| Tool | Propósito |
|---|---|
| `dispatch` | Despacha un agente visible (default: tab en la workspace actual, kind pi) y devuelve `{agent, paneId, taskId}` al instante. Params: `task` (o `taskRef`), `name`, `cwd`, `topology` (tab\|pane\|workspace), `kind`, `worktree`, `keepOpen`, `skills`, `extensions`, `contextFiles`, `appendSystemPrompt`, `tier` (frontier\|standard\|fast), `model`, `thinking`. |
| `dispatch_prompt` | Segunda ronda a un agente vivo de esta sesión. `interrupt: true`: encara además el tool call colgado — esc al pane si el agente está `working` (abort; pi: `app.interrupt`) para que el steering encolado arranque ya. |
| `dispatch_read` | Salida del agente (recent-unwrapped, default 200 líneas), limpia de chrome del TUI de pi: reglas full-width, statusline y padding no llegan al consumidor. |
| `dispatch_stop` | Abandona ya: cierra su tab/pane/workspace y limpia su worktree. |
| `dispatch_agents` | Lista los despachos de la sesión. |

## Modo global (spec 004)

Por defecto cada sesión solo ve y orquesta **sus** despachos. Con `PI_DISPATCH_SCOPE=global` en el entorno de la sesión (`PI_HERDR_SCOPE` legacy aceptado; p.ej. una orquestadora como Trinity de [jerga](https://github.com/kcurtet/jerga)):

| Tool | En global |
|---|---|
| `dispatch_agents` | Despachos propios **+ todos los agentes de herdr** (pi, claude…): objetivo (nombre o `pane_id`), estado, cwd, título. |
| `dispatch_read` | Lee **cualquier** agente, por nombre o `pane_id` (`w1D:p1`). |
| `dispatch_watch` | Vigila un agente ajeno y avisa (mensaje con `triggerTurn`) cuando **termina**, **se bloquea** o **desaparece**. Un aviso por defecto; `keep: true` = cada ronda. |
| `dispatch_unwatch` | Deja de vigilar. |

Los agentes ajenos son de **solo lectura + vigilancia**: nunca se cierran ni se promptean desde las tools (`dispatch_prompt`/`dispatch_stop` siguen limitadas a despachos propios). La variable es por sesión, no va en `pi-dispatch.json`, para no cambiar el comportamiento de las demás sesiones.

## Comportamiento

- **Eventos, no polling**: un watcher interno (`herdr agent wait` driven) emite `blocked`/`settled`/`gone`/`stranded`/`interrupted` como mensajes que disparan turno cuando el agente principal está idle. El settle trae la salida del agente. `stranded` = el wait murió pero el agente SIGUE vivo (p.ej. server herdr caído/reiniciándose): nada se cierra, el despacho queda live — decide con `dispatch_stop`.
- **Auto-cierre**: al settle el tab se cierra solo (spec "un despacho = un pane = una vida"). `blocked` NUNCA cierra — la aprobación se decide en el pane visible. `keepOpen: true` desactiva el auto-cierre.
- **Steering + interrupt** (`dispatch_prompt` con `interrupt: true`, spec 006): el texto se encola como steering dentro de pi y, si el agente está `working`, se envía `esc` a su pane para abortar el tool call en curso — jamás `ctrl+c` (en pi borra el input encolado o mata al agente). `blocked`/`idle` nunca reciben esc. Anti-blip: un settle que llega con el agente YA `working` de nuevo (transición abort→steering, rounds encadenados, prompt manual del humano) se suprime — el que se entrega es el de la ronda completada. Grace: un settle tras una interrupción nuestra SIN recovery JAMÁS cierra el despacho — llega un evento `interrupted` y decides (`dispatch_prompt` / `dispatch_stop`). El abort MANUAL del humano en el pane (Esc a mano, sin `dispatch_prompt`) no es distinguible de un settle normal y cierra según `keepOpen` (herdr no expone causa de settle). El grace es in-memory: un resume en la ventana esc→settle lo pierde.
- **Worktree opcional** (`worktree: true`): rama `hd/<name>` desde HEAD en `<repo>/../.hd-worktrees/<name>`. Cleanup conservador: solo se borra con working tree limpio y rama fully-merged; si hay WIP o commits sin merge, se conserva y se reporta (gate humano).
- **Setup del worktree** (`setupCommand`, spec 003): con `worktree: true`, comando de preparación que corre en el panel raíz del workspace del worktree recién creado (en el shell interactivo del usuario, visible en herdr), ANTES de arrancar el agente. Omitido o `"auto"` → detecta por lockfile en la raíz del repo (`pnpm-lock.yaml` > `bun.lock`/`bun.lockb` > `yarn.lock` > `uv.lock` (`uv sync --locked`) > `package-lock.json`); `"none"` → sin setup (escape hatch para repos sin lockfile reconocido); cualquier otro string → literal, una línea, tal cual en ese panel (`npm ci && echo listo`). Timeout 10 min; los dispatches con setup se serializan entre sí (mutex en-proceso). Si el setup falla, el dispatch se aborta con rollback conservador del worktree y el error trae el tail de la salida.
- **Resume/crash**: el registry se persiste en entries de sesión y `session_start` reconcilia contra `herdr agent list` — los agentes vivos recuperan watcher; los muertos se cierran (worktree pendiente se limpia una sola vez).
- **Shutdown**: `session_shutdown` cierra todo lo vivo, idempotente.

## Agent board (spec 007)

Widget persistente **sobre el editor** con una línea por despacho live de la sesión: qué hay vivo, en qué estado está y cuánto lleva — de un vistazo, sin tool calls ni scroll. Actualización en dos vías: eventos del watcher (inmediata) + tick de 30s que re-verifica el estado real vía `herdr agent get` (cubre el prompt manual del humano en el pane, que no emite nada) y refresca el elapsed. `blocked` además avisa con un **toast** (`warning`, uno por evento — la decisión es humana y urgente).

Línea completa, degradando por width de la terminal al estrechar (task → rama → kind → elapsed, suelo `name · STATUS` con el name truncado como último recurso — jamás desborda):

```
impl-login · WORKING 12m · pi · hd/impl-login · construye el login del admin…
impl-review · BLOCKED 3m · pi · revisa el PR #42 con ojo en l…
fix-payments · STRANDED 1h04m · fix del pago atrapado en rebase
agente-6 · IDLE 22m · pi
agente-7 · WORKING 5m · claude
+2 más
```

Cap de 5 líneas + `+k más` (orden por creación). Elapsed = tiempo **en el estado actual**: `BLOCKED 45m` es señal de alarma; cambia de estado → se reinicia el contador. Estados y su origen (los eventos del watcher SIEMPRE pisan al tick — el watcher es el dueño de la verdad, el tick es red de seguridad):

| Display | Origen evento (watcher) | Origen tick (`agent get`) |
|---|---|---|
| `WORKING` | dispatch / settle suprimido re-trabajando | reconcilia libre (working/blocked/idle) |
| `BLOCKED` | evento `blocked` (+ toast) | reconcilia libre |
| `IDLE` | `settled` con `keepOpen: true` | reconcilia libre (R7: prompt manual lo levanta) |
| `INTERRUPTED` | evento `interrupted` (grace, decide con `dispatch_prompt`/`dispatch_stop`) | sticky: solo puede levantarse a `WORKING` |
| `STRANDED` | evento `stranded` (wait muerto, agente quizá vivo — decide con `dispatch_stop`) | **intocable** por el tick |

El settle sin `keepOpen` y `gone` no pintan estado: el despacho se cierra y la línea desaparece. Tras resume el board se repuebla desde los records restaurados (task/kind persisten en el registro) y arranca en `WORKING` hasta que un tick inmediato fija el estado real. Todo lo que pinta sale del registro — mismo board antes y después de un resume.

- **Solo TUI**: el guard es `ctx.mode === "tui"` en el arranque — en `-p`, JSON o RPC no hay widget, ni timer, ni toasts (comportamiento idéntico a sin board). El board es cosmético y no-throw: ningún fallo suyo puede romper dispatch/watch/settle.
- **Config**: `/dispatch config board off` lo apaga en caliente (widget limpio + tick parado en la sesión viva); `on` (builtin) lo re-enciende. Sin despachos vivos el widget desaparece; `session_shutdown` para el tick y limpia.

## Encargos: `task` y `taskRef`

El `task` es lo único que el agente ve. [docs/TASK-TEMPLATE.md](docs/TASK-TEMPLATE.md) es la plantilla canónica (objetivo · fuente de verdad con path · inspección previa · muestra antes del lote · criterio de éxito verificable · formato de salida · time-box · reglas duras · qué hacer ante una decisión no prevista), anclada en las fallas reales de una autopsia. Guía, no gate: nada bloquea un `task` corto.

- **`taskRef: <path>`** — encargo desde fichero, para encargos reutilizables (p.ej. `dispatch/fabrica-clips.md`) en vez de pegar 2KB cada vez. El contenido del fichero ES el encargo; si además viene `task`, va después como bloque «Notas de esta vez». Path relativo al cwd de la sesión orquestadora. Se valida antes de crear nada: inexistente/ilegible/vacío → error claro con el path, cero side effects. `task` pasa a opcional: hace falta una de las dos (error de validación si ninguna).
- El encargo efectivo viaja en el `DispatchRecord` (`task`), así el board y el grafo dagr titulan con la primera línea del fichero y el nombre del agente sale de ahí.

## Skills y extensiones del agente despachado

Por defecto el agente despachado arranca **limpio**: `--no-skills --no-extensions` (más `-e` automático para la integración de estado de herdr, que el watcher necesita). Control por dispatch:

- `skills: false` (default) — sin skills · `skills: true` — herencia nativa completa · `skills: ["writing-specs", "/abs/SKILL.md"]` — solo esas (nombres o paths, resueltos en el padre antes de crear nada).
- `extensions` igual; nombres resueltos de `~/.pi/agent/extensions`, `packages[]`/`extensions[]` de settings (`npm:`, `git:`), o `builtin:<name>`/paths directos.
- `kind` distinto de `pi` + skills/extensions/contextFiles/appendSystemPrompt → error temprano.

## Context files y system prompt del agente despachado

Por defecto el agente también nace sin context files: `--no-context-files` — system prompt base de pi (coding assistant), **sin ningún AGENTS.md** (ni el global de `~/.pi/agent/AGENTS.md` ni el del repo/worktree). Motivo: heredar "por accidente" el rol de un AGENTS.md ajeno (p.ej. un orquestador que dice "no trabajes tú") es silencioso y contraproducente — la task debe llevar el contexto que el agente necesita.

- `contextFiles: false` (default) — `--no-context-files`, trade-off incluido: TAMBIÉN se pierden los AGENTS.md del repo (convenciones de proyecto). Quien los quiera: meterlos en la task o pasar `contextFiles: true` (que arrastra también el global — pi no soporta discovery selectivo).
- `contextFiles: true` — discovery nativo íntegro de pi (global + repo). Cuidado con AGENTS.md globales con roles de orquestador.
- `AGENTS.override.md` NO es alternativa: solo reemplaza en su mismo directorio, no apaga el global.
- `appendSystemPrompt: "<texto o path>"` — añade una sección al system prompt del agente (`--append-system-prompt`); pi lee el path si existe y si no lo trata como texto literal (herdr NO resuelve ni valida: passthrough intacto). Con valor CLI, el discovery de `APPEND_SYSTEM.md` se ignora (la fuente CLI gana). Composición libre: `contextFiles: true` + append custom conviven.
- Persistido como default: `/dispatch config appendSystemPrompt /path/worker-prompt.md` (o `config contextFiles true`); `reset appendSystemPrompt` lo borra (vuelve a ausente).
- Los piArgs resultantes viajan en el `DispatchRecord` y `dispatch_agents` los pinta (`pi: …`) — el default efectivo siempre es visible.

## Niveles de agente: `tier`, `model`, `thinking`

No todos los encargos necesitan el mismo modelo. `tier` elige un nivel y `model`/`thinking` afinan (solo kind pi; con otro kind, error temprano):

| Tier | Para | Builtin (sin config) |
|---|---|---|
| `frontier` | arquitectura, autopsia, research complejo | `--thinking high` |
| `standard` | ejecución con judgment (default; sin tier) | sin flags — idéntico a hoy |
| `fast` | tareas mecánicas: parsear, extraer, correr scripts conocidos | `--thinking low` |

- **Sin ids de modelo en el código**: el builtin solo fija thinking y usa el modelo por defecto de pi. El catálogo de pi (`ctx.modelRegistry`) trae cost/contextWindow/rank pero ningún orden de capacidad, así que «el más capaz» lo decide quien configura: `tiers` en `pi-dispatch.json`, override **campo a campo** sobre el builtin:

```json
{ "defaults": { "tiers": { "frontier": { "model": "zai/glm-5.4" }, "fast": { "model": "zai/glm-5.3-flash", "thinking": "off" } } } }
```

- `model` (patrón `provider/id` tal cual `pi --model`) y `thinking` (`off…max`, como `pi --thinking`) son params de escape: **ganan campo a campo al tier**. Sin tier, van solos.
- `high` (no `xhigh`/`max`) como tope del builtin: pi solo ofrece los superiores si el modelo los declara, y recorta cualquier nivel a lo que el modelo soporte.
- Un `model` que no esté en `pi --list-models` con credenciales no falla al arrancar: pi lo trata como id custom y falla en la primera petición — revisa el id antes.
- `/dispatch` pinta el mapa efectivo (`tiers.<tier>  model … · thinking …` con origen builtin/config); se edita en el JSON. Los flags viajan en el record y `dispatch_agents` los muestra.

## Defaults configurables: `/dispatch`

Estilo turnkit: wizard + autocompletado + persistencia en `$PI_HOME/extensions-config/pi-dispatch.json`.

```
/dispatch                                  # estado (origen config/builtin)
/dispatch config                           # wizard interactivo
/dispatch config skills writing-specs,triage
/dispatch config topology pane
/dispatch reset [key]
```

Los defaults: `skills`, `extensions`, `topology`, `kind`, `keepOpen`, `worktree`, `board`, `contextFiles`, `appendSystemPrompt`, `backend` (`auto` | `herdr` | `local`; builtin `auto` = herdr dentro de herdr, local fuera — aún pendiente 010). Jerarquía: **param de la tool > config > builtin**. El estado pinta además, readonly, el mapa de `tiers` (`model`/`thinking` por tier con origen) y los flags dagr; los tiers se editan en el JSON.

## Auto-dagr (spec 005)

Con `HERDR_ENV=1` cada sesión con pi-dispatch graba **su propio grafo dagr** (contrato v3) en `~/.local/state/herdr-dagr/<workspace-label>/<session-id>.json` — sin cooperación de ningún agente:

- `dispatch` crea la tarea (id estable `<agente>-<n>`, kind `agent`) con intento a1 y el estado REAL de herdr; `dispatch_prompt` añade intentos (a2, a3…); settle/blocked/gone/stop/reconcile/shutdown actualizan según el mapeo D0 (settle → `settled_unverified`/`asserted` — nunca éxito verificado; blocked → tarea `blocked` con unblock operator; gone → intento `lost` + tarea `failed`; stop/fin de sesión → tarea `canceled`).
- **Linaje**: el dispatch inyecta `DAGR_RUN`/`DAGR_TASK` al hijo vía `--env` al crear la topología; la sesión hija registra `lineage` en su propio run. Con dagr activo los hijos arrancan con pi-dispatch auto-exento (como herdr-agent-state) para que graben su subárbol — escape: `herdr_dagr_children: false`.
- **Vista compuesta**: tras cada write, la sesión regenera `composed-<raíz>.json` (atómico, último-gana) integrando hijos bajo SU tarea mediante proyectos wrapper. Abre el pane de dagr sobre ese fichero y ves los tres niveles (Nyx → orquestadores → trabajadores) en vivo.
- Grabado jamás rompe ni retrasa una tool: writes tmp→rename serializados, errores → warning y seguir; `dagr check --strict` sobre el tmp como validación blanda si el binario está (PATH o plugin instalado).
- Config: `herdr_dagr: false` apaga todo (ni ficheros ni inyección); `PI_HERDR_DAGR_STATE_DIR` reubica el estado (tests/nichos). `/dispatch` muestra ambos flags (readonly).

## Install

```
pi install github:kcurtet/pi-herdr
```

o copia/symlink a `~/.pi/agent/extensions/` (el dir de la extensión pasa a llamarse `pi-dispatch` tras el rename; ver Migración).

## Migración desde pi-herdr (spec 009)

El paquete se renombró (`pi-herdr` → `pi-dispatch`) con rename limpio, sin aliases:

- **Tools**: `herdr_dispatch`/`herdr_prompt`/`herdr_read`/`herdr_stop`/`herdr_agents`/`herdr_watch`/`herdr_unwatch` → `dispatch`/`dispatch_prompt`/`dispatch_read`/`dispatch_stop`/`dispatch_agents`/`dispatch_watch`/`dispatch_unwatch`. Un prompt que use los nombres viejos recibe "tool desconocida" — el AGENTS.md que orqueste con estas tools (p.ej. el global de `~/.pi/agent/AGENTS.md`) hay que actualizarlo a mano: es FUERA de este repo.
- **Comando**: `/herdr` → `/dispatch` (mismos subcomandos config/reset).
- **Config**: se lee de `$PI_HOME/extensions-config/pi-dispatch.json`; si no existe, cae al legacy `pi-herdr.json` (misma shape, cero pérdida — se escribe el nuevo en el primer `/dispatch config|reset`; con ambos, el nuevo gana y el legacy se ignora con warning). No hay que copiar nada a mano.
- **Env**: `PI_HERDR_SCOPE=global` sigue funcionando (legacy); la nueva es `PI_DISPATCH_SCOPE`.
- **Sesiones vivas**: los entries de sesión persistían `herdr-dispatch-*`; el restore acepta AMBOS nombres (`dispatch-*` nuevo), así que un resume tras el upgrade no pierde despachos ni deja tabs/worktrees huérfanos.
- **Dagr**: la auto-exención de hijos pasa a resolverse como `pi-dispatch` (reinstala con el nombre nuevo para que la resolución por `packages[]`/`extensions` del settings la encuentre). Los flags `herdr_dagr`/`herdr_dagr_children` y el state dir no cambian.
- **Dónde reinstalar**: `pi install github:kcurtet/pi-herdr` sigue siendo la URL del repo (el repo no cambia de nombre); tras el install, el dir de la extensión pasa a llamarse `pi-dispatch`. Si tenías copia/symlink manual, renómbralo.

## Dev

```
npm install
npm test        # vitest — suite completa (seams RunFn/spawnWait, sin herdr real)
npm run typecheck
```

Carga local: `pi --extension .`

## Tracker

Specs, tickets y minors viven en [GitHub Issues](https://github.com/kcurtet/pi-herdr/issues).
