/**
 * NUT-169: the records the previous instance of this pane left in its launch file (launch-store.ts; the
 * registry loaded them when it was built) are re-adopted as the extension loads. Each one whose agent herdr
 * still lists — by name, through the snapshot — stays this session's: `herdr_close` closes it without `force`
 * and the watcher (src/watcher) follows it again, on the remainder of its original clock (the record keeps
 * `promptedAt` and `timeoutMs`, so the deadline is the prompt's, not the reload's). A record whose agent is
 * gone is marked closed — dropped from the file at load — and one whose creation never completed (no
 * location, no note: its instance died mid-launch) is dropped too: nothing will ever finish it. A refused
 * snapshot decides nothing, as a failed poll does: every record stays until herdr answers. Nothing is asked
 * when the file brought nothing.
 */
import type { HerdrClient } from "../client/herdr.ts";
import type { LaunchRegistry } from "./launches.ts";

/** Only the records the file brought are judged: one a launch adds while the snapshot is out is nobody's to drop. */
export async function readopt(launches: LaunchRegistry, client: Pick<HerdrClient, "snapshot">): Promise<void> {
	const inherited = launches.live();
	if (inherited.length === 0) return;
	for (const rec of inherited) if (launches.pending(rec.name)) launches.markClosed(rec);
	let snapshot;
	try {
		snapshot = await client.snapshot();
	} catch {
		return;
	}
	const living = new Set(snapshot.agents.map((a) => a.name));
	for (const rec of inherited) if (!living.has(rec.name)) launches.markClosed(rec);
}
