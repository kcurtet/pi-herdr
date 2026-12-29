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

/** The note of a record whose creation never answered: the instance died before it could. */
const NEVER_ANSWERED = "the instance died before its creation answered";

/** Only the records the file brought are judged: one a launch adds while the snapshot is out is nobody's to mark. */
export async function readopt(launches: LaunchRegistry, client: Pick<HerdrClient, "snapshot">): Promise<void> {
	const inherited = launches.live();
	if (inherited.length === 0) return;
	for (const rec of inherited) if (launches.pending(rec.name)) launches.markUnlocated(rec, NEVER_ANSWERED);
	let snapshot;
	try {
		snapshot = await client.snapshot();
	} catch {
		return;
	}
	const living = new Set(snapshot.agents.map((a) => a.name));
	for (const rec of inherited) if (rec.targetId !== "" && rec.status === "live" && !living.has(rec.name)) launches.markGone(rec);
}
