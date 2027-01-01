/**
 * The receiver of a message or a question (`to` of `herdr_send` / `herdr_ask`, spec
 * §4): an agent name or a pane_id, "as herdr_status prints them". Decided on the
 * snapshot before anything is sent; a target that is not an agent is an error that
 * lists what IS there, so the model can retry.
 */
import { HerdrToolsError } from "../errors.ts";
import type { AgentInfo, AgentStatus, SessionSnapshot } from "../herdr-types.ts";
import { describeAgents } from "./format.ts";

export interface Receiver {
	agent: AgentInfo;
	/** What the `agent.*` calls take: the name, else the pane_id. */
	target: string;
	/** How the answers name it: the name when it has one, else its pane. */
	label: string;
}

export interface ReceiverQuery {
	to: string;
	/** The tool asking (`herdr_send`, `herdr_ask`): its errors are named after it. */
	tool: string;
	/** This pi's environment: its own pane is refused as a receiver. */
	env: Record<string, string | undefined>;
	/** NUT-190: an idempotent request names a gone target `not_found` (the caller may retry with another one); undefined = today's error. */
	requestId?: string;
}

/** The agent `to` names. Errors: this pi's own pane; a pane without an agent (a shell: nobody would read it); no such agent. */
export function resolveReceiver(snapshot: SessionSnapshot, query: ReceiverQuery): Receiver {
	const { to, tool } = query;
	const env = query.env;
	const what = `${tool} to "${to}"`;
	const byName = snapshot.agents.find((a) => a.name === to);
	const agent = byName ?? snapshot.agents.find((a) => a.pane_id === to);
	if (agent && agent.pane_id === env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation(what, `it is your own pane (${agent.pane_id}${byName ? `, agent "${byName.name}"` : ""}): you do not send messages to yourself`);
	}
	if (!agent) {
		const bare = snapshot.panes.some((p) => p.pane_id === to);
		const gone = bare ? `${to} is a pane without an agent (a shell: nobody would read it)` : "does not exist";
		throw HerdrToolsError.validation(what, `${query.requestId ? "not_found: " : ""}${gone}; agents: ${describeAgents(snapshot.agents)}`);
	}
	return { agent, target: agent.name ?? agent.pane_id, label: agent.name ?? agent.pane_id };
}

/** `<name> (<pane>, <state>)`, or `<pane> (<state>)` when it has no name. */
export function describeState(receiver: Receiver, state: AgentStatus): string {
	const { name, pane_id } = receiver.agent;
	return name ? `${name} (${pane_id}, ${state})` : `${pane_id} (${state})`;
}
