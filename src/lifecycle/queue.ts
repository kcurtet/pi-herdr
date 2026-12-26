/**
 * The per-receiver queue of messages herdr could not type yet (spec §7, #40): a
 * receiver that is `blocked` (its `agent.prompt` would answer `agent_blocked`,
 * sending nothing) or still launching (`agent_not_ready`) keeps its messages here,
 * in order, until its next transition to `idle|working|done` — or the next
 * `herdr_send` / `herdr_ask` that finds it free. Memory only: nothing survives a
 * restart, and nobody else can see it.
 */

export interface QueuedMessage {
	/** The receiver's pane: the identity of the queue. */
	paneId: string;
	/** What `agent.prompt` takes: the receiver's name, else its pane_id. */
	target: string;
	/** How notices name it. */
	label: string;
	/** The framed text, ready to type. */
	text: string;
	/** Why it could not be typed when it arrived (`blocked`, `arrancando`, a herdr code…). */
	reason: string;
	/** When the lifecycle took it (its clock). */
	queuedAt: number;
}

/** A message as its sender hands it over: the lifecycle stamps `queuedAt` with its own clock. */
export type PendingMessage = Omit<QueuedMessage, "queuedAt">;

export class MessageQueue {
	private readonly byPane = new Map<string, QueuedMessage[]>();

	/** Adds at the end; resolves with how many messages of that pane wait now. */
	add(message: QueuedMessage): number {
		const list = this.byPane.get(message.paneId) ?? [];
		list.push(message);
		this.byPane.set(message.paneId, list);
		return list.length;
	}

	/** What waits for that pane, in order (a copy). */
	pending(paneId: string): QueuedMessage[] {
		return [...(this.byPane.get(paneId) ?? [])];
	}

	/** Panes with something waiting (they get a status subscription: delivery rides their transitions). */
	panes(): string[] {
		return [...this.byPane.keys()].filter((id) => (this.byPane.get(id)?.length ?? 0) > 0);
	}

	/** Takes everything queued for that pane (it is about to be delivered or dropped). */
	take(paneId: string): QueuedMessage[] {
		const list = this.byPane.get(paneId) ?? [];
		this.byPane.delete(paneId);
		return list;
	}

	/** Puts back what could not be delivered after all, keeping the order. */
	putBack(paneId: string, messages: QueuedMessage[]): void {
		if (messages.length === 0) {
			if (!this.byPane.has(paneId)) return;
			this.byPane.delete(paneId);
			return;
		}
		this.byPane.set(paneId, [...messages, ...(this.byPane.get(paneId) ?? [])]);
	}

	get size(): number {
		return [...this.byPane.values()].reduce((n, list) => n + list.length, 0);
	}
}
