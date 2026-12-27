/**
 * The client of a saved machine for the read tools (#58: `herdr_status`, `herdr_read`);
 * the mutations arrive with #66 over the same transport. No ping here: `api snapshot` carries
 * the protocol, and that is the gate.
 */
import { readAgent } from "./agent.ts";
import type { HerdrReadClient } from "./herdr.ts";
import { readPane } from "./pane.ts";
import { fetchSnapshot } from "./session.ts";
import { EXPECTED_PROTOCOL } from "../herdr-types.ts";
import { HerdrUnavailableError } from "../errors.ts";
import { listSavedMachines, resolveMachine, type SavedMachine } from "../machine.ts";
import { machineTransport, type MachineIdentity } from "../transport/cli.ts";
import type { Transport } from "../transport/socket.ts";

export function machineReadClient(transport: Transport, machine: MachineIdentity): HerdrReadClient {
	return {
		async snapshot() {
			const snapshot = await fetchSnapshot(transport);
			if (snapshot.protocol !== EXPECTED_PROTOCOL) {
				throw new HerdrUnavailableError(`machine ${machine.label} (${machine.target}): protocolo ${snapshot.protocol} ≠ ${EXPECTED_PROTOCOL}`);
			}
			return snapshot;
		},
		readAgent: (target, opts) => readAgent(transport, target, opts),
		readPane: (paneId, opts) => readPane(transport, paneId, opts),
	};
}

export interface MachineClientDeps {
	env: Record<string, string | undefined>;
	/** The tool's `machine`: a saved machine's label or id. */
	machine: string;
	timeoutMs?: number;
	binary?: string;
}

/** Resolves `machine` first — unknown or disabled fails here, before anything runs (D13) — and builds its read client. */
export async function machineReadClientFor(deps: MachineClientDeps): Promise<{ client: HerdrReadClient; machine: SavedMachine }> {
	const machine = resolveMachine(await listSavedMachines(deps.env, deps.binary), deps.machine);
	const transport = machineTransport({ machine, env: deps.env, timeoutMs: deps.timeoutMs, binary: deps.binary });
	return { client: machineReadClient(transport, machine), machine };
}
