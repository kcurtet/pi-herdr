# Plan de implementación: Context files y system prompt del agente despachado

> Ejecutar con la skill `executing-plans`, tarea a tarea. Pasos con checkbox `- [ ]`.

**Objetivo:** El agente despachado nace sin AGENTS.md heredados (`--no-context-files` por defecto) y admite un `appendSystemPrompt` opt-in (texto o path, passthrough intacto).

**Arquitectura:** Dos keys nuevas (`contextFiles`, `appendSystemPrompt`) viajan por el pipeline existente de la spec 002: `DispatchInput` → `mergeInput` (param > config > builtin) → `buildPiArgs` → passthrough `agent start -- <piArgs>` → `DispatchRecord.piArgs`. El comando `/herdr` (command.ts) gana las dos keys en status/wizard/config/reset.

**Stack:** TypeScript, extension API de pi (typebox para schemas), vitest.

**Spec:** `docs/specs/008-agent-context-prompt/spec.md` — el plan argumenta desde ella.

## Restricciones globales

- Builtin: `contextFiles: false`, `appendSystemPrompt: undefined` (ausente, key explícita en BUILTIN).
- Jerarquía por key: param de la tool > config persistida > builtin.
- Gate kind≠pi por key: "especificado" = key presente (param o config), aunque el valor iguale al builtin.
- `appendSystemPrompt`: passthrough literal, SIN resolución ni validación de path desde herdr; param vacío/whitespace → error temprano; en config → warning y descarte.
- Orden de piArgs: skills → extensiones (+exenciones) → `--no-context-files` → `--append-system-prompt`.
- Mensajes en español, tono y estilo de los existentes.
- Cada tarea termina con `npx vitest run` y `npm run typecheck` en verde + commit.

## Foco de revisión

- Default cambia el passthrough de TODOS los dispatches existentes: los tests exact-array de piargs/dispatch se actualizan para incluir `--no-context-files` (T1).
- Gate dispara con config explícita aunque el valor iguale el builtin: test con `config: { contextFiles: false }` + `kind: "claude"` (T1).
- `appendSystemPrompt` builtin ausente requiere key explícita `appendSystemPrompt: undefined` en BUILTIN para que `mergeInput` (que itera `Object.keys(BUILTIN)`) aplique la config: test param-ausente + config-set (T2).
- Param whitespace-only → error antes de crear topología (cero llamadas herdr de creación): test de side effects (T2).
- `reset appendSystemPrompt` borra la key (vuelve a ausente), no a un valor builtin: test raw-file (T3).
- Wizard headless (sin `ui.input`) → usage claro sin crash: test con ctx sin input (T3).

### Tarea 1: `contextFiles` end-to-end

**Ficheros:**
- Modificar: `src/config.ts` (DispatchDefaults, ResolvedDefaults, BUILTIN, validate)
- Modificar: `src/piargs.ts` (buildPiArgs: Pick + flag)
- Modificar: `src/dispatch.ts` (DispatchInput, gate, message)
- Modificar: `index.ts` (DispatchParams: schema del param)
- Test: `tests/piargs.test.ts`, `tests/config.test.ts`, `tests/dispatch.test.ts`

**Interfaces:**
- Produce: `DispatchDefaults.contextFiles?: boolean`; `ResolvedDefaults.contextFiles: boolean`; `BUILTIN.contextFiles: false`; `DispatchInput.contextFiles?: boolean`.
- Produce: `buildPiArgs(resolved: Pick<ResolvedDefaults, "skills" | "extensions" | "contextFiles">, d, opts)` — flag `--no-context-files` cuando `contextFiles === false`, colocado tras el bloque de extensiones.
- Consume: pipeline `mergeInput`/`getConfig` existente, sin cambios de flujo.

- [ ] **Paso 1: escribir los tests que fallan**

`tests/piargs.test.ts` — actualizar el helper `r()` (añadir `contextFiles: false`) y TODAS las expectativas exact-array existentes (ganarán `"--no-context-files"` al final). Añadir:

```ts
it("contextFiles false → --no-context-files tras las extensiones", () => {
	const d = dirs(true);
	expect(buildPiArgs(r({ contextFiles: false }), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
});
it("contextFiles true → sin flag (discovery nativo)", () => {
	const d = dirs(true);
	expect(buildPiArgs(r({ contextFiles: true }), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt]);
});
```

`tests/config.test.ts`:

```ts
it("contextFiles boolean pasa; inválido → warning y descarte", () => {
	// escribir { defaults: { contextFiles: true } } → loadDefaults lo recupera;
	// { contextFiles: "si" } → warning que menciona contextFiles, defaults sin la key
});
it("mergeInput contextFiles: config sin param → true; param false gana", () => {
	expect(mergeInput({}, { contextFiles: true }).contextFiles).toBe(true);
	expect(mergeInput({ contextFiles: false }, { contextFiles: true }).contextFiles).toBe(false);
});
```

`tests/dispatch.test.ts` (bloque "dispatch — skills/extensions", reusando `resDirsFixture`/`makeDeps`/`routes`):

```ts
it("default: --no-context-files al agentStart y en el record", async () => {
	// como el test "default: piArgs al agentStart...", expect slice(dash+1) y record.piArgs
	// contienen "--no-context-files" tras "-e" state (actualizar el test default existente)
});
it("contextFiles:true param → SIN --no-context-files", async () => { /* not.toContain */ });
it("config contextFiles:true + param false explícito → param gana (flag presente)", async () => { /* config: { contextFiles: true }, param contextFiles: false */ });
it("kind!=pi con contextFiles config explícita (aunque valga builtin) → error temprano", async () => {
	// makeDeps({ config: { contextFiles: false } }), dispatch kind "claude" sin params
	// rejects.toThrow(/contextFiles/) y CERO "create" calls
});
```

- [ ] **Paso 2: ejecutar y verificar que fallan**
Run: `npx vitest run tests/piargs.test.ts tests/config.test.ts tests/dispatch.test.ts`
Expected: FAIL — contextFiles no existe en tipos, expectativas exact-array viejas no matchean.

- [ ] **Paso 3: implementar**

`src/config.ts`: añadir `contextFiles?: boolean` a DispatchDefaults y `contextFiles: boolean` a ResolvedDefaults; `BUILTIN.contextFiles = false`; en `validate()`, mismo bloque que keepOpen/worktree (boolean válido, si no warning `contextFiles: valor no válido (…) — se ignora`).

`src/piargs.ts`: ampliar el Pick con `"contextFiles"`; tras el bloque de extensiones (incluida la exención de estado, fuera del `if (resolved.extensions === true)`): `if (resolved.contextFiles === false) args.push("--no-context-files");`

`src/dispatch.ts`: `DispatchInput.contextFiles?: boolean`; extender `resourcesSpecified` con `input.contextFiles !== undefined || config.contextFiles !== undefined`; mensaje del gate: `pi-herdr: skills/extensions/contextFiles solo aplican a kind "pi" (pedido: "${effective.kind}"). Quita esos params o usa kind pi.`

`index.ts`: en DispatchParams, junto a skills/extensions:

```ts
contextFiles: Type.Optional(Type.Boolean({ description: "Context files (AGENTS.md/CLAUDE.md) del agente: false (default) = --no-context-files (system prompt base de pi, sin AGENTS.md global ni del repo — la task debe llevar el contexto); true = discovery nativo de pi (hereda también el AGENTS.md global). Solo kind pi." })),
```

- [ ] **Paso 4: ejecutar y verificar que pasa**
Run: `npx vitest run && npm run typecheck`
Expected: todo verde.

- [ ] **Paso 5: commit** `feat(dispatch): contextFiles false por defecto — --no-context-files en el child (spec 008 D1)`
- [ ] **Paso 6: ledger** — crear `docs/specs/008-agent-context-prompt/progress.md` siguiendo el formato de los de specs anteriores, tarea 1 complete. Commit `chore(ledger): task 1 complete`.

### Tarea 2: `appendSystemPrompt` end-to-end

**Ficheros:**
- Modificar: `src/config.ts`, `src/piargs.ts`, `src/dispatch.ts`, `index.ts`
- Test: `tests/piargs.test.ts`, `tests/config.test.ts`, `tests/dispatch.test.ts`

**Interfaces:**
- Produce: `DispatchDefaults.appendSystemPrompt?: string`; `ResolvedDefaults.appendSystemPrompt?: string`; `BUILTIN.appendSystemPrompt: undefined` (key EXPLÍCITA para que mergeInput la iterere); `DispatchInput.appendSystemPrompt?: string`.
- Produce: en buildPiArgs, tras el flag de contextFiles: `if (resolved.appendSystemPrompt !== undefined) args.push("--append-system-prompt", resolved.appendSystemPrompt);`

- [ ] **Paso 1: escribir los tests que fallan**

`tests/piargs.test.ts` (helper `r()` añade `appendSystemPrompt: undefined`):

```ts
it("appendSystemPrompt → --append-system-prompt <valor> al final", () => {
	const d = dirs(true);
	expect(buildPiArgs(r({ appendSystemPrompt: "Eres un revisor meticuloso" }), d)).toEqual(
		["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files", "--append-system-prompt", "Eres un revisor meticuloso"]);
});
it("appendSystemPrompt ausente → sin flag", () => { /* default: no contiene "--append-system-prompt" */ });
it("composición: contextFiles true + append → ambos flags", () => { /* ["--append-system-prompt", "x"] sin "--no-context-files" */ });
```

`tests/config.test.ts`:

```ts
it("appendSystemPrompt string no vacío pasa; vacío/whitespace → warning y descarte", () => { /* "" y "   " → warning; "texto" → ok */ });
it("mergeInput appendSystemPrompt: param ausente + config set → config; param gana", () => { /* BUILTIN ausente, key explícita */ });
```

`tests/dispatch.test.ts`:

```ts
it("param appendSystemPrompt texto con espacios → valor entero en el passthrough y el record", async () => {
	// dispatch({ task: "x", appendSystemPrompt: "Eres un revisor meticuloso" })
	// slice(dash+1) = [..., "--append-system-prompt", "Eres un revisor meticuloso"]
});
it("param appendSystemPrompt whitespace-only → error ANTES de crear tab", async () => {
	// rejects.toThrow(/appendSystemPrompt/) + CERO "create" calls
});
it("config appendSystemPrompt → flag presente sin param (R6-style con config)", async () => { /* config: { appendSystemPrompt: "/p/prompt.md" } → args contienen el path intacto */ });
it("kind!=pi con appendSystemPrompt param → error temprano", async () => { /* rejects + cero creates */ });
```

- [ ] **Paso 2: ejecutar y verificar que fallan**
Run: `npx vitest run tests/piargs.test.ts tests/config.test.ts tests/dispatch.test.ts`
Expected: FAIL — tipos sin la key, flags ausentes.

- [ ] **Paso 3: implementar**

`src/config.ts`: `appendSystemPrompt?: string` en DispatchDefaults y ResolvedDefaults; `BUILTIN.appendSystemPrompt = undefined` (EXPLÍCITO); `validate()`: string con `trim().length > 0` pasa, si no warning.

`src/dispatch.ts`: `DispatchInput.appendSystemPrompt?: string`; validación temprana en `dispatch()` junto a la de task: si `input.appendSystemPrompt !== undefined && !input.appendSystemPrompt.trim()` → `throw new Error("pi-herdr: appendSystemPrompt no puede estar vacío (texto o path a un fichero)")`; extender `resourcesSpecified` con input/config appendSystemPrompt; añadir la key al mensaje del gate (T1 lo dejó en skills/extensions/contextFiles → añade /appendSystemPrompt).

`src/piargs.ts`: Pick + push según Interfaces.

`index.ts` schema:

```ts
appendSystemPrompt: Type.Optional(Type.String({ description: "Añade al system prompt del agente un texto o el contenido de un fichero (--append-system-prompt; pi lee el path si existe, el resto es literal). Reemplaza el discovery de APPEND_SYSTEM.md. Solo kind pi." })),
```

- [ ] **Paso 4: ejecutar y verificar que pasa**
Run: `npx vitest run && npm run typecheck`
Expected: todo verde.

- [ ] **Paso 5: commit** `feat(dispatch): appendSystemPrompt opt-in — passthrough --append-system-prompt (spec 008 D2/D3)`
- [ ] **Paso 6: ledger** — tarea 2 complete. Commit `chore(ledger): task 2 complete`.

### Tarea 3: `/herdr` — las dos keys en status, config, wizard y reset

**Ficheros:**
- Modificar: `src/command.ts` (CONFIG_KEYS, VALUE_SPECS, statusText, wizard, warnIfUndispatchable)
- Test: `tests/command.test.ts`

**Interfaces:**
- Consume: `DispatchDefaults`/`BUILTIN` de T1/T2.
- Produce: `CONFIG_KEYS` = [...actuales, "contextFiles", "appendSystemPrompt"]; `CommandCtxLike.ui.input?: (title: string) => Promise<string | undefined>`.

- [ ] **Paso 1: escribir los tests que fallan** (siguiendo el estilo de los describe existentes: "/herdr bare", "config", "reset", "wizard", "completions", "M3")

```ts
it("bare: muestra contextFiles y appendSystemPrompt con origen; ausente se pinta '(ausente)'", () => { /* statusText contiene "contextFiles" y "(ausente)" */ });
it("config contextFiles true → persiste", () => { /* como el test de board/skills */ });
it("config appendSystemPrompt 'texto largo' → persiste entero (join de parts)", () => { /* valor multi-palabra */ });
it("config appendSystemPrompt '' → error y sin cambio", () => { /* parse undefined → notify error */ });
it("reset appendSystemPrompt → key borrada del fichero crudo (ausente), otras intactas", () => { /* patrón M2 del test de reset por key */ });
it("wizard appendSystemPrompt: usa ui.input cuando existe; sin input → notify usage sin crash", () => { /* ctx con/sin ui.input */ });
it("completions: contextFiles → true|false; appendSystemPrompt → null", () => { /* posición 2 */ });
it("M3: set contextFiles con kind≠pi en config → warning de combinación no despachable", () => { /* patrón warnIfUndispatchable */ });
```

- [ ] **Paso 2: ejecutar y verificar que fallan**
Run: `npx vitest run tests/command.test.ts`
Expected: FAIL — keys desconocidas en CONFIG_KEYS.

- [ ] **Paso 3: implementar**

`src/command.ts`:
- `CONFIG_KEYS`: añadir `"contextFiles", "appendSystemPrompt"`.
- `VALUE_SPECS`: `contextFiles: { parse: parseBool, options: () => ["true", "false"] }`; `appendSystemPrompt: { parse: (raw) => raw.trim() ? raw : undefined, options: () => [] }`.
- `fmt(v)`: `v === undefined → "(ausente)"`.
- `statusText`: `padEnd(11)` → `padEnd(19)`; el display de BUILTIN deriva igual (appendSystemPrompt pinta "(ausente) (builtin)").
- `wizard`: si `opts.length === 0` (free-text): `ctx.ui.input` presente → `await ctx.ui.input("pi-herdr — appendSystemPrompt (texto o path; vacío = cancelar)")`, guardar si trim no vacío; si no hay `ui.input` → notify `"pi-herdr: appendSystemPrompt requiere texto libre: usa /herdr config appendSystemPrompt <texto o path>"` y continue.
- `CommandCtxLike.ui`: añadir `input?: (title: string) => Promise<string | undefined>`.
- Mensaje "falta el valor": si options vacío → `"(texto o path a un fichero)"` en vez de lista vacía.
- `warnIfUndispatchable`: `touchesCombo` += contextFiles/appendSystemPrompt; `hasResources` += esas keys; mensaje actualizado con las keys nuevas.

- [ ] **Paso 4: ejecutar y verificar que pasa**
Run: `npx vitest run && npm run typecheck`
Expected: todo verde.

- [ ] **Paso 5: commit** `feat(command): /herdr cubre contextFiles y appendSystemPrompt (spec 008 D5)`
- [ ] **Paso 6: ledger** — tarea 3 complete. Commit `chore(ledger): task 3 complete`.

### Tarea 4: README y cierre

**Ficheros:**
- Modificar: `README.md` (tabla de Tools, sección "Skills y extensiones del agente despachado" → añadir context files/prompt, lista de defaults de `/herdr`)
- Test: suite completa existente (sin tests nuevos salvo ajustes)

- [ ] **Paso 1: README**
- Tabla `herdr_dispatch`: añadir `contextFiles`, `appendSystemPrompt` a la lista de params.
- Nueva subsección tras la de skills/extensiones: default limpio (`--no-context-files`: system prompt base de pi, sin AGENTS.md global ni del repo — la task lleva el contexto; trade-off explícito); `contextFiles: true` reactiva la herencia (incluido el global: cuidado con roles de orquestador); `AGENTS.override.md` NO es alternativa (solo reemplaza en su directorio); `appendSystemPrompt` texto/path + reemplaza el discovery de `APPEND_SYSTEM.md`; ejemplo `/herdr config appendSystemPrompt /path/worker-prompt.md`.
- Lista de defaults de `/herdr`: añadir las dos keys.

- [ ] **Paso 2: suite completa**
Run: `npx vitest run && npm run typecheck`
Expected: todo verde (D6 R1-R9 ya cubiertos por T1-T3; R9 = piArgs ya persistidos, cubierto por tests de record de T1/T2).

- [ ] **Paso 3: ledger final** — tarea 4 complete, plan cerrado, residuales (si los hay) a issues. Commit `docs(readme): context files y appendSystemPrompt del agente despachado (spec 008 D6)` + `chore(ledger): task 4 complete — plan 008 cerrado`.
