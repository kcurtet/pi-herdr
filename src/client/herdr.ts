/**
 * The read-only client the intents talk to. Owns availability: the first call
 * of a session pings (protocol check); a herdr that dies mid-session makes the
 * next call probe again instead of trusting the cache. This object is where
 * `src/state/` (snapshot cache + subscription) and `src/lifecycle/` plug in next.
 */
import { ping } from "../transport/ping.ts";
import { assertHerdrEnv } from "../transport/resolve.ts";
import type { Transport } from "../transport/socket.ts";
import { getAgent, listAgents, readAgent } from "./agent.ts";
import { readPane, type PaneReadOptions } from "./pane.ts";
import { fetchSnapshot } from "./session.ts";
import { HerdrUnavailableError } from "../errors.ts";
import type { AgentInfo, PaneReadResult, Pong, SessionSnapshot } from "../herdr-types.ts";
import type { AgentReadOptions } from "./agent.ts";

export interface HerdrClient {
	/** Resolves with the pong, or throws `HerdrUnavailableError` (HERDR_ENV ausente · socket inaccesible · protocolo ≠ 22). */
	ensureAvailable(): Promise<Pong>;
	snapshot(): Promise<SessionSnapshot>;
	listAgents(): Promise<AgentInfo[]>;
	getAgent(target: string): Promise<AgentInfo>;
	readAgent(target: string, opts: AgentReadOptions): Promise<PaneReadResult>;
	readPane(paneId: string, opts: PaneReadOptions): Promise<PaneReadResult>;
}

export interface HerdrClientDeps {
	env: Record<string, string | undefined>;
	transport: Transport;
}

export function createClient(deps: HerdrClientDeps): HerdrClient {
	const { env, transport } = deps;
	let pong: Pong | undefined;

	async function ensureAvailable(): Promise<Pong> {
		if (pong) return pong;
		assertHerdrEnv(env);
		pong = await ping(transport);
		return pong;
	}

	/** Every read goes through the gate; a herdr that vanished re-arms the probe. */
	async function guarded<T>(fn: () => Promise<T>): Promise<T> {
		await ensureAvailable();
		try {
			return await fn();
		} catch (err) {
			if (err instanceof HerdrUnavailableError) pong = undefined;
			throw err;
		}
	}

	return {
		ensureAvailable,
		snapshot: () => guarded(() => fetchSnapshot(transport)),
		listAgents: () => guarded(() => listAgents(transport)),
		getAgent: (target) => guarded(() => getAgent(transport, target)),
		readAgent: (target, opts) => guarded(() => readAgent(transport, target, opts)),
		readPane: (paneId, opts) => guarded(() => readPane(transport, paneId, opts)),
	};
}
