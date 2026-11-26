# Spec 009 — Rename a pi-dispatch y detección de entorno

## Contexto

pi-herdr nació acoplado a herdr: nombre de paquete, tools `herdr_*`, comando `/herdr`, config en `pi-herdr.json`, env `PI_HERDR_SCOPE`. El programa 009–011 lo convierte en **pi-dispatch**: orquestación de agentes con dos backends (herdr visible; local headless en spec 010) y una capa de arquetipos (spec 011). Esta spec pone el nombre honesto y la resolución de entorno; el backend local NO se implementa aquí.

Hechos verificados en vivo:
- Toda la ejecución ya va por la `RunFn` inyectable (seam existente); lo herdr-específico son topología, ciclo de vida del agente y watcher.
- El state ext `herdr-agent-state.ts` lo instala **herdr**, no esta extensión: se referencia por su nombre, no se renombra.
- La auto-exención de dagr resuelve la extensión por nombre `"pi-herdr"` (spec 005 D2b): tras el rename, el nombre pasa a ser `"pi-dispatch"` y el install del usuario también.
- Hoy `assertHerdrEnv` corta el dispatch sin `HERDR_ENV=1`: no hay modo sin herdr (llega en 010).

Decisiones del humano: rename limpio con migración (sin aliases de tools), detección auto por entorno con override en config, 3 specs secuenciales construidas tras el merge de 008.

## Intención

Que la extensión se llame y se comporte como lo que es: un dispatcher de agentes con backend configurable. Renombrar TODO el surface propio, migrar la config legacy y resolver el backend de la sesión (auto por señal de entorno, forzable por config).

## Objetivos

1. Rename de surface: paquete `pi-dispatch`; tools `dispatch`, `dispatch_prompt`, `dispatch_read`, `dispatch_agents`, `dispatch_stop`; comando `/dispatch`; prefijo de mensajes `pi-dispatch:`.
2. Config: `$PI_HOME/extensions-config/pi-dispatch.json`. Fallback de LECTURA del legacy `pi-herdr.json` cuando el nuevo no existe (misma shape, cero pérdida de defaults); escrituras SIEMPRE al nuevo. Si existen ambos, el nuevo gana y el legacy se ignora con warning informativo.
3. Env: `PI_DISPATCH_SCOPE` (spec 004) con `PI_HERDR_SCOPE` aceptado como legacy.
4. Detección de backend: key `backend: "auto" | "herdr" | "local"` en config (builtin `auto`). `auto` = herdr si `HERDR_ENV=1`, si no local. `herdr` forzado sin `HERDR_ENV` → error claro ANTES de side effects. `local` → error claro "backend local aún no implementado (spec 010)" hasta que 010 aterrice.
5. El gate de dispatch se vuelve backend-aware: `assertHerdrEnv` se sustituye por la resolución de backend (D2), con el mismo contrato de cero side effects previos.

## No-objetivos

- Implementar el backend local (010) o `dispatch_agent` (011).
- Aliases/deprecación de las tools viejas: rename limpio.
- Renombrar el state ext de herdr (fichero de herdr; se referencia igual).
- Migrar las specs históricas (001–008) ni su histórico de git.

## Decisiones de Implementación

**D1 — Superficie del rename**: package.json (`name`), registro de tools y sus `$id`/descripciones (incluye `herdr_watch`/`herdr_unwatch` del scope global → `dispatch_watch`/`dispatch_unwatch`), comando `/dispatch` (label y help), prefijo de mensajes de error, README (título, install como `pi-dispatch`, secciones), config path, env var. Los tests que aserten strings `pi-herdr`/`herdr_`/`/herdr` se actualizan en la misma tarea (son parte del rename, no deuda). **Dual-read de customTypes**: los session entries persisten `herdr-dispatch-record`/`herdr-dispatch-close`/`herdr-dispatch-event`; tras el rename se escribe el nombre nuevo y el reader acepta AMBOS (sin dual-read, el resume de sesiones vivas tras el upgrade pierde despachos y deja tabs/worktrees huérfanos).

**D2 — Resolución de backend**: función pura `resolveBackend(env, config)` → `{ mode: "herdr" | "local", origin }` + error descriptivo en los casos de fuerza inválida. La usa el dispatch en sustitución de `assertHerdrEnv`. El resto del flujo (por ahora herdr-only) no cambia: el seam de ciclo de vida COMPLETO (interfaz Backend) se extrae en 010, cuando exista la segunda implementación — no se especula interfaz sin consumidor.

**D3 — Migración de config**: al cargar, si `pi-dispatch.json` no existe y `pi-herdr.json` sí → leer el legacy (sus defaults y warnings cuentan igual). No se auto-escribe el nuevo (se escribe en el primer `/dispatch config|reset`). Ambos presentes → nuevo gana, warning "config legacy pi-herdr.json ignorada".

**D4 — Exención dagr**: el nombre auto-eximido pasa de `"pi-herdr"` a `"pi-dispatch"` (resolución por packages[]/extensions del settings del usuario tras reinstalar con el nombre nuevo). El README de install indica el rename del dir de la extensión.

**D5 — Scope global**: `PI_DISPATCH_SCOPE=global` (legacy `PI_HERDR_SCOPE` aceptado). El modo global sigue siendo herdr-only: con backend efectivo local, las tools globales informan "requiere herdr" en vez de cascar.

## Queda a criterio del builder

- Orden de tareas del plan (rename mecánico primero vs detección primero).
- Wording exacto de los nuevos errores, tono del repo.
- Cómo testear el fallback de config legacy (fixture de ficheros temporales, patrón existente de config.test.ts).

## Requisitos

- R1. Sin config: dispatch dentro de herdr funciona igual que hoy (backend auto → herdr).
- R2. Sin `HERDR_ENV` y sin config: el error menciona backend local como pendiente (spec 010) — no el mensaje actual de "requiere herdr".
- R3. Config `backend: "herdr"` sin `HERDR_ENV` → error temprano, cero side effects.
- R4. Config legacy `pi-herdr.json` (sin nueva) → mismos defaults efectivos que antes del rename.
- R5. Ambas configs → nueva gana + warning.
- R6. Tools renombradas: ningún identificador `herdr_*` queda registrado; `/dispatch` responde como respondía `/herdr`.
- R7. `PI_HERDR_SCOPE=global` legacy sigue activando el modo global.

## Criterios de aceptación (Given/When/Then)

- GIVEN sesión dentro de herdr sin config WHEN dispatch THEN flujo byte-idéntico al actual (mismas calls herdr).
- GIVEN `HERDR_ENV` unset sin config WHEN dispatch THEN error que nombra el backend local como no disponible aún.
- GIVEN config `{backend: "herdr"}` y sin `HERDR_ENV` WHEN dispatch THEN error antes de cualquier llamada herdr.
- GIVEN solo `pi-herdr.json` con `{defaults: {skills: true}}` WHEN `/dispatch` THEN status muestra skills true con origen config.
- GIVEN ambas configs WHEN load THEN defaults del nuevo + warning de legacy ignorada.
- GIVEN prompt que usa `herdr_dispatch` WHEN la tool ya no existe THEN error de tool desconocida (el rename es limpio; el AGENTS.md del usuario se actualiza fuera del repo).

## Casos límite

- Config legacy corrupta → mismo tratamiento que hoy (warning, ignora).
- `backend` con valor inválido en config → warning y builtin `auto`.
- Rename con config legacy DAGR flags (`herdr_dagr`) → migran igual (mismo fallback de fichero).
- Env `PI_HERDR_SCOPE` y `PI_DISPATCH_SCOPE` ambos → gana el nuevo.

## Preguntas abiertas

Ninguna material.
