/**
 * The machines saved in herdr (`herdr machine list`): what the `machine` parameter of the
 * tools names (D13). Listing is local — it reads the saved config, no SSH — and resolution
 * happens before anything runs: an unknown or disabled machine never reaches the wire, and
 * there is never a local fallback.
 */
import { HerdrToolsError, HerdrUnavailableError, withoutPrefix } from "./errors.ts";
import { isRecord, peek } from "./herdr-types.ts";
import { runHerdr } from "./transport/cli.ts";
import { CONTROL_TIMEOUT_MS } from "./transport/socket.ts";

export interface SavedMachine {
	id: string;
	label: string;
	target: string;
	session: string;
	enabled: boolean;
}

export type MachineLister = () => Promise<SavedMachine[]>;

const MACHINES_LINE = "máquinas guardadas: ";

export async function listSavedMachines(env: Record<string, string | undefined>, binary?: string): Promise<SavedMachine[]> {
	const what = "herdr machine list --json";
	const run = await runHerdr(["machine", "list", "--json"], { env, timeoutMs: CONTROL_TIMEOUT_MS, binary });
	if (run.kind === "timeout" || run.code !== 0) {
		// A signalled death has no exit code (`null`): the signal is the reason, with stderr's first line when there is one.
		const line = run.kind === "timeout" ? "" : run.stderr.trim().split("\n")[0];
		const why = run.kind === "timeout" ? "timeout" : run.signal ? `muerto por ${run.signal}${line ? `: ${line}` : " sin stderr"}` : `exit ${run.code}: ${line}`;
		throw new HerdrUnavailableError(`${what} — ${why}`);
	}
	return parseMachineList(run.stdout);
}

function parseMachineList(stdout: string): SavedMachine[] {
	const what = "herdr machine list --json";
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw HerdrToolsError.validation(what, `salida no es JSON: ${stdout.slice(0, 120)}`);
	}
	if (!Array.isArray(parsed)) throw HerdrToolsError.validation(what, `salida no es una lista: ${peek(parsed)}`);
	return parsed.map(parseMachine);
}

function parseMachine(value: unknown): SavedMachine {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.label !== "string" || typeof value.target !== "string" || typeof value.enabled !== "boolean") {
		throw HerdrToolsError.validation("herdr machine list --json", `máquina malformada (esperado {id, label, target, enabled}): ${peek(value)}`);
	}
	return { id: value.id, label: value.label, target: value.target, session: typeof value.session === "string" ? value.session : "default", enabled: value.enabled };
}

/** The saved machine a tool's `machine` names: an id first (it disambiguates), else a label that must be unique; enabled. Anything else is an error that lists what is saved. */
export function resolveMachine(machines: readonly SavedMachine[], machine: string): SavedMachine {
	const what = `herdr --machine ${machine}`;
	if (!machine.trim()) {
		throw HerdrToolsError.validation(
			"parámetro machine",
			machines.length
				? `vacío; pasa la etiqueta o el id de una guardada (${describeMachines(machines)}) u omítelo para la máquina local`
				: "vacío; no hay máquinas guardadas (herdr machine add <ssh-target>); omítelo para la máquina local",
		);
	}
	const found = machines.find((m) => m.id === machine);
	if (found) return enabledOrThrow(found, what, machines);
	const byLabel = machines.filter((m) => m.label === machine);
	if (byLabel.length > 1) {
		throw HerdrToolsError.validation(what, `etiqueta ambigua: ${byLabel.map((m) => `${describeMachine(m)} id ${m.id}`).join(", ")}; el id desambigua`);
	}
	if (byLabel[0]) return enabledOrThrow(byLabel[0], what, machines);
	throw HerdrToolsError.validation(
		what,
		machines.length ? `máquina desconocida: guardadas ${describeMachines(machines)}` : "máquina desconocida: no hay máquinas guardadas (herdr machine add <ssh-target>)",
	);
}

function enabledOrThrow(machine: SavedMachine, what: string, machines: readonly SavedMachine[]): SavedMachine {
	if (!machine.enabled) throw HerdrToolsError.validation(what, `máquina deshabilitada: guardadas ${describeMachines(machines)}`);
	return machine;
}

/** `label (target, enabled|disabled)`, comma separated. */
export function describeMachines(machines: readonly SavedMachine[]): string {
	return machines.map(describeMachine).join(", ");
}

function describeMachine(m: SavedMachine): string {
	return `${m.label} (${m.target}, ${m.enabled ? "enabled" : "disabled"})`;
}

/** The last line of the local tree: the saved machines, not probed; a listing failure is said, never hidden. */
export async function machinesLine(list: MachineLister): Promise<string> {
	try {
		const machines = await list();
		return MACHINES_LINE + (machines.length ? describeMachines(machines) : "ninguna");
	} catch (err) {
		const why = err instanceof HerdrUnavailableError ? err.reason : withoutPrefix(err);
		return `${MACHINES_LINE}no disponibles (${why})`;
	}
}
