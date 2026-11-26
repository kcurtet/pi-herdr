# Spec 008 — Context files y system prompt del agente despachado

## Contexto

Desde spec 002 los agentes despachados nacen "limpios" en skills y extensiones (builtin `false`), pero pi sigue descubriendo **context files**: `AGENTS.md`/`CLAUDE.md` del agent dir (`~/.pi/agent/AGENTS.md`), del cwd del agente y de sus padres. El AGENTS.md global de este setup contiene el **rol de orquestador** ("descompón, delega, ejecuta directo solo lo puntual"), así que cada worker recibe instrucciones de NO trabajar — contraproducente y silencioso: nadie lo pidió, nadie lo ve.

Hechos verificados en vivo (código de pi 1.6.1, `dist/core/resource-loader.js` y `dist/cli/args.js`):
- La CLI de pi soporta el control nativo: `--no-context-files`/`-nc` (mata TODO el discovery de context files, global y de proyecto — no existe selectivo), `--system-prompt <text>` (reemplaza la base) y `--append-system-prompt <valor>` (repetible; si el valor es un path existente, pi lee el fichero; si no, lo toma como texto literal).
- Los context files se inyectan como sección `project_context` del system prompt; el append va como sección `addendum`.
- Con valor CLI de `--append-system-prompt`, el discovery de `APPEND_SYSTEM.md` se ignora (la fuente CLI gana; no se combinan).
- El passthrough `herdr agent start ... -- <piArgs>` viaja como argv puro: textos largos con espacios son seguros.

La decisión del humano (ronda de preguntas, aceptada): **limpio por defecto**, **persona = prompt default de pi** (sin preámbulo worker opinionado de herdr) y **passthrough opt-in de prompt custom**.

## Intención

Que el agente despachado trabaje con el system prompt que el dispatcher elige, no con el que hereda por accidente: por defecto el coding-assistant prompt de pi sin ningún AGENTS.md; opt-in para reactivar la herencia de context files y para appendar un prompt custom (texto o fichero).

## Objetivos

1. `contextFiles?: boolean` — `false` → `--no-context-files`; `true` → sin flag (discovery nativo íntegro). Default builtin `false` (cambio de comportamiento intencional).
2. `appendSystemPrompt?: string` — valor no vacío → `--append-system-prompt <valor>`; passthrough literal (pi resuelve fichero-vs-texto). Ausente → sin flag.
3. Ambos con jerarquía **param de la tool > config persistida > builtin** (pipeline de defaults de spec 002, sin pipeline nuevo).
4. Gate kind≠pi: cualquiera de los dos especificados (por param O config) con `kind` distinto de `"pi"` → error temprano, mismo patrón que D4 de spec 002.
5. `/herdr` cubre las dos keys nuevas: status con origen, wizard, set directo y reset.

## No-objetivos

- Reemplazo total del system prompt base (`--system-prompt`): rompe las secciones de tool-use que pi inyecta; v1 solo append.
- Context files selectivos (repo sí, global no): pi no lo soporta y no lo vamos a emular.
- Escribir o distribuir prompts worker desde herdr: quien quiera una persona custom la escribe y la pasa (texto o path).
- Afectar a kinds ≠ pi: sus mecanismos de contexto (CLAUDE.md etc.) quedan como están.

## Decisiones de Implementación

**D1 — `contextFiles`**: booleano simple en param/config/defaults. `false` (builtin) añade `--no-context-files` a los piArgs; `true` no añade nada. Validación de config: boolean, valor inválido → ignorado con warning (patrón existente).

**D2 — `appendSystemPrompt`**: string no vacío en param/config/defaults (builtin: ausente). Añade `--append-system-prompt <valor>` exactamente una vez. El valor NO se resuelve ni valida desde herdr: passthrough intacto (pi trata path-existente como fichero y el resto como literal — comportamiento verificado). String vacío o whitespace-only en param → error temprano; en config → ignorado con warning. V1: un solo valor (pi soporta repetible, no lo exponemos).

**D3 — Composición con el flag de skills/extensions**: ambos flags nuevos viajan por el mismo `buildPiArgs` (el input de resolución se ensancha a los defaults completos). Orden determinista: flags de skills, luego extensiones, luego `--no-context-files`, luego `--append-system-prompt` (el orden es irrelevante para pi; lo fijo por testeabilidad). Composición libre: `contextFiles: true` + append custom es válido (append + context files heredados conviven).

**D4 — Gate kind≠pi**: si `contextFiles` o `appendSystemPrompt` vienen especificados (param o config explícita) y el kind efectivo no es `"pi"` → error antes de crear nada, reutilizando el error existente de skills/extensions (mismo mensaje, añadiendo los keys nuevos a la lista).

**D5 — `/herdr`**: las keys nuevas se añaden al status, wizard y set directo. `contextFiles` se comporta como cualquier boolean (true/false). `appendSystemPrompt` acepta texto/path; borrarlo (volver a ausente) vía `reset appendSystemPrompt` o `config appendSystemPrompt none` — la forma exacta queda al builder siguiendo el patrón de reset existente. El status muestra origen (config/builtin) igual que el resto.

**D6 — Visibilidad y documentación del trade-off**: los piArgs resultantes ya viajan en `DispatchRecord` y `herdr_agents` los pinta — cero trabajo extra, solo verificar que salen. El README/documentación de la tool debe documentar el cambio de default y el trade-off: `false` mata TAMBIÉN los AGENTS.md del repo/worktree (convenciones de proyecto); quien los quiera los mete en la task o pasa `contextFiles: true` (que arrastra también el global). `AGENTS.override.md` NO es alternativa (reemplaza solo en su mismo directorio).

## Queda a criterio del builder

- Estructura interna del ensanchado de `buildPiArgs` y sus tipos (Pick vs objeto completo).
- UX exacta del wizard para `appendSystemPrompt` (input libre vs selección de ficheros).
- Wording de errores y warnings, manteniendo el tono existente.
- Tests: seguir la suite de `buildPiArgs` existente (unit sobre los args) + casos de gate y de merge de defaults.

## Requisitos

- R1. Dispatch sin params y sin config → piArgs contienen `--no-context-files`; nada de `--append-system-prompt`.
- R2. `contextFiles: true` → piArgs SIN `--no-context-files` (discovery nativo).
- R3. `appendSystemPrompt: "/path/prompt.md"` o `"texto literal"` → piArgs contienen `--append-system-prompt <valor>` intacto.
- R4. `contextFiles: true, appendSystemPrompt: "x"` juntos → ambos flags correctos (composición).
- R5. Cualquiera de los dos especificado con `kind: "claude"` → error temprano, cero side effects.
- R6. `/herdr config contextFiles true` + dispatch sin params → SIN `--no-context-files`; param `contextFiles: false` gana a la config.
- R7. `/herdr` status muestra los defaults efectivos con origen, incluyendo las keys nuevas.
- R8. Config inválida (`contextFiles: "si"`, `appendSystemPrompt: ""`) → ignorada con warning, dispatch NO rompe.
- R9. `herdr_agents` muestra los flags nuevos en la línea del agente (vía piArgs ya persistidos).

## Criterios de aceptación (Given/When/Then)

- GIVEN sin config WHEN dispatch por defecto THEN piArgs incluyen `--no-context-files` y NO incluyen `--append-system-prompt`.
- GIVEN param `contextFiles: true` THEN piArgs sin el flag (herencia íntegra de context files).
- GIVEN param `appendSystemPrompt: "Eres un revisor meticuloso"` THEN `agent start` recibe `-- --no-context-files --append-system-prompt "Eres un revisor meticuloso"`.
- GIVEN param `appendSystemPrompt` vacío/whitespace THEN error antes de crear topología.
- GIVEN config `{contextFiles: true}` + param `appendSystemPrompt: "x"` + kind por defecto THEN flags: append presente, sin `-nc`.
- GIVEN param `contextFiles: true` con `kind: "gemini"` THEN error temprano (mismo patrón que skills con kind≠pi).
- GIVEN config `{appendSystemPrompt: "texto largo con espacios"}` THEN el valor llega entero al passthrough (argv, sin quoting).
- GIVEN config inválida en las keys nuevas WHEN `/herdr` THEN warning visible y dispatch con defaults builtin.

## Casos límite

- `appendSystemPrompt` que es path inexistente → passthrough tal cual: pi lo tratará como texto literal (no es error de herdr).
- Param `appendSystemPrompt` + usuario con `APPEND_SYSTEM.md` global → el discovery del fichero se ignora (fuente CLI gana; documentado en el README).
- Config explícita `contextFiles: true` + param ausente → true (param > config solo cuando el param viene).
- Kind≠pi con SO una de las dos keys especificada → error igual (el gate es por key, no conjunto).
- Worktree: con default false, el worker tampoco ve AGENTS.md de la rama — esperado; la task los lleva.
- Headless `/herdr config appendSystemPrompt <x>` → set directo sin UI (mismo patrón que el resto de keys).

## Preguntas abiertas

Ninguna material.
