/**
 * What `session_start` does (spec §6.1) — in this order, and never throwing:
 *
 *   registry   rebuilt from the session branch (`pi.appendEntry` entries);
 *   ping       no herdr: one visible notice, the tools stay registered, the live
 *              records stay live and unwatched;
 *   reconcile  ONE snapshot: every live record settles (already `done`), is
 *              watched again where its agent is now, or is closed because the
 *              agent is gone; a snapshot that cannot be read leaves everything
 *              live and says so;
 *   subscribe  the global feed (§6.2).
 *
 * Every NOTICE here is visible without a turn. The reconcile itself may deliver
 * lifecycle events — a dispatch found `done` settles now, one found `blocked`
 * is said now — and those trigger a turn like any lifecycle event (index.ts
 * decides how each kind reaches pi).
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import type { DispatchLifecycle } from "./lifecycle.ts";
import { resumedNotice } from "./notify.ts";
import { restoreRegistry } from "./persist.ts";
import type { DispatchRegistry } from "./registry.ts";
import type { InvalidationFeed } from "../state/feed.ts";

export type NoticeKind = "unavailable" | "error" | "info";

export interface SessionStartDeps {
	client: HerdrClient;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	feed: InvalidationFeed;
	/** The session branch as pi holds it (`sessionManager.getBranch()`), in order. */
	branch: readonly unknown[];
	/** A visible notice without a turn. `unavailable`: herdr is not usable from this session. */
	notice: (kind: NoticeKind, content: string) => void;
}

export async function startSession(deps: SessionStartDeps): Promise<void> {
	const { client, registry, lifecycle, feed, notice } = deps;
	// 1. Registry. The branch is data: what cannot be read of it is reported, the start goes on.
	const restored = restoreRegistry(deps.branch);
	registry.adoptAll(restored.records);
	if (restored.ignored.length > 0) notice("error", `herdr-tools: entradas del registro de despachos ignoradas — ${restored.ignored.join("; ")}`);
	// 2. Ping. Without herdr there is nothing to watch or close: the records stay as written.
	try {
		await client.ensureAvailable();
	} catch (err) {
		const unavailable = err instanceof HerdrUnavailableError;
		const orphans = registry.live().map((r) => r.agent);
		const tail = orphans.length > 0 ? ` Despachos de esta sesión que quedan vivos SIN vigilar: ${orphans.join(", ")} — ciérralos con herdr_close cuando herdr responda.` : "";
		notice(
			unavailable ? "unavailable" : "error",
			(unavailable ? `${err.message} — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_delegate, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error.` : `herdr-tools: extensión con problemas al contactar herdr — ${withoutPrefix(err)}`) + tail,
		);
		return;
	}
	// 3. Reconcile. Only when there is something live: a session without dispatches stays silent.
	const live = registry.live();
	if (live.length > 0) {
		try {
			const summary = resumedNotice(await lifecycle.reconcile());
			if (summary) notice("info", summary);
		} catch (err) {
			notice(
				"error",
				`herdr-tools: el registro de despachos no se pudo reconciliar con herdr — ${withoutPrefix(err)}; quedan vivos SIN vigilar: ${live.map((r) => r.agent).join(", ")} — ciérralos con herdr_close, o vuelve a arrancar cuando herdr responda.`,
			);
		}
	}
	// 4. The global subscription (§6.2): every event re-reads the snapshot. A herdr that
	// refuses it is reported once; every successful tool call re-arms the feed (rearmFeed).
	try {
		await feed.start();
	} catch (err) {
		notice("error", `herdr-tools: suscripción de eventos no disponible — ${withoutPrefix(err)}; los eventos de los despachos pueden no llegar (se reintenta en cada tool call)`);
	}
}
