/**
 * `herdr_watch` / `herdr_unwatch` (spec §4, §6.3; #35): watch agents this session
 * did NOT dispatch and get the dispatches' notifications — `blocked`,
 * `settled (idle|done)` with the clean output, `gone` — without anything ever
 * being closed.
 *
 * A watch is decided on the snapshot before it is added: targets are agent names
 * or pane_ids, its label is the caller's or `<kind> <basename(cwd)>`.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { basename } from "node:path";
import { HerdrToolsError } from "../errors.ts";
import type { AgentInfo } from "../herdr-types.ts";
import { describeAgents } from "./format.ts";
import type { DispatchLifecycle, WatchInput } from "../lifecycle/lifecycle.ts";
import type { Watch } from "../lifecycle/watch.ts";
import type { DispatchRegistry } from "../lifecycle/registry.ts";

export interface WatchArgs {
	targets?: string[];
	keep?: boolean;
	label?: string;
}

export interface UnwatchArgs {
	targets?: string[];
}

/** What `herdr_watch` needs: the lifecycle that owns the watches, the registry (own dispatches are refused) and this pi's env (`HERDR_PANE_ID`). */
export interface WatchEnv {
	lifecycle: DispatchLifecycle;
	registry: DispatchRegistry;
	env: Record<string, string | undefined>;
}

/** What `herdr_watch` reports back per target: the watch it created (its label, its agent, its pane). */
export type Watched = Omit<Watch, "header">;

export interface WatchResult {
	text: string;
	watching: Watched[];
	/** Targets that matched no agent: named in the text; the found ones are watched all the same. */
	notFound: string[];
}

/** `label` default (spec §6.3): the agent's kind and the name of its working directory (the kind alone without a cwd). */
export function defaultWatchLabel(agent: AgentInfo): string {
	const dir = basename(agent.cwd ?? "").trim();
	return dir ? `${agent.agent ?? "?"} ${dir}` : (agent.agent ?? "?");
}

/** `targets` as the model sent them: trimmed, blanks dropped (an omitted list is an empty one). */
export function normalizeTargets(raw: string[] | undefined): string[] {
	return (raw ?? []).map((t) => t.trim()).filter((t) => t !== "");
}

/** `<label> (<name>, <pane>)`: how a watch is named everywhere it is listed; an unnamed agent is addressed by its pane only. */
export function watchName(w: { label: string; agent?: string | null; paneId: string }): string {
	return `${w.label} (${w.agent ? `${w.agent}, ${w.paneId}` : w.paneId})`;
}

/** The `herdr_watch` answer for one target: `Vigilando <label> (<name>, <pane>)[, keep]`. */
function watchingLine(w: Watched): string {
	return `Vigilando ${watchName(w)}${w.keep ? ", keep" : ""}`;
}

export async function watch(client: HerdrClient, args: WatchArgs, env: WatchEnv): Promise<WatchResult> {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const targets = normalizeTargets(args.targets);
	if (targets.length === 0) throw HerdrToolsError.validation("herdr_watch targets", "vacío — pasa nombres de agentes o pane_ids (w1:p2)");
	if (args.keep !== undefined && typeof args.keep !== "boolean") {
		throw HerdrToolsError.validation("herdr_watch keep", `debe ser true o false (recibido ${JSON.stringify(args.keep)})`);
	}
	if (args.label !== undefined && typeof args.label !== "string") {
		throw HerdrToolsError.validation("herdr_watch label", `debe ser un texto (recibido ${JSON.stringify(args.label)})`);
	}
	const givenLabel = args.label?.trim();
	if (args.label !== undefined && !givenLabel) throw HerdrToolsError.validation("herdr_watch label", "vacío — pasa un texto o omítelo para usar el del agente");
	const keep = args.keep === true;
	// Decided on the snapshot BEFORE a watch is added (spec §6.3): the only effect of this call is
	// the watches themselves, so a refused target refuses the whole call — even mixed with foreign ones.
	const snapshot = await client.snapshot();
	// A foreign agent to watch, with the label (and notice header) its notifications will use.
	const resolved: { agent: AgentInfo; label: string; keep: boolean; header?: string }[] = [];
	const panes = new Set<string>();
	const notFound: string[] = [];
	const refused: string[] = [];
	for (const target of targets) {
		const agent = snapshot.agents.find((a) => a.name === target) ?? snapshot.agents.find((a) => a.pane_id === target);
		if (!agent) {
			notFound.push(target);
			continue;
		}
		// One watch per pane: a pane named twice (by name and by pane_id) is watched once.
		if (panes.has(agent.pane_id)) continue;
		panes.add(agent.pane_id);
		const named = agent.name ? `${agent.name} (${agent.pane_id})` : agent.pane_id;
		// Own = a live dispatch on that pane, or a name taken by one (a dispatch in flight reserves it before registering).
		const own = (!!agent.name && env.registry.liveNames().has(agent.name)) || env.registry.byPane(agent.pane_id).length > 0;
		if (own) refused.push(`${named} es un despacho de esta sesión: ya recibes sus eventos (settled/blocked/gone)`);
		else if (agent.pane_id === env.env.HERDR_PANE_ID) refused.push(`${named} es tu propio panel: vigilarte a ti mismo te haría recibir tus propios settles como eventos`);
		else resolved.push({ agent, label: givenLabel || defaultWatchLabel(agent), keep });
	}
	if (refused.length > 0) throw HerdrToolsError.validation("herdr_watch targets", `${refused.join("; ")}; vigila solo agentes ajenos`);
	// One label is for one agent. An explicit one naming several is refused before anything is watched;
	// with the default, two targets of this call may share a label (same kind, same directory name): only
	// then the notices' header says who is who.
	const named = (agent: AgentInfo) => (agent.name ? `${agent.name} (${agent.pane_id})` : agent.pane_id);
	if (givenLabel && resolved.length > 1) {
		throw HerdrToolsError.validation("herdr_watch label", `"${givenLabel}" nombraría a ${resolved.length} agentes: ${resolved.map((r) => named(r.agent)).join(", ")}; un label es para un agente: pasa un solo target u omite label`);
	}
	if (!givenLabel) {
		const sharing = new Map<string, number>();
		for (const r of resolved) sharing.set(r.label, (sharing.get(r.label) ?? 0) + 1);
		for (const r of resolved) if ((sharing.get(r.label) ?? 0) > 1) r.header = `${r.label} (${r.agent.name ?? r.agent.pane_id})`;
	}
	// The watches are built once and applied in ONE call (one change of the subscription set); the
	// answer reports those same objects.
	const applied: WatchInput[] = resolved.map(({ agent, label, keep, header }) => ({
		watch: { paneId: agent.pane_id, agent: agent.name ?? null, label, keep, header },
		initial: agent.agent_status,
	}));
	await env.lifecycle.watchAll(applied);
	const watching: Watched[] = applied.map(({ watch: { label, agent, paneId, keep } }) => ({ label, agent, paneId, keep }));
	const available = `Disponibles: ${describeAgents(snapshot.agents)}`;
	if (watching.length === 0) throw HerdrToolsError.validation("herdr_watch targets", `no encontrados: ${notFound.join(", ")}. ${available}`);
	const lines = watching.map(watchingLine);
	// Some were watched: that happened, so the answer says it and names the rest instead of throwing.
	if (notFound.length > 0) lines.push(`No encontrados: ${notFound.join(", ")}. ${available}`);
	return { text: lines.join("\n"), watching, notFound };
}

/** `herdr_unwatch`: what the watch intents need is just the lifecycle that owns the watches. */
export interface UnwatchEnv {
	lifecycle: DispatchLifecycle;
}

/**
 * Ends watches by agent name or pane_id, or every watch when `targets` is omitted. One
 * line per target; a target that was not watched is named as such (idempotent, nothing throws).
 * An explicitly empty list is NOT "all": it is an error, so a slip cannot drop every watch.
 */
export async function unwatch(client: HerdrClient, args: UnwatchArgs, env: UnwatchEnv): Promise<string> {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const targets = normalizeTargets(args.targets);
	if (args.targets !== undefined && targets.length === 0) {
		throw HerdrToolsError.validation("herdr_unwatch targets", "vacío — omite targets para retirar todos");
	}
	if (targets.length === 0) {
		const all = env.lifecycle.unwatchAll();
		return all.length === 0 ? "No hay vigilados." : all.map((w) => `Sin vigilar: ${watchName(w)}`).join("\n");
	}
	return targets.map((target) => {
		const ended = env.lifecycle.unwatch(target);
		return ended ? `Sin vigilar: ${watchName(ended)}` : `${target} no era vigilado`;
	}).join("\n");
}
