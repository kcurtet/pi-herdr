/**
 * Where the launch registry's live records outlive the extension instance (NUT-169): ONE JSON file per
 * session, `<cacheRoot>/herdr-tools/launches/<HERDR_PANE_ID>.json` (the cache root is a dependency of the
 * extension — `XDG_CACHE_HOME`, else `~/.cache` — never read from the real `~` by a test). Rewritten
 * atomically on every change of the registry (create, located, prompted, closed), the directory created on
 * demand, the file removed when the last record closes. The key is the pane: two sessions never mix records;
 * without a pane id (no herdr) there is no file and nothing is written.
 *
 * The format: `{ "version": 1, "records": [LaunchRecord, …] }` — the records whole (name, location,
 * the prompt's stamp, the timeout, the close flag, the worktree's fields…, status), `live` unless the file
 * says `gone` (NUT-169: herdr no longer had the agent — kept, never polled, still closable) or `closed`
 * (skipped: it ended). A file that is
 * missing, unreadable, of another version or half-shaped loads as what can be trusted of it, never as a
 * throw: the store is a convenience, the tools work without it.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord, isTopology } from "../herdr-types.ts";
import type { LaunchRecord } from "./launches.ts";

export const LAUNCH_FILE_VERSION = 1;
/** Under the cache root: where the per-pane files live. */
export const LAUNCHES_DIR = join("herdr-tools", "launches");

/** What the registry writes through and reads back when it is built. */
export interface LaunchStore {
	/** The live records the file holds; `[]` when there is none or nothing of it can be trusted. Never throws. */
	load(): LaunchRecord[];
	/** The records this session still owns, atomically; none left removes the file. A write that cannot happen is swallowed. */
	save(records: readonly LaunchRecord[]): void;
}

/** The cache root as the freedesktop convention has it: `XDG_CACHE_HOME`, else `HOME/.cache`; nothing without a home. */
export function defaultCacheRoot(env: Record<string, string | undefined>): string | undefined {
	const xdg = env.XDG_CACHE_HOME?.trim();
	if (xdg) return xdg;
	const home = env.HOME?.trim();
	return home ? join(home, ".cache") : undefined;
}

/** The file of one session: per pane, so two sessions never mix records; `undefined` without a pane id or without a cache root. */
export function launchFileFor(cacheRoot: string | undefined, paneId: string | undefined): string | undefined {
	const pane = paneId?.trim();
	if (!cacheRoot || !pane) return undefined;
	return join(cacheRoot, LAUNCHES_DIR, `${pane}.json`);
}

/** A store over one file: a temporary sibling written whole, then renamed over the file — a reader never sees half of it. */
export function fileLaunchStore(file: string): LaunchStore {
	return {
		load(): LaunchRecord[] {
			let text: string;
			try {
				text = readFileSync(file, "utf8");
			} catch {
				return [];
			}
			return parseFile(safeParse(text));
		},
		save(records): void {
			try {
				if (records.length === 0) {
					rmSync(file, { force: true });
					return;
				}
				mkdirSync(dirname(file), { recursive: true });
				const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
				try {
					writeFileSync(tmp, JSON.stringify({ version: LAUNCH_FILE_VERSION, records }, null, "\t"));
					renameSync(tmp, file);
				} finally {
					rmSync(tmp, { force: true });
				}
			} catch {
				// Swallowed on purpose: an unwritable cache is no reason for a launch to fail — the registry works in memory, as before.
			}
		},
	};
}

function safeParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Only what can be trusted: a record with a name and a topology, its required strings filled, its optionals only when well-typed. */
function parseFile(value: unknown): LaunchRecord[] {
	if (!isRecord(value) || value.version !== LAUNCH_FILE_VERSION || !Array.isArray(value.records)) return [];
	const records: LaunchRecord[] = [];
	for (const raw of value.records) {
		if (!isRecord(raw) || typeof raw.name !== "string" || !isTopology(raw.topology)) continue;
		// The store never writes a closed record, but a file that says so is believed: it ended, it is nobody's.
		if (raw.status === "closed") continue;
		const text = (v: unknown): string => (typeof v === "string" ? v : "");
		const optional = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
		const number = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
		const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
		records.push({
			name: raw.name,
			topology: raw.topology,
			targetId: text(raw.targetId),
			paneId: text(raw.paneId),
			tabId: text(raw.tabId),
			workspaceId: text(raw.workspaceId),
			cwd: text(raw.cwd),
			createdAt: number(raw.createdAt) ?? 0,
			status: raw.status === "gone" ? "gone" : "live",			...defined({
				branch: optional(raw.branch),
				repoWorkspaceId: optional(raw.repoWorkspaceId),
				sharedWith: optional(raw.sharedWith),
				base: optional(raw.base),
				mainCheckout: optional(raw.mainCheckout),
				note: optional(raw.note),
				prompted: bool(raw.prompted),
				promptedAt: number(raw.promptedAt),
				timeoutMs: number(raw.timeoutMs),
				close: bool(raw.close),
			}),
		});
	}
	return records;
}

/** The object without its undefined values: an optional absent from the file stays absent from the record. */
function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
	return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
