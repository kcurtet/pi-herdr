/**
 * The delivery ledger of one caller pane (NUT-190): the last `DELIVERIES_KEPT` request ids this session already had typed,
 * with the time of each delivery — so a `herdr_ask` / `herdr_send` that is repeated with the same `requestId` (a retry after a
 * timeout, a reloaded session that asks again) is answered `duplicate` and nothing is typed a second time.
 *
 * The ledger is the caller's, per pane: `<cacheRoot>/herdr-tools/deliveries/<HERDR_PANE_ID>.json`, `{version, entries: [[key, isoTime], …]}`,
 * the oldest first, read on every call — a new instance in the same pane (a `/reload`, a `/resume`) knows what the previous one
 * delivered. Without a pane or a cache root the ledger is memory only, as long as the process. A file that is missing, unreadable
 * or half-shaped is empty, never a throw: the ledger is a convenience, the tools work without it. A write that cannot happen is swallowed.
 *
 * The id is claimed BEFORE anything is typed and released when nothing was: a prompt herdr refuses left the receiver untouched, so the
 * retry is a first delivery.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../herdr-types.ts";

export const DELIVERIES_KEPT = 128;
/** Under the cache root: where the per-pane ledgers live. */
export const DELIVERIES_DIR = join("herdr-tools", "deliveries");
const VERSION = 1;

export interface Deliveries {
	/** The time of the first delivery of `key`, else undefined: nothing with that key was delivered. */
	deliveredAt(key: string): string | undefined;
	/** Records `key` as delivered now, keeping the last DELIVERIES_KEPT, and answers the ISO time it recorded. */
	record(key: string): string;
	/** Forgets `key`: what followed the claim typed nothing. */
	release(key: string): void;
}

/** The file of one caller pane; undefined without a pane or a cache root. */
export function deliveryFileFor(cacheRoot: string | undefined, paneId: string | undefined): string | undefined {
	const pane = paneId?.trim();
	if (!cacheRoot || !pane) return undefined;
	return join(cacheRoot, DELIVERIES_DIR, `${pane}.json`);
}

/** The ledger of a pane: its file when it has one, else memory. */
export function deliveriesFor(cacheRoot: string | undefined, paneId: string | undefined, clock?: () => Date): Deliveries {
	const file = deliveryFileFor(cacheRoot, paneId);
	return file === undefined ? memoryDeliveries(clock) : fileDeliveries(file, clock);
}

/** A ledger that lives as long as the process. */
export function memoryDeliveries(clock: () => Date = () => new Date()): Deliveries {
	const entries = new Map<string, string>();
	const record = (key: string): string => {
		const at = clock().toISOString();
		entries.delete(key);
		entries.set(key, at);
		kept(entries);
		return at;
	};
	return {
		deliveredAt: (key) => entries.get(key),
		record,
		release: (key) => {
			entries.delete(key);
		},
	};
}

/** Drops the oldest entries beyond DELIVERIES_KEPT. */
function kept(entries: Map<string, string>): Map<string, string> {
	while (entries.size > DELIVERIES_KEPT) entries.delete(entries.keys().next().value as string);
	return entries;
}

/** A ledger over one file, read on every call: what another instance wrote is known at once. */
export function fileDeliveries(file: string, clock: () => Date = () => new Date()): Deliveries {
	const read = (): Map<string, string> => {
		const entries = new Map<string, string>();
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return entries;
		}
		if (!isRecord(parsed) || parsed.version !== VERSION || !Array.isArray(parsed.entries)) return entries;
		for (const entry of parsed.entries) {
			if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") entries.set(entry[0], entry[1]);
		}
		return entries;
	};
	const write = (entries: Map<string, string>): void => {
		try {
			mkdirSync(dirname(file), { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ version: VERSION, entries: [...entries] }));
			renameSync(tmp, file);
		} catch {
			// Unwritable cache: the ledger stays memory-less for this call; the tools work without it.
		}
	};
	return {
		deliveredAt: (key) => read().get(key),
		record: (key) => {
			const entries = read();
			const at = clock().toISOString();
			entries.delete(key);
			entries.set(key, at);
			write(kept(entries));
			return at;
		},
		release: (key) => {
			const entries = read();
			if (entries.delete(key)) write(entries);
		},
	};
}
