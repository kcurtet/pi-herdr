/**
 * The registry as the pi session keeps it (spec §6.1): two custom entry types in
 * the session branch — `herdr-dispatch` when a dispatch opens (and when its
 * location changes on resume), `herdr-dispatch-close` when it closes. Written
 * with `pi.appendEntry` (never sent to the LLM), read back from
 * `sessionManager.getBranch()` in order: the registry is the replay of the
 * branch — a record replaces the previous one of the same agent, a close
 * closes it.
 *
 * Sessions written by the extension before the rewrite are read the same way:
 * `dispatch-record` / `dispatch-close` (and, from before its rename,
 * `herdr-dispatch-record` / `herdr-dispatch-close`) — the reader is ported from
 * main's `src/registry.ts`. Read-only: nothing is ever written in those shapes.
 *
 * The reader is total: an entry that is not ours is skipped, an entry of ours
 * that does not hold a record is reported and skipped. A broken entry must
 * never keep a session from starting.
 */
import { isRecord, type Topology } from "../herdr-types.ts";
import type { DispatchRecord, WorktreeRef } from "./registry.ts";

export const DISPATCH_RECORD_TYPE = "herdr-dispatch";
export const DISPATCH_CLOSE_TYPE = "herdr-dispatch-close";
/** Written by the extension before the rewrite (main) and before its rename: read, never written. */
export const LEGACY_RECORD_TYPES: readonly string[] = ["dispatch-record", "herdr-dispatch-record"];
export const LEGACY_CLOSE_TYPES: readonly string[] = ["dispatch-close", "herdr-dispatch-close"];

const TOPOLOGIES: readonly Topology[] = ["tab", "pane", "workspace"];

export interface RestoredRegistry {
	/** One record per agent, with the status its last entry left it in, in branch order of first appearance. */
	records: DispatchRecord[];
	/** Entries of ours that could not be read, one line each: reported by the caller, never fatal. */
	ignored: string[];
}

export function restoreRegistry(entries: readonly unknown[]): RestoredRegistry {
	const byName = new Map<string, DispatchRecord>();
	const ignored: string[] = [];
	for (const [index, raw] of entries.entries()) {
		if (!isRecord(raw) || raw.type !== "custom" || typeof raw.customType !== "string") continue;
		const ours = raw.customType === DISPATCH_RECORD_TYPE || LEGACY_RECORD_TYPES.includes(raw.customType);
		const close = raw.customType === DISPATCH_CLOSE_TYPE || LEGACY_CLOSE_TYPES.includes(raw.customType);
		if (!ours && !close) continue;
		const where = `entrada ${typeof raw.id === "string" ? raw.id : `#${index}`} (${raw.customType})`;
		if (close) {
			const agent = isRecord(raw.data) ? text(raw.data.agent) : undefined;
			if (agent === undefined) ignored.push(`${where}: cierre sin agente`);
			// A close for a record the branch does not hold is nothing to do (not an error).
			else if (byName.has(agent)) byName.get(agent)!.status = "closed";
			continue;
		}
		const parsed = parseRecord(raw.data);
		if (parsed.record) byName.set(parsed.record.agent, parsed.record);
		else ignored.push(`${where}: ${parsed.why}`);
	}
	return { records: [...byName.values()], ignored };
}

type Parsed = { record: DispatchRecord; why?: undefined } | { record?: undefined; why: string };

/**
 * Field by field, so a session written by another version of the extension is
 * read as far as it makes sense: the fields a live dispatch needs to be closed
 * and watched are required, the descriptive ones default. Legacy mapping: the
 * whole `task` of an old record yields its first line as `title`, `kind`
 * defaults to pi, `piArgs` / `interruptGrace` (not part of the record any more)
 * are dropped.
 */
function parseRecord(data: unknown): Parsed {
	if (!isRecord(data)) return { why: "sin datos" };
	const base = nonEmptyStrings(data, ["agent", "taskId", "targetId", "paneId", "cwd"]);
	if (!base) return { why: "falta un campo de texto (agent, taskId, targetId, paneId, cwd)" };
	const topology = TOPOLOGIES.find((t) => t === data.topology);
	if (!topology) return { why: `topology ${quote(data.topology)} no vale` };
	if (typeof data.keepOpen !== "boolean") return { why: "keepOpen no es un booleano" };
	if (typeof data.createdAt !== "number") return { why: "createdAt no es un número" };
	if (data.status !== "live" && data.status !== "closed") return { why: `status ${quote(data.status)} no vale` };
	const record: DispatchRecord = {
		agent: base.agent,
		taskId: base.taskId,
		topology,
		targetId: base.targetId,
		paneId: base.paneId,
		// Not in the legacy record: filled from herdr when the dispatch is reconciled.
		tabId: text(data.tabId) ?? "",
		workspaceId: text(data.workspaceId) ?? "",
		cwd: base.cwd,
		keepOpen: data.keepOpen,
		createdAt: data.createdAt,
		status: data.status,
		kind: text(data.kind) ?? "pi",
		title: text(data.title) ?? firstLine(text(data.task)),
	};
	const worktree = parseWorktree(data.worktree);
	if (worktree) record.worktree = worktree;
	const setupCommand = text(data.setupCommand);
	if (setupCommand !== undefined) record.setupCommand = setupCommand;
	return { record };
}

function parseWorktree(value: unknown): WorktreeRef | undefined {
	if (!isRecord(value)) return undefined;
	const fields = nonEmptyStrings(value, ["repo", "dir", "branch"]);
	return fields ? { repo: fields.repo, dir: fields.dir, branch: fields.branch } : undefined;
}

/** Every key present as a non-empty string, or nothing. */
function nonEmptyStrings(data: Record<string, unknown>, keys: string[]): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	for (const key of keys) {
		const value = text(data[key]);
		if (value === undefined) return undefined;
		out[key] = value;
	}
	return out;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** First non-empty line, cut like `taskTitle` (the dispatch's own rule for the title). */
function firstLine(task: string | undefined): string {
	return (task?.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 80);
}

function quote(value: unknown): string {
	return typeof value === "string" ? `"${value}"` : String(value);
}
