/**
 * Seam de ejecución sobre el CLI de herdr.
 *
 * Todo wrapper recibe una RunFn inyectable para que los tests (y el resto de
 * módulos) nunca dependan de un herdr real. Los parse paths provienen de
 * fixtures capturados en vivo (tests/fixtures).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { cleanAgentRead } from "./readclean.ts";

const execFileAsync = promisify(execFile);

/** Timeout por defecto para comandos de control herdr. */
const CONTROL_TIMEOUT_MS = 15_000;
/** `agent start` espera readiness interactiva (default CLI 30s, margen superior). */
const START_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 10 * 1024 * 1024;

/** Contrato de ejecución: devuelve resultado; SOLO lanza en timeout (RunFailure
 * con salida parcial y `timedOut: true` — ver RunFailure). */
export type RunFn = (
	file: string,
	args: string[],
	opts?: { cwd?: string; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Forma del error que lanza una RunFn conforme al contrato: timeout con la
 * salida parcial capturada y `timedOut: true` (localRun, T1). Una RunFn
 * inyectada que lance otra cosa es out-of-contract — runSetup la distingue
 * por el flag, no por la forma (minor 3, issue #18). */
export type RunFailure = Error & { stdout?: string; stderr?: string; timedOut?: boolean };

/** RunFn real: execFile con timeout y captura de salida. */
export const localRun: RunFn = async (file, args, opts) => {
	try {
		const { stdout, stderr } = await execFileAsync(file, args, {
			cwd: opts?.cwd,
			timeout: opts?.timeoutMs ?? CONTROL_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			encoding: "utf8",
		});
		return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
	} catch (err) {
		const e = err as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
		if (e.killed) {
			// spec 003 (D3/D4): preservar la salida parcial capturada para el tail de
			// setup; `timedOut` es el marcador del contrato (runSetup distingue el
			// timeout de una RunFn inyectada que lance otra cosa — minor 3, issue #18)
			const err = new Error(`herdr: timeout ejecutando \`${file} ${args.join(" ")}\``) as RunFailure;
			err.stdout = e.stdout ?? "";
			err.stderr = e.stderr ?? "";
			err.timedOut = true;
			throw err;
		}
		// ENOENT (herdr no instalado) o exit != 0: superficie uniforme para arriba
		return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(err) };
	}
};

/**
 * Resolución de backend (spec 009 D2): pura, sin side effects. `auto` = herdr
 * si HERDR_ENV=1, si no local. El modo local AÚN NO EXISTE (spec 010): todo
 * camino que resuelva a local lanza el error claro — por eso hoy nunca
 * devuelve {mode:"local"}; el tipo lo declara para cuando 010 aterrice.
 * `herdr` forzado sin HERDR_ENV lanza ANTES de cualquier side effect.
 */
/** Error único del backend local pendiente (spec 010): un solo literal para el swap de 010. */
const LOCAL_PENDING = "pi-dispatch: backend local aún no implementado (llega con la spec 010) — usa herdr o espera a 010";

export function resolveBackend(
	env: Record<string, string | undefined>,
	backend: "auto" | "herdr" | "local",
): { mode: "herdr" | "local" } {
	const inHerdr = env.HERDR_ENV === "1";
	if (backend === "local") {
		throw new Error(LOCAL_PENDING);
	}
	if (backend === "herdr" && !inHerdr) {
		throw new Error('pi-dispatch: backend "herdr" forzado pero la sesión no corre dentro de herdr (HERDR_ENV unset)');
	}
	if (inHerdr) return { mode: "herdr" };
	throw new Error(LOCAL_PENDING);
}

export interface AgentInfo {
	name?: string;
	agent_status: string;
	pane_id: string;
}

interface HerdrEnvelope<T> {
	id: string;
	result: T;
}

async function runOk(
	run: RunFn,
	args: string[],
	opts?: { cwd?: string; timeoutMs?: number },
): Promise<string> {
	const r = await run("herdr", args, { timeoutMs: CONTROL_TIMEOUT_MS, ...opts });
	if (r.code !== 0) {
		const detail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
		throw new Error(`herdr ${args.slice(0, 2).join(" ")} falló (exit ${r.code}): ${detail}`);
	}
	return r.stdout;
}

function parse<T>(stdout: string, what: string): HerdrEnvelope<T> {
	let env: HerdrEnvelope<T>;
	try {
		env = JSON.parse(stdout) as HerdrEnvelope<T>;
	} catch {
		throw new Error(`herdr ${what}: salida no es JSON: ${stdout.slice(0, 300)}`);
	}
	if (!env || typeof env !== "object" || !("result" in env)) {
		throw new Error(`herdr ${what}: JSON sin campo result: ${stdout.slice(0, 300)}`);
	}
	return env;
}

function envArgs(env: Record<string, string> | undefined): string[] {
	const out: string[] = [];
	for (const [k, v] of Object.entries(env ?? {})) out.push("--env", `${k}=${v}`);
	return out;
}

export async function tabCreate(
	run: RunFn,
	o: { cwd: string; label: string; workspace?: string; env?: Record<string, string> },
): Promise<{ paneId: string; tabId: string; workspaceId: string }> {
	// issue #11: sin --workspace herdr ubica la tab en el workspace ENFOCADO por el
	// usuario; con el id explícito aterriza en el de la sesión despachante.
	const args = ["tab", "create"];
	if (o.workspace) args.push("--workspace", o.workspace);
	args.push("--cwd", o.cwd, "--label", o.label, ...envArgs(o.env), "--no-focus");
	const stdout = await runOk(run, args);
	const r = parse<{ root_pane: { pane_id: string; workspace_id: string }; tab: { tab_id: string } }>(stdout, "tab create").result;
	return { paneId: r.root_pane.pane_id, tabId: r.tab.tab_id, workspaceId: r.root_pane.workspace_id };
}

export async function paneSplitRight(
	run: RunFn,
	o: { cwd: string; pane?: string; env?: Record<string, string> },
): Promise<{ paneId: string }> {
	// pane split no tiene --no-focus: el split no roba foco por diseño del flag set real.
	// issue #11: --current apunta al pane ENFOCADO por el usuario; con pane explícito
	// usamos el PANE_ID posicional para partir del pane de esta sesión.
	const args = o.pane
		? ["pane", "split", o.pane, "--direction", "right", "--cwd", o.cwd, ...envArgs(o.env)]
		: ["pane", "split", "--current", "--direction", "right", "--cwd", o.cwd, ...envArgs(o.env)];
	const stdout = await runOk(run, args);
	const r = parse<{ pane: { pane_id: string } }>(stdout, "pane split").result;
	return { paneId: r.pane.pane_id };
}

export async function workspaceCreate(
	run: RunFn,
	o: { cwd: string; label: string; env?: Record<string, string> },
): Promise<{ paneId: string; workspaceId: string }> {
	const stdout = await runOk(run, [
		"workspace", "create", "--cwd", o.cwd, "--label", o.label, ...envArgs(o.env), "--no-focus",
	]);
	const r = parse<{ root_pane: { pane_id: string; workspace_id: string } }>(stdout, "workspace create").result;
	return { paneId: r.root_pane.pane_id, workspaceId: r.root_pane.workspace_id };
}

export async function agentStart(
	run: RunFn,
	o: { name: string; kind: string; paneId: string; piArgs?: string[] },
): Promise<void> {
	const args = ["agent", "start", o.name, "--kind", o.kind, "--pane", o.paneId];
	if (o.piArgs && o.piArgs.length > 0) args.push("--", ...o.piArgs);
	await runOk(run, args, { timeoutMs: START_TIMEOUT_MS });
}

/**
 * Envía un prompt SIN --wait (submission ≠ turno iniciado).
 * Devuelve "blocked" si herdr rechaza con agent_blocked (agente esperando input).
 */
export async function agentPrompt(run: RunFn, o: { name: string; text: string }): Promise<"submitted" | "blocked"> {
	const r = await run("herdr", ["agent", "prompt", o.name, o.text]);
	if (r.code === 0) return "submitted";
	if (`${r.stdout}\n${r.stderr}`.includes("agent_blocked")) return "blocked";
	const detail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
	throw new Error(`herdr agent prompt falló (exit ${r.code}): ${detail}`);
}

/** Key de interrupción FIJA (spec 006 D1): en pi, `esc` = app.interrupt y
 * aborta el tool call en curso. `ctrl+c` está VETADO: en pi es app.clear
 * (borra el input encolado) y la segunda pulsación mata al agente. */
const INTERRUPT_KEY = "esc";

/** Interrupción del agente vía superficie `agent`: `herdr agent send-keys <name> esc`
 * (herdr valida las keys ANTES de escribir en el PTY). Kinds ≠ pi: misma key,
 * best-effort por convención de TUI — solo pi es contractual (spec 006 D1). */
export async function agentSendKeys(run: RunFn, o: { name: string }): Promise<void> {
	await runOk(run, ["agent", "send-keys", o.name, INTERRUPT_KEY]);
}

export async function agentRead(run: RunFn, o: { name: string; lines?: number }): Promise<string> {
	const stdout = await runOk(run, [
		"agent",
		"read",
		o.name,
		"--source",
		"recent-unwrapped",
		"--lines",
		String(o.lines ?? 200),
	]);
	// el snapshot crudo trae el chrome del TUI de pi (reglas, statusline, padding):
	// se recorta antes de que la salida llegue a eventos settle o a dispatch_read
	return cleanAgentRead(stdout);
}

export async function agentList(run: RunFn): Promise<AgentInfo[]> {
	const stdout = await runOk(run, ["agent", "list"]);
	return parse<{ agents: AgentInfo[] }>(stdout, "agent list").result.agents;
}

export async function agentGet(run: RunFn, name: string): Promise<AgentInfo> {
	const stdout = await runOk(run, ["agent", "get", name]);
	return parse<{ agent: AgentInfo }>(stdout, "agent get").result.agent;
}

/** agentGet tolerante a fallo (spec 006 D3/D4): estado verificado o undefined,
 * con el error para mensajes honestos — sin estado verificado nunca hay esc
 * ni supresión de settle (no se actúa a ciegas). */
export async function safeAgentStatus(
	run: RunFn,
	name: string,
): Promise<{ status?: string; error?: Error }> {
	try {
		return { status: (await agentGet(run, name)).agent_status };
	} catch (err) {
		return { error: err as Error };
	}
}

export type CloseTarget = { kind: "tab" | "pane" | "workspace"; id: string };

export async function closeTarget(run: RunFn, t: CloseTarget): Promise<void> {
	await runOk(run, [t.kind, "close", t.id]);
}
