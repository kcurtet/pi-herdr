/**
 * Limpieza del chrome del TUI de pi en lecturas de pane (`agent.read` / `pane.read` con source `recent_unwrapped`).
 *
 * `recent-unwrapped` devuelve el snapshot crudo del terminal: reglas full-width
 * que al envolverse dejan restos (`──`), bloques statusline (cwd `(branch)`,
 * stats `↑↓`, `N%/ctx (auto)`, ratio `(38.0%)`, coste, modelo) y ráfagas de
 * blancos de padding. Tras un resize pueden quedar varios bloques apilados en
 * el scrollback con contenido real entre medias, así que el filtrado es por
 * línea con contexto local — no "recortar de la marca al final".
 *
 * Anti falsos positivos (review 140b31a): una línea de statusline real siempre
 * acumula varias señales (↑↓ + %/ctx + $ + modo), mientras que la prosa que
 * parece statusline (`142/150 (94.7%)`, `$12.34 sin IVA`, `↑2 ↓1`) solo tiene
 * una. Por eso una MARCA exige ≥2 señales en la misma línea, y las líneas
 * débiles solo cuentan como chrome con una marca (no una regla: las reglas
 * pueden ser contenido) a ≤3 líneas. Los únicos testigos incondicionales son por
 * patrón (`UI_LABEL`: etiquetas exactas del TUI), nunca por posición: el mensaje
 * final del agente vive justo al final del snapshot.
 *
 * Además windowing: `rawWindowFor` (cuántas líneas crudas pedir para que queden N
 * limpias) y `lastCleanLines` (las últimas N líneas limpias, dedentadas) — lo que
 * consumen herdr_read, herdr_status, herdr_ask, herdr_run y la salida de un settle.
 *
 * Deliberadamente NO se toca el borde derecho `│` de las líneas de contenido
 * ni las tablas de caja (`├──┤`): distinguir borde de tabla real es frágil.
 * Tampoco se preservan blancos múltiples dentro de bloques de código citado
 * ni los hard breaks de markdown (dos espacios finales): en un snapshot de
 * terminal ese whitespace es padding en el 99% de los casos.
 */

/** Default de `lines` de herdr_read / herdr_status y de la salida de un settle. */
export const READ_DEFAULT_LINES = 200;

/** Línea-regla: separadores de caja repetidos, con borde derecho opcional. */
const RULE = /^(?:[─━═]+)\s*│?$/;

/** Señales del statusline de pi; una línea es MARCA con ≥2 en la misma línea. Exportadas: el job de asentamiento (#60) las espeja en awk para drops incondicionales. */
export const SIGNALS: RegExp[] = [
	/\d+(?:\.\d+)?%\s*\/\s*[\d.]+[KM]?\s*\(auto\)/, // 4.8%/1.0M (auto)
	/[\d.]+[kKM]?\s*\/\s*[\d.]+[KM]?\s*\(\d+(?:\.\d+)?%\)/, // 380k/1.0M (38.0%)
	/↑\d+[kKM]\s+↓\d+[kKM]/, // ↑44k ↓19k (con unidad; un diffstat ↑2 ↓1 no llega a 2 señales)
	/\$\d+(?:\.\d+)?\b/, // $0.318 / $22.37
	/━{2,}─{2,}/, // barra de progreso ━━━─────
	/[•·]\s*(?:high|medium|low|auto|thinking)\b/, // glm-5.3 • high
	/\d+h:\d+%\s+left\b/, // 5h:61% left (statusline custom: presupuesto de sesión)
	/\(↺in\s+[^)]+\)/, // (↺in 2h 58m) (statusline custom: cuenta atrás de reset)
	/\bmonth:\d+\/\d+/, // month:1000/1000 (statusline custom: ventana de uso)
];

/** Etiquetas exactas del TUI de pi, siempre chrome (fixtures vivos 0.9.5):
 * "Thinking blocks: hidden|shown" y el placeholder "Thinking..." de un bloque de
 * razonamiento colapsado (visto en la salida de settle de un pi despachado). */
const UI_LABEL = /^(?:Thinking blocks: (?:hidden|shown)|Thinking(?:\.\.\.|…))$/;

/** Radio (líneas) en el que buscar una marca que avale el chrome. */
const CHROME_RADIUS = 3;

/** Spinner de actividad de pi: carácter braille de spinner + run de regla. */
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

function isSpinner(line: string): boolean {
	return SPINNER.test(line) && /[─━═]{4,}/.test(line);
}

function isBlankLine(line: string): boolean {
	const t = line.trim();
	// líneas de solo padding dentro del box de pi: espacios + borde derecho
	return t === "" || t === "│";
}

function isRule(line: string): boolean {
	return RULE.test(line.trim()) || UI_LABEL.test(line.trim());
}

/** Línea de statusline: ≥2 señales acumuladas (ver cabecera). */
function isStatusMark(line: string): boolean {
	return SIGNALS.filter((p) => p.test(line)).length >= 2;
}

/** Líneas débiles: solo cuentan como chrome junto a una marca cercana.
 * Prompt de input, cwd (branch), hint de mensajes nuevos y fragmentos
 * envueltos del propio statusline (provider/modelo sin señales completas). */
function isStatusSide(line: string): boolean {
	const t = line.trim();
	return (
		/^~\s*•\s*\S+/.test(t) ||
		/^~(?:\/\S*)?$/.test(t) || // cwd del statusline sin rama (~/.pi/agent)
		/^~?\S*\s+\([^\s()]+\)\s*$/.test(t) ||
		/^↓\s*Jump to latest message/.test(t) ||
		/^\([a-z0-9][a-z0-9.-]*\)\s*\S+/.test(t) ||
		/[•·]$/.test(t)
	);
}

/** ¿Hay una marca (no regla) a ≤CHROME_RADIUS líneas, excluida la propia? */
function markNearby(lines: string[], i: number): boolean {
	for (let j = Math.max(0, i - CHROME_RADIUS); j <= Math.min(lines.length - 1, i + CHROME_RADIUS); j++) {
		if (j !== i && isStatusMark(lines[j])) return true;
	}
	return false;
}

/** Snapshot limpio: sin reglas, sin statusline (marca ≥2 señales o línea débil
 * con marca cerca), sin prompts de input, blancos colapsados a un máximo de
 * uno. */
export function cleanAgentRead(raw: string): string {
	const lines = raw.replace(/\r\n/g, "\n").split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (isRule(line) || isSpinner(line)) continue;
		if (isBlankLine(line)) {
			if (kept.length === 0 || isBlankLine(kept[kept.length - 1])) continue;
			kept.push("");
			continue;
		}
		if (isStatusMark(line)) continue;
		if (isStatusSide(line) && markNearby(lines, i)) continue;
		if (line.trim() === ">" && markNearby(lines, i)) continue;
		// resto envuelto del statusline: palabra corta justo debajo de una marca
		if (/^\S{1,8}$/.test(line.trim()) && [i - 1, i - 2, i - 3].some((j) => isStatusMark(lines[j] ?? ""))) {
			continue;
		}
		kept.push(line.replace(/[ \t]+$/, ""));
	}
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept.join("\n");
}

/** Hard cap on raw lines requested per read (the model never needs more). */
export const MAX_RAW_LINES = 2000;

/** Raw lines asked per clean line (TUI chrome is dropped by cleaning) plus a fixed margin of statusline/blank lines. */
const RAW_WINDOW_FACTOR = 3;
const RAW_WINDOW_MARGIN = 20;

/** Raw window to ask herdr for so that cleaning still leaves `lines` clean lines. */
export function rawWindowFor(lines: number): number {
	return Math.min(MAX_RAW_LINES, lines * RAW_WINDOW_FACTOR + RAW_WINDOW_MARGIN);
}

/** Last `lines` clean lines of a raw read: leading blanks of the window dropped and
 * the common leading-space prefix (pi's box margin) removed. */
export function lastCleanLines(raw: string, lines: number): string[] {
	if (lines <= 0) return [];
	const cleaned = cleanAgentRead(raw);
	if (cleaned === "") return [];
	const kept = cleaned.split("\n").slice(-lines);
	while (kept.length > 0 && kept[0].trim() === "") kept.shift();
	return dedent(kept);
}

/** Strips the longest run of leading spaces shared by every non-blank line. */
function dedent(lines: string[]): string[] {
	const indents = lines.filter((l) => l.trim() !== "").map((l) => l.match(/^ */)![0].length);
	const common = indents.length > 0 ? Math.min(...indents) : 0;
	return common === 0 ? lines : lines.map((l) => l.slice(common));
}
