# Plan de implementación: Backend local (agente pi headless vía RpcClient)

> Ejecutar con la skill `executing-plans`, tarea a tarea. Pasos con checkbox `- [ ]`.

**Objetivo:** `dispatch` funciona sin herdr: cada despacho con backend local arranca un hijo pi en modo RPC (RpcClient), con settle como evento, steering, interrupción, rondas keepOpen, lectura y dialogs respondibles — paridad de ciclo de vida con herdr.

**Arquitectura:** Prefactor seam: interfaz `Backend` que absorbe las operaciones herdr que hoy llaman dispatch/settle/watch a pelo (expand-contract: nace con las DOS implementaciones, los call sites migran). `LocalBackend` spawn un RpcClient por despacho y traduce eventos RPC a `WatchEvent` del settle pipeline existente. Registry, settle pipeline y worktree/setup no cambian de forma.

**Stack:** TypeScript, `RpcClient` de `@earendil-works/pi-coding-agent` (peerDep; ejemplos en `<install>/examples/rpc-client.ts`), vitest con fake de cliente.

**Spec:** `docs/specs/010-backend-local/spec.md` — el plan argumenta desde ella. Referencias RPC: `<install>/docs/rpc.md`, `rpc-commands.md`, `rpc-extension-ui.md`, `json.md` (resuélvelas bajo `/home/kx/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-coding-agent/`).

## Restricciones globales

- Backend herdr: comportamiento byte-idéntico (regresión cero — la suite actual pasa sin retoques semánticos; solo seam wiring).
- El hijo local: env = MERGE de `process.env` SIN `HERDR_ENV` + env de linaje DAGR; piArgs del pipeline idénticos; SIN la exención `-e` del state ext (no hay watcher herdr).
- `topology` con backend local → error temprano (cero side effects).
- Listener de settle armado ANTES de enviar el prompt (patrón promptAndWait — evita la carrera con settles rápidos).
- Dialog: sin enrutar la respuesta, un dialog bloquea el settle para siempre — `dispatch_prompt` sobre despacho con dialog pendiente responde el dialog (D7).
- Resume: records locales restaurados → gone + cleanup conservador del worktree, sin watcher (D9).
- Mensajes en español, tono del repo. Suite + typecheck verdes tras cada tarea.

## Foco de revisión

- Regresión herdr (R7): la suite pasa sin cambios semánticos tras el seam (T1).
- Race del settle rápido: listener antes que prompt (T2) — test con fake que settlea inmediatamente.
- Env del hijo: `HERDR_ENV` ausente aunque el padre esté en herdr (T2) — test explícito de env del spawn.
- Crash del hijo → gone + registry limpio (T2/T3).
- Dialog colgado → blocked con pregunta + id; `dispatch_prompt` enruta `extension_ui_response` (T4).

### Tarea 1 (prefactor): Seam `Backend` + `HerdrBackend`

**Ficheros:**
- Crear: `src/backend.ts` (interfaz + `HerdrBackend`)
- Modificar: `src/dispatch.ts`, `src/settle.ts`, `src/global.ts`/`index.ts` (wiring), `tests/helpers.ts`
- Test: la suite existente SIN cambios semánticos (el gate de la tarea es regresión cero)

**Interfaces:**
- Produce `Backend` (src/backend.ts):
```ts
export interface BackendTarget { paneId: string; targetId: string }
export interface Backend {
  createTarget(o: { topology: "tab" | "pane" | "workspace"; cwd: string; label: string; workspace?: string; pane?: string; env?: Record<string, string> }): Promise<BackendTarget>;
  startAgent(o: { name: string; kind: string; paneId: string; piArgs: string[]; env?: Record<string, string> }): Promise<void>;
  promptAgent(name: string, text: string): Promise<"submitted" | "blocked">;
  readAgent(name: string, lines?: number): Promise<string>;
  interrupt(name: string): Promise<void>;
  agentStatus(name: string): Promise<{ status?: string; error?: Error }>;
  liveNames(): Promise<Set<string>>;
  armWatch(name: string, onEvent: (ev: WatchEvent) => void): WatchHandle;
  closeTarget(rec: { topology: string; targetId: string }): Promise<void>;
}
```
- `DispatchDeps` gana `backend: Backend`; los call sites de dispatch.ts/settle.ts (createTarget/agentStart/agentPrompt/agentRead/agentSendKeys/safeAgentStatus/closeTarget/liveNames/arm del watcher) consumen la interfaz. `HerdrBackend` envuelve las funciones actuales de herdr.ts (cero lógica nueva). makeDeps de tests inyecta un HerdrBackend sobre fakeRun (helper).

- [ ] **Paso 1: test de cableado (rojo leve)** — un test nuevo que despacha vía `deps.backend` mock mínimo (assert: dispatch llama createTarget→startAgent→promptAgent en orden). El resto de la suite sigue pasando (regresión cero es el gate, no tests nuevos).
- [ ] **Paso 2: verificar fallo** (`npx vitest run tests/dispatch.test.ts` — backend no existe en deps).
- [ ] **Paso 3: implementar** — interfaz + HerdrBackend + wiring; los wrappers de herdr.ts NO se tocan.
- [ ] **Paso 4: verde completo sin cambios semánticos** — `npx vitest run && npm run typecheck`.
- [ ] **Paso 5: commit** `feat(backend): seam Backend + HerdrBackend (prefactor spec 010 D1)` + ledger task 1.

### Tarea 2: `LocalBackend` — spawn + settle + auto-close (dispatch sin herdr)

**Ficheros:**
- Crear: `src/local-backend.ts`
- Modificar: `src/herdr.ts` (resolveBackend ya NO lanza LOCAL_PENDING — devuelve `{mode:"local"}`), `src/dispatch.ts` (routing herdr|local + error de topology en local), `index.ts` (wiring: LocalBackend; description de la tool dispatch reescrita backend-aware), `tests/helpers.ts` (fake RpcClient)
- Test: `tests/local-backend.test.ts`, `tests/dispatch.test.ts` (bloque local)

**Interfaces:**
- Produce `LocalBackend`:
```ts
export interface RpcClientLike {
  prompt(text: string, o?: { streamingBehavior?: string }): Promise<unknown>;
  steer(text: string): Promise<{ disposition?: string }>;
  abort(): Promise<unknown>;
  getLastAssistantText(): Promise<string | undefined>;
  extensionUiResponse(id: string, response: string): Promise<unknown>; // nombre exacto según docs
  on(event: string, cb: (ev: unknown) => void): () => void; // suscripción única que cubra agent_settled (+ dialog request)
  kill(): Promise<void> | void;
}
export function makeLocalBackend(spawnRpc: (o: { cwd: string; args: string[]; env: Record<string, string> }) => RpcClientLike): Backend
```
- El spawn REAL: `RpcClient` con `args: ["--mode", "rpc", ...piArgs]`, cwd, env (merge sin HERDR_ENV + DAGR). El seam `spawnRpc` es lo que tests inyectan.

- [ ] **Paso 1: tests rojos** — (a) dispatch sin `HERDR_ENV` + sin config: spawnRpc llamado con args = piArgs del pipeline + env SIN HERDR_ENV (aunque el padre lo tenga), listener armado ANTES del prompt (fake que settlea al instante), settle-event llega al settleFor, auto-close = kill; (b) topology con local → error temprano cero side effects; (c) resolveBackend `auto` sin env → `{mode:"local"}` (sin throw); (d) fake que settlea inmediatamente (race).
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar** — LocalBackend: paneId/targetId sintéticos (`local:<name>`), armWatch = suscripción a `agent_settled` → WatchEvent {kind:"settled", state, output: getLastAssistantText}, crash/desconexión → {kind:"gone"}; dispatch: gate topology local; piArgs SIN exención state ext (LocalBackend ignora el -e si viniera — mejor: buildPiArgs con opts que la omita... NO: más simple, el local backend recibe los piArgs ya filtrados por dispatch según backend).
- [ ] **Paso 4: verde** — `npx vitest run && npm run typecheck` + smoke manual OPCIONAL documentado (dispatch real sin herdr con `PI_HERDR_ENV` unset desde un pi -p) — si lo haces, guardar la salida en el ledger.
- [ ] **Paso 5: commit** `feat(local): backend local RpcClient — spawn, settle-event, auto-close (spec 010 D2/D3/D8)` + ledger task 2.

### Tarea 3: Rondas — steer/abort/interrupt, keepOpen, read, stop, status

**Ficheros:**
- Modificar: `src/local-backend.ts`, `src/dispatch.ts` (promptAgent/interrupt routing), `src/settle.ts` (close local = kill), `index.ts` (dispatch_prompt/read/stop ya operan vía Backend)
- Test: `tests/local-backend.test.ts`, `tests/dispatch.test.ts`

**Interfaces:**
- `promptAgent` local: turno activo → `steer`; idle → `prompt`. `interrupt(name)` local = `abort` (mismo contrato honesto que el esc de herdr: fallo reportado, no lanzado).
- `keepOpen` local: settle NO mata al hijo; `dispatch_stop` = kill + limpieza; grace anti-cierre igual.

- [ ] **Paso 1: tests rojos** — working → steer llamado (no prompt); idle → prompt; `interrupt:true` → abort+steer en orden y fallo de abort sin throw; keepOpen: settle no mata, segunda ronda por el MISMO cliente (no re-spawn); stop → kill + record closed; read → getLastAssistantText; agentStatus local = estado del turno por eventos.
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar.**
- [ ] **Paso 4: verde.**
- [ ] **Paso 5: commit** `feat(local): rondas locales — steer/abort, keepOpen, read/stop/status (spec 010 D4/D5/D6)` + ledger task 3.

### Tarea 4: Dialogs — blocked respondible vía dispatch_prompt

**Ficheros:**
- Modificar: `src/local-backend.ts` (detección del dialog request → evento blocked con pregunta + id), `src/dispatch.ts` (promptAgent con dialog pendiente → extension_ui_response)
- Test: `tests/local-backend.test.ts`

- [ ] **Paso 0: leer** `rpc-extension-ui.md` del install de pi: nombre exacto del evento de dialog request y del comando de respuesta; fijar los nombres reales en RpcClientLike (ledger ruling si difieren de lo supuesto).
- [ ] **Paso 1: tests rojos** — dialog request durante turno → WatchEvent blocked con pregunta textual + id + mensaje al orquestador; `dispatch_prompt` sobre despacho con dialog pendiente → `extensionUiResponse(id, texto)` (no steer); dialog resuelto → el turno continúa hasta settle.
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar** (D7).
- [ ] **Paso 4: verde.**
- [ ] **Paso 5: commit** `feat(local): dialogs RPC respondibles vía dispatch_prompt (spec 010 D7)` + ledger task 4.

### Tarea 5: Resume backend-aware + board + dagr + README + cierre

**Ficheros:**
- Modificar: `index.ts` (session_start/reconcile: records locales → gone + cleanup conservador, sin herdr list para ellos), `src/board.ts` (records locales: status del registry, no herdr), `src/dagr.ts` (guard de activación del hijo: DAGR_RUN-present en vez de HERDR_ENV — ver spec 009/010 rulings), `README.md`
- Test: `tests/index.test.ts`, `tests/board.test.ts`, `tests/dagr.test.ts`

- [ ] **Paso 1: tests rojos** — resume con entries locales live → gone + worktree cleanup conservador + SIN llamada a herdr (sin binario funciona); board pinta agentes locales con status del registry; dagr recorder se activa con DAGR_RUN sin HERDR_ENV.
- [ ] **Paso 2: verificar fallo**.
- [ ] **Paso 3: implementar** (D9 + D2 dagr).
- [ ] **Paso 4: verde + README** (sección backend local: config backend, forzado, diferencias con herdr — sin pane/topología/visibilidad, dialogs, límites) + cierre: `npx vitest run && npm run typecheck`.
- [ ] **Paso 5: commit** `feat(local): resume gone+cleanup, board y dagr locales + README (spec 010 D9/D2)` + ledger task 5 + cierre del plan.
