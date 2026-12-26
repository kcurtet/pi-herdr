/**
 * Vigías (spec §6.3, #35): agents this session did NOT dispatch, watched through
 * the same transitions as the dispatches. A watch is memory only — no task id,
 * nothing to persist (#36 does that for dispatches), nothing to close.
 */

export interface Watch {
	/** The watched pane: the identity of the watch (an unnamed agent has only this). */
	paneId: string;
	/** The agent's name; null when it has none (it is then addressed by its pane). */
	agent: string | null;
	/** What the notifications call it: the caller's label or `<kind> <basename(cwd)>`. */
	label: string;
	/** false (default): the watch ends with the first settle; true: every settle notifies. */
	keep: boolean;
	/**
	 * What the notices put in brackets when the label alone would be ambiguous (two watches of one
	 * call with the same default label): `<label> (<agent>|<pane>)`. Otherwise the label is used as is.
	 */
	header?: string;
}

/** The subject of a watch's notices: `[<header>]`, or `[<label>]` when the label says enough. */
export function watchHeader(watch: Watch): string {
	return watch.header ?? watch.label;
}

/** Watches keyed by pane; addressed by agent name or pane_id like every `target`. */
export class WatchList {
	private readonly byPane = new Map<string, Watch>();

	/** Adds the watch, replacing whatever watched that pane before (one watch per pane). */
	add(watch: Watch): Watch {
		this.byPane.set(watch.paneId, watch);
		return watch;
	}

	get(paneId: string): Watch | undefined {
		return this.byPane.get(paneId);
	}

	/** The watch on that pane, or the one on the agent with that name. */
	find(target: string): Watch | undefined {
		return this.byPane.get(target) ?? this.all().find((w) => w.agent === target);
	}

	remove(paneId: string): Watch | undefined {
		const watch = this.byPane.get(paneId);
		this.byPane.delete(paneId);
		return watch;
	}

	/** In the order they were added. */
	all(): Watch[] {
		return [...this.byPane.values()];
	}
}
