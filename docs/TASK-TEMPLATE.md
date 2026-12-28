# Plantilla de encargo (`task` de `herdr_launch` y `herdr_agent`)

El `task` es lo **único** que el agente ve. Todo encargo que tarde >30 min o toque artefactos publicados sigue esta estructura. Cada sección existe por una falla real (autopsia del pipeline de clips, 17-dic-2026, repo `clipping`): 3 rondas de re-render por un encargo que no fijaba el formato y citaba un precedente sin mirarlo.

**Cómo usarla:** rellena el fichero (p.ej. `tasks/<encargo>.md`) y lánzalo con `herdr_launch({ taskRef: <path> })` o `herdr_agent({ preset: "worker", taskRef: <path> })`; lo específico de esta tirada va en `task` como «notas de esta vez». Las secciones marcadas ★ son las que, si faltan, producen rondas extra.

---

## Encargo: <nombre corto>

**★ Objetivo** — Una frase, con verbo y resultado. Si necesita dos frases, son dos encargos.

**★ Fuente de verdad (leer ANTES de improvisar)** — Path(s) de la spec o precedente que manda: qué doc define el formato/convención. *Nunca se cita un precedente sin haberlo mirado*: si no existe spec, dilo y el agente propone una antes de producir.

**★ Inspección previa del material** — Qué mirar antes de decidir nada (un frame a tamaño real, un `ls`, un test) y qué se espera averiguar. Sin inspección no hay decisiones de formato.

**★ Muestra antes del lote (GO/no-GO)** — Una unidad renderizada/ejecutada + artefacto para mirar (frame, tabla, fichero). El agente para aquí y espera tu GO, o sigue solo si la muestra cumple el criterio de abajo. *Ningún lote sin muestra aprobada.*

**★ Criterio de éxito verificable** — Comando + salida esperada (o artefacto + qué debe cumplir a ojo). Lo que no se puede comprobar así no se puede dar por hecho.

**Formato de salida** — Fichero(s) y dónde, tabla, frames, informe: qué debe existir al terminar y cómo lo lees tú.

**★ Time-box** — «Entrega en X min con lo que tengas, sin más análisis». Si se agota: para y reporta estado. Ponlo también como `timeout` del lanzamiento (`"45m"`): al agotarse te llega un aviso `TIMEOUT`, nada se cierra.

**Reglas duras** — Qué no tocar (publicados, backups, credenciales, ficheros ajenos), qué no decidir solo.

**Decisión no prevista** — Si aparece algo que este encargo no decide (de producto, de formato, de alcance): **parar y reportar** con opciones y tu recomendación. No decidir por el usuario.

---

## Ejemplo mínimo (fábrica de clips)

```markdown
## Encargo: clips SEGA trailer

★ Objetivo — Produce los clips del trailer de <juego> en el formato del canal y deja el informe.
★ Fuente de verdad — docs/SPEC-FORMATO-CLIP.md (números exactos). El precedente Spyro NO es
  referencia visual (blur-pad por accidente): no lo imites sin mirar un frame.
★ Inspección previa — Extrae un frame del master a tamaño real: ¿subs quemados? ¿vertical? ¿dónde está la acción?
★ Muestra antes del lote — Renderiza UN clip, extrae un frame, lo miras y lo dejas en el informe. GO mío antes del lote.
★ Criterio de éxito — ffprobe: 1216×2160, duración 28-32 s, audio -14 LUFS ±1. Frame: una sola capa de texto legible en móvil.
Formato de salida — clips/*.mp4 + informe.md con un frame por clip.
★ Time-box — 60 min. Si a los 60 no hay lote, para y reporta.
Reglas duras — No tocar publicados/*.mp4. Backups -oldsubs.mp4 antes de re-render.
Decisión no prevista — Parar y reportar con opciones; no decidir formato ni subs por tu cuenta.
```

## Después de lanzar (para el orquestador)

- El resultado LLEGA SOLO: el watcher de la extensión te avisa con `SETTLED <idle|done> <nombre> <panel>` y sus últimas líneas, y ese aviso arranca tu turno; con `close: true` el agente ya está cerrado. No hace falta preguntar «cómo vas».
- `herdr_status` (árbol y estado de todos) y `herdr_read` (salida limpia de uno) para mirar sin esperar.
- `herdr_send` para otra ronda a un agente lanzado (cada ronda trae otro `SETTLED`); `herdr_ask` cuando necesitas su respuesta.
- `herdr_close` para cerrar antes de tiempo (un `blocked`, un agente que ya no quieres): un lanzamiento con worktree solo se borra si el checkout está limpio y la rama está en su base (D7).
- Un hijo pi lleva estas mismas tools (salvo `extensions: true`) y recibe el trailer `[herdr] Orquestador: …`: su «decisión no prevista» puede llegar como un `herdr_ask` a ti.

## Checklist antes de lanzar (para el orquestador)

- [ ] ¿Objetivo en una frase? ¿Fuente de verdad con path? ¿Inspección previa?
- [ ] ¿Criterio de éxito **verificable** (comando/artefacto + esperado)?
- [ ] ¿Time-box? ¿Muestra antes del lote si es producción en volumen?
- [ ] ¿Formato de salida fijado? ¿Reglas duras? ¿Qué hacer ante una decisión no prevista?
- [ ] Si citas un precedente o pasas un parámetro: ¿lo has mirado/probado tú antes?
