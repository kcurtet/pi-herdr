/**
 * The diff the subscription signals trigger (spec §6.3): the snapshot is the
 * only authority. Pure — no I/O — so the state machine is tested without a server.
 *
 * Per watched pane the last seen status is kept; a refresh yields:
 *   - `gone`   when the pane left the snapshot, or the pane stays but its agent
 *               is gone (pi exited, shell left behind);
 *   - `status` when `agent_status` differs from the last one seen.
 * `unknown` is herdr saying "I don't know": it changes nothing, so a
 * `working → unknown → done` sequence still settles from `working`.
 */
import type { AgentStatus, SessionSnapshot } from "../herdr-types.ts";

export type GoneReason = "pane cerrado" | "agente ausente";

export type Transition =
	| { kind: "status"; paneId: string; from: AgentStatus | undefined; to: AgentStatus }
	| { kind: "gone"; paneId: string; reason: GoneReason };

export type LastStatus = Map<string, AgentStatus | undefined>;

export function diffSnapshot(last: LastStatus, snapshot: SessionSnapshot, watchedPaneIds: Iterable<string>): Transition[] {
	const transitions: Transition[] = [];
	for (const paneId of watchedPaneIds) {
		const pane = snapshot.panes.find((p) => p.pane_id === paneId);
		if (!pane) {
			transitions.push({ kind: "gone", paneId, reason: "pane cerrado" });
			continue;
		}
		const agent = snapshot.agents.find((a) => a.pane_id === paneId);
		if (!agent || !pane.agent) {
			transitions.push({ kind: "gone", paneId, reason: "agente ausente" });
			continue;
		}
		if (agent.agent_status === "unknown") continue;
		const from = last.get(paneId);
		if (from !== agent.agent_status) transitions.push({ kind: "status", paneId, from, to: agent.agent_status });
	}
	return transitions;
}

/** Whether a status change is a settle candidate: `idle|done` FROM `working` (the only settle the spec accepts). */
export function isSettleCandidate(change: Extract<Transition, { kind: "status" }>): boolean {
	return change.from === "working" && (change.to === "idle" || change.to === "done");
}
