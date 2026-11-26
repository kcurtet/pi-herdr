# Spec 010 — Backend local: agente pi headless vía RpcClient

## Contexto

Con spec 009, pi-dispatch resuelve su backend (`auto|herdr|local`) pero solo herdr está implementado. Esta spec aterriza el backend local: cada despacho arranca un **hijo pi en modo RPC** headless y persistente, con paridad de ciclo de vida con herdr (settle como evento, steering, interrupción, rondas multi-turno con keepOpen, lectura de salida).

Hechos verificados en vivo (docs de pi 1.6.1, `cli-integration.md` / `rpc-commands.md` / `json.md`):
- `RpcClient` se exporta del propio paquete `@earendil-works/pi-coding-agent` (peerDependency actual, disponible desde la 1.4.0 con opciones de env/args/cwd — verificado): arranca el hijo RPC, correlaciona requests, expone comandos tipados y entrega eventos (`agent_settled`).
- Comandos disponibles: `prompt` (con `streamingBehavior: steer|followUp`), `steer` (encola mientras corre), `abort` (corta el tool call en curso — equivalente al esc de herdr), `set_model`, `get_last_assistant_text`, `get_entries`, `clear_queue`.
- Los dialogs de extensiones forman un subprotocolo request-response; capacidades TUI-only quedan degradadas fuera del modo interactivo.
- `promptAndWait()` instala el listener antes de enviar (evita la carrera con settles rápidos) — patrón a copiar.

## Intención

`dispatch` usable fuera de herdr: mismas tools, mismas promesas (settle llega como evento, no polling), con visibilidad cero (sin pane) pero ciclo de vida completo. herdr deja de ser requisito y pasa a ser el backend "visible".

## Objetivos

1. Extracción del seam **Backend** (interfaz de ciclo de vida: crear target, arrancar agente, promptear, leer, vigilar settle, cerrar) con herdr como implementación existente — expand-contract: la interfaz nace con las DOS implementaciones, los call sites migran a la interfaz.
2. Backend local: spawn de hijo RPC por despacho con los piArgs del pipeline (skills/extensions/contextFiles/appendSystemPrompt de spec 002/008, idénticos).
3. Paridad de tools en local: `dispatch` (spawn + prompt + settle-event), `dispatch_prompt` (steer; `interrupt: true` → `abort` + steer), `dispatch_read` (`get_last_assistant_text`/entries), `dispatch_stop` (shutdown), `dispatch_agents` (registry).
4. `keepOpen` en local: el hijo sobrevive al settle y acepta rondas; sin keepOpen, settle → shutdown + cierre del despacho.
5. Registro y board: los agentes locales viven en el registry con status derivado de eventos (working = turno activo); el board los pinta junto a los de herdr. Resume: records locales restaurados → gone + cleanup (D9).

## No-objetivos

- Visibilidad/pane/topología en local (no existe: `topology` con backend local → error temprano).
- Modo global para agentes locales (la vigilancia de ajenos sigue siendo herdr-only).
- Cambiar el settle pipeline ni la forma de los eventos al orquestador (mismo contrato message-driven).
- Diálogos interactivos de extensiones en el hijo (documentar degradación, no emular UI).

## Decisiones de Implementación

**D1 — Seam Backend**: interfaz con las operaciones que hoy hacen tabCreate/paneSplitRight/workspaceCreate, agentStart, agentPrompt, agentRead, agentSendKeys(esc), closeTarget y armado de watcher — Y las que el settle pipeline y stopDispatch llaman por su cuenta (closeTarget, safeAgentStatus): hoy apuntan directo a herdr.ts y deben absorberse a la interfaz (el registry sí es ya agnóstico). La implementación herdr envuelve lo existente (cero cambio de comportamiento); la local usa RpcClient. El dispatch y las tools de ronda consumen la interfaz.

**D2 — Spawn local**: hijo por despacho con cwd (worktree si aplica), piArgs del pipeline, y env de linaje DAGR_* igual que el create de topología herdr. El env del hijo es MERGE sobre `process.env` EXCEPTO `HERDR_ENV` (stripped: los dispatches anidados del hijo resuelven local, no intentan abrir tabs en el herdr del usuario). La activación del recorder dagr del hijo pasa de guard `HERDR_ENV` a guard `DAGR_RUN`-present (decisión del builder-check: el hijo local no lleva HERDR_ENV y debe grabar su subárbol igual). El setup de worktree es backend-agnóstico (ya corre por `run("git")`/`run("bash")` — verificado). Name: colisiona solo contra el registry local (no hay herdr live names).

**D3 — Settle y cierre**: listener de `agent_settled` (instalado ANTES de enviar el prompt, patrón promptAndWait) → mismo pipeline de settle del orquestador. Auto-close = shutdown del hijo. Muerte inesperada del hijo (crash, kill externo) → evento gone equivalente + limpieza del registry.

**D4 — Steering e interrupción**: `dispatch_prompt` en local = comando `steer` si hay turno activo, `prompt` si idle; `interrupt: true` = `abort` + steer (equivalente atómico del prompt+esc de herdr, spec 006). El mensaje al orquestador es el mismo contrato honesto (prompt dentro, fallo del abort reportado sin lanzar).

**D5 — Read**: `dispatch_read` local = `get_last_assistant_text` (default) con fallback a `get_entries` para detalle; misma forma de salida que herdr_read (texto del agente, no JSON crudo).

**D6 — Watcher/status**: no hay `herdr agent wait`; el WatchHandle local es la suscripción a eventos del hijo (stop = desuscribir + shutdown si el despacho se abandona). `safeAgentStatus` equivalente: working = turno activo reportado por eventos.

**D7 — blocked y dialogs RPC**: los dialogs de extensiones del hijo bloquean hasta un `extension_ui_response` con su id — un steer NO los responde, y sin respuesta el settle JAMÁS llega (riesgo real de hijo colgado). El backend local detecta el dialog request (evento rpc-extension-ui), emite blocked con la pregunta textual y su id, y `dispatch_prompt` al despacho bloqueado ENRUTA el texto como `extension_ui_response(id, texto)`. Sin dialog pendiente, `dispatch_prompt` es steer/prompt normal.

**D8 — Detección (cierra 009 D2)**: `backend: local` deja de ser error y pasa a implementarse; `auto` sin `HERDR_ENV` elige local. Dentro de herdr, config `local` fuerza hijos headless (el caso "forzar pi en bg" del humano).

**D9 — Resume (decisión del builder-check)**: los hijos locales NO sobreviven a la sesión padre (stdin EOF los mata). Al resume, todo record local restaurado se marca gone + cleanup conservador del worktree, sin re-arm de watcher. El reconcile de session_start se vuelve backend-aware (hoy llama `herdr agent list`: sin binario herdr lanzaría y los records quedarían "live" sin vigilancia).

## Queda a criterio del builder

- Estructura exacta de la interfaz Backend (nombres de métodos, dónde vive el módulo).
- Reconexión/reintento ante caída del hijo (v1: evento gone, sin respawn automático).
- Límite de hijos concurrentes (v1: sin límite propio, documentar coste).
- Tests: RpcClient falso (seam) siguiendo el patrón RunFn/fakeRun existente.

## Requisitos

- R1. Dispatch con backend local: spawn + prompt + settle-event + auto-close sin herdr binario presente.
- R2. `dispatch_prompt` con steer durante turno activo y prompt en idle; `interrupt:true` = abort+steer.
- R3. `dispatch_read` devuelve el último texto del asistente.
- R4. keepOpen: hijo vivo tras settle, ronda nueva funciona, `dispatch_stop` lo cierra.
- R5. Crash del hijo → evento gone + registry limpio.
- R6. worktree+setup idéntico al flujo herdr (mismo cwd para el hijo).
- R7. Backend herdr: suite actual byte-idéntica en comportamiento (regresión cero).
- R8. `topology` con local → error temprano, cero side effects.

## Criterios de aceptación (Given/When/Then)

- GIVEN `HERDR_ENV` unset + sin config WHEN dispatch THEN hijo RPC arranca, el settle llega como evento con la salida del agente.
- GIVEN turno activo WHEN `dispatch_prompt` THEN steer encolado, misma respuesta de contrato que herdr.
- GIVEN turno activo WHEN `dispatch_prompt interrupt:true` THEN abort + steer; el fallo del abort NO lanza.
- GIVEN keepOpen y settle WHEN nueva ronda THEN el MISMO hijo responde (no re-spawn).
- GIVEN hijo muerto externamente WHEN listener WHEN evento gone y registry sin el despacho.
- GIVEN config `{backend: "local"}` dentro de herdr WHEN dispatch THEN hijo headless (sin tab).
- GIVEN topology "pane" y backend local WHEN dispatch THEN error antes de crear nada.

## Casos límite

- Hijo que settlea antes de que el listener arme (race) → patrón promptAndWait (suscribir antes de promptear).
- piArgs con `-e` state ext de herdr en local → el state ext habla con herdr; en local se omite la exención (sin watcher herdr que necesitarla).
- Output enorme → get_entries paginado, no volcar todo al mensaje del settle (tail como hoy).
- Config backend "local" + tools globales → informan "requiere herdr".
- Env DAGR sin herdr → el hijo registra el grafo igual (dagr es agnóstico del transporte).

## Preguntas abiertas

Ninguna material.
