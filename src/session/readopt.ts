/**
 * NUT-169: the records the previous instance of this pane left in its launch file (launch-store.ts; the
 * registry loaded them when it was built) are re-adopted as the extension loads — every one of them: nothing
 * is dropped at load. Each record whose agent herdr still lists — by name, through the snapshot — is this
 * session's again: `herdr_close` closes it without `force` and the watcher (src/watcher) follows it again, on
 * the remainder of its original clock (the record keeps `promptedAt` and `timeoutMs`, so the deadline is the
 * prompt's, not the reload's).
 *
 * A located record whose agent is gone keeps the in-session GONE shape (the watcher's own, now a status):
 * `gone` — never polled again, still closable by name without `force`, so its worktree and workspace go
 * through `herdr_close` rather than staying owned by nobody. The one already marked `gone` stays so.
 *
 * An unlocated record is never judged by its agent: it may well be a workspace nobody started an agent in,
 * and its label is `herdr_close`'s to look up (#69's path, D7 included from the record's branch/base/mainCheckout).
 * That covers the one still pending here — no location, no note: its instance died between the record and the
 * creation's answer, and what that creation made (a bare workspace, a worktree) may exist — which becomes
 * unlocated with the reason in its note.
 *
 * A refused snapshot decides nothing, as a failed poll does: every record stays as it was until herdr answers.
 * Nothing is asked when the file brought nothing.
 */
import type { HerdrClient } from "../client/herdr.ts";
import type { LaunchRegistry } from "./launches.ts";
import type { OwnedRegistry } from "./owned.ts";

/** The note of a record whose creation never answered: the instance died before it could. */
const NEVER_ANSWERED = "the instance died before its creation answered";

/**
 * NUT-204: a record the file found `closing` (a `/reload` mid-close) is live again — nothing of that close is re-run
 * here; the load's report names it so `herdr_close` finishes it (the gone-marking applies to it like to any other).
 *
 * Returns that report: "" when no record was found closing. Only the records the file brought are judged: one a
 * launch adds while the snapshot is out is nobody's to mark.
 */
export async function readopt(launches: LaunchRegistry, client: Pick<HerdrClient, "snapshot">): Promise<string> {
	const report = launches.closingAtLoad.map((name) => `herdr-tools: ${name} was being closed when the session reloaded — it is live again; herdr_close ${name} finishes it`).join("\n");
	const inherited = launches.live();
	if (inherited.length === 0) return report;
	for (const rec of inherited) if (launches.pending(rec.name)) launches.markUnlocated(rec, NEVER_ANSWERED);
	let snapshot;
	try {
		snapshot = await client.snapshot();
	} catch {
		return report;
	}
	const living = new Set(snapshot.agents.map((a) => a.name));
	for (const rec of inherited) if (rec.targetId !== "" && rec.status === "live" && !living.has(rec.name)) launches.markGone(rec);
	return report;
}

/**
 * NUT-150: the openings the previous instance of this pane left in the launch file (the `openings` key, loaded by
 * the owned registry when it was built) are re-adopted the same way — with the one difference a pane has: a
 * recorded pane herdr no longer lists is DROPPED at load, and so is an opening whose workspace, tab or pane is
 * gone. Nothing is left to clean for either, so nothing is kept for `herdr_close`: the file shrinks to what
 * herdr still has. A refused snapshot decides nothing, as above: every opening stays as it was written.
 */
export async function readoptOpenings(owned: OwnedRegistry, client: Pick<HerdrClient, "snapshot">): Promise<void> {
	// Captured before the await, as `readopt` captures its records: an opening that lands while the snapshot is in
	// flight is not in it, and is nobody's to judge here — a stale snapshot must not close it.
	const inherited = owned.live().map((rec) => ({ rec, panes: [...rec.panes] }));
	if (inherited.length === 0) return;
	let snapshot;
	try {
		snapshot = await client.snapshot();
	} catch {
		return;
	}
	for (const { rec, panes } of inherited) {
		if (rec.status !== "live") continue;
		for (const pane of panes) if (!snapshot.panes.some((p) => p.pane_id === pane.paneId)) owned.forgetPane(rec, pane.paneId);
		const target = rec.topology === "pane" ? snapshot.panes.some((p) => p.pane_id === rec.targetId) : rec.topology === "tab" ? snapshot.tabs.some((t) => t.tab_id === rec.targetId) : snapshot.workspaces.some((w) => w.workspace_id === rec.targetId);
		if (!target) owned.markClosed(rec);
	}
}
