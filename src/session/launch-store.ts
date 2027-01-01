/**
 * Where the session's records outlive the extension instance (NUT-169): ONE JSON file per session,
 * `<cacheRoot>/herdr-tools/launches/<HERDR_PANE_ID>.json` (the cache root is a dependency of the
 * extension — `XDG_CACHE_HOME`, else `~/.cache` — never read from the real `~` by a test). Rewritten
 * atomically on every change of either registry (create, located, prompted, closed), the directory created on
 * demand, the file removed when the last record closes. The key is the pane: two sessions never mix records;
 * without a pane id (no herdr) there is no file and nothing is written.
 *
 * The format: `{ "version": 1, "records": [LaunchRecord, …], "openings": [OwnedRecord, …] }` — one file, one
 * loader, two kinds of record. The launches whole (name, location, the prompt's stamp, the timeout, the close
 * flag, the worktree's fields…, status), `live` unless the file says `gone` (NUT-169: herdr no longer had the
 * agent — kept, never polled, still closable) or `closed` (skipped: it ended). The openings (NUT-150) are the
 * `herdr_open` records with the panes this session created inside them, closable one by one; the key is absent
 * from a file written before NUT-150 and loads as none. A file that is missing, unreadable, of another version
 * or half-shaped loads as what can be trusted of it, never as a throw: the store is a convenience, the tools
 * work without it.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord, isTopology } from "../herdr-types.ts";
import type { LaunchRecord } from "./launches.ts";
import type { OwnedRecord, PaneOpening } from "./owned.ts";

export const LAUNCH_FILE_VERSION = 1;
/** Under the cache root: where the per-pane files live. */
export const LAUNCHES_DIR = join("herdr-tools", "launches");
/** NUT-187: under the cache root, where a launch writes the appended system prompt it was given as a text — `<paneId>.txt`, gone when the record closes. */
export const PROMPTS_DIR = join("herdr-tools", "prompts");

/** NUT-150: what the owned registry writes through and reads back when it is built — the openings, in the same file. */
export interface OpeningStore {
	/** The live openings the file holds; `[]` when there is none or nothing of it can be trusted. Never throws. */
	loadOpenings(): OwnedRecord[];
	/** The openings this session still owns, atomically, next to the records as the file has them; none of either left removes the file. A write that cannot happen is swallowed. */
	saveOpenings(openings: readonly OwnedRecord[]): void;
}

/** What both registries write through and read back when they are built: one file, one loader. */
export interface LaunchStore extends OpeningStore {
	/** The live records the file holds; `[]` when there is none or nothing of it can be trusted. Never throws. */
	load(): LaunchRecord[];
	/** The records this session still owns, atomically, next to the openings as the file has them; none of either left removes the file. A write that cannot happen is swallowed. */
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

/** What the file holds: the two kinds of record, each loaded as what can be trusted of it. */
interface LaunchFile {
	records: LaunchRecord[];
	openings: OwnedRecord[];
}

/**
 * A store over one file: a temporary sibling written whole, then renamed over the file — a reader never sees
 * half of it. Both registries write through it (NUT-150): each save rewrites the file with its own list and the
 * other as the file last had it, so one registry's write never drops the other's records.
 */
export function fileLaunchStore(file: string): LaunchStore {
	// The file as last read or written: read once on demand, so a save before any load keeps what the file holds.
	let held: LaunchFile | undefined;
	const read = (): LaunchFile => (held ??= parseFile(safeParse(readOrEmpty(file))));
	const write = (next: LaunchFile): void => {
		try {
			if (next.records.length === 0 && next.openings.length === 0) {
				rmSync(file, { force: true });
				return;
			}
			writeAtomically(file, JSON.stringify({ version: LAUNCH_FILE_VERSION, records: next.records, openings: next.openings }, null, "\t"));
		} catch {
			// Swallowed on purpose: an unwritable cache is no reason for a launch to fail — the registry works in memory, as before.
		}
	};
	return {
		load(): LaunchRecord[] {
			return [...read().records];
		},
		loadOpenings(): OwnedRecord[] {
			return [...read().openings];
		},
		save(records): void {
			const next = { ...read(), records: [...records] };
			held = next;
			write(next);
		},
		saveOpenings(openings): void {
			const next = { ...read(), openings: [...openings] };
			held = next;
			write(next);
		},
	};
}

/**
 * A file replaced whole: the text goes to a temporary sibling, renamed over the file — a reader never sees half of it — and
 * the temporary goes in any case. Throws when it cannot; the caller decides what an unwritable cache means. The session's
 * per-pane files (this store, the delivery ledger of NUT-190) are the only writers, one per file.
 */
export function writeAtomically(file: string, contents: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, contents);
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function readOrEmpty(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function safeParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Only what can be trusted of a file: a record with a name and a topology, its required strings filled, its optionals only when well-typed; an opening of the `opening` kind with its panes well-typed. */
function parseFile(value: unknown): LaunchFile {
	if (!isRecord(value) || value.version !== LAUNCH_FILE_VERSION) return { records: [], openings: [] };
	return { records: parseRecords(value.records), openings: Array.isArray(value.openings) ? value.openings.flatMap(parseOpening) : [] };
}

function parseRecords(rawRecords: unknown): LaunchRecord[] {
	if (!Array.isArray(rawRecords)) return [];
	const records: LaunchRecord[] = [];
	for (const raw of rawRecords) {
		if (!isRecord(raw) || typeof raw.name !== "string" || !isTopology(raw.topology)) continue;
		// The store never writes a closed record, but a file that says so is believed: it ended, it is nobody's.
		// NUT-204: a `closing` record is read as such — the registry decides (launches.ts: live again, named in the load's report).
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
			status: raw.status === "gone" ? "gone" : raw.status === "closing" ? "closing" : "live",			...defined({
				branch: optional(raw.branch),
				repoWorkspaceId: optional(raw.repoWorkspaceId),
				sharedWith: optional(raw.sharedWith),
				base: optional(raw.base),
				mainCheckout: optional(raw.mainCheckout),
				note: optional(raw.note),
				previousPaneId: optional(raw.previousPaneId),
				promptFile: optional(raw.promptFile),
				prompted: bool(raw.prompted),
				promptedAt: number(raw.promptedAt),
				timeoutMs: number(raw.timeoutMs),
				close: bool(raw.close),
				kind: optional(raw.kind),
			...(raw.revived === true ? { revived: true } : {}),
			...(raw.reusedPane === true ? { reusedPane: true } : {}),
			carriesSelf: bool(raw.carriesSelf),
			sessionId: optional(raw.sessionId),
				piArgs: Array.isArray(raw.piArgs) ? raw.piArgs.filter((v): v is string => typeof v === "string") : undefined,
			}),
		});
	}
	return records;
}

/** NUT-150: an `herdr_open` record as the file has it — a run pane is never one; a malformed pane entry is skipped, a malformed opening is skipped whole. */
function parseOpening(raw: unknown): OwnedRecord[] {
	if (!isRecord(raw) || raw.kind !== "opening" || !isTopology(raw.topology)) return [];
	const text = (v: unknown): string => (typeof v === "string" ? v : "");
	const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
	const panes: PaneOpening[] = [];
	for (const p of Array.isArray(raw.panes) ? raw.panes : []) {
		if (isRecord(p) && typeof p.paneId === "string" && p.paneId !== "" && (p.origin === "open" || p.origin === "split")) panes.push({ paneId: p.paneId, origin: p.origin });
	}
	return [
		{
			kind: "opening",
			topology: raw.topology,
			targetId: text(raw.targetId),
			paneId: text(raw.paneId),
			tabId: text(raw.tabId),
			workspaceId: text(raw.workspaceId),
			label: text(raw.label),
			cwd: text(raw.cwd),
			createdAt,
			panes,
			status: "live",
		},
	];
}

/** The object without its undefined values: an optional absent from the file stays absent from the record. */
function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
	return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
