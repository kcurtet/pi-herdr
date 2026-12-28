import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** A shared structural stand-in for the pi API surface this extension uses (the index, watch-job-tool and machine tests). */
export interface Registered {
	name: string;
	label: string;
	description: string;
	parameters: { $id?: string; required?: string[]; properties: Record<string, unknown> };
	/** pi's arity: (toolCallId, params, signal, onUpdate, ctx). `params` is `unknown` because each tool's is its own schema's. */
	execute: (id: string, params: unknown, signal?: unknown, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
}

export interface Sent {
	customType: string;
	content: string;
	display?: boolean;
	details?: Record<string, unknown>;
}

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

export interface RegisteredCommand {
	name: string;
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
	getArgumentCompletions?: (argumentPrefix: string) => { value: string; label: string }[] | null;
}

/** Structural stand-in for the pi API surface this extension uses. `branch` seeds the session: what a previous run appended (a resume). */
export function fakePi(branch: unknown[] = []) {
	const tools = new Map<string, Registered>();
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, Handler>();
	const sent: { message: Sent; options: { triggerTurn?: boolean } | undefined }[] = [];
	const sendMessage = vi.fn((message: Sent, options?: { triggerTurn?: boolean }) => void sent.push({ message, options }));
	/** The session file, in memory: `appendEntry` adds here (by reference, like pi's in-memory entry) and `getBranch()` reads it back. */
	const entries: unknown[] = [...branch];
	const appendEntry = vi.fn((customType: string, data?: unknown) => void entries.push({ type: "custom", customType, data }));
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		registerCommand: (name: string, options: Omit<RegisteredCommand, "name">) => void commands.set(name, { name, ...options }),
		on: (event: string, handler: Handler) => void handlers.set(event, handler),
		sendMessage,
		appendEntry,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		commands,
		/** The handlers registered through `pi.on`, by event: a stateless extension registers none (#65). */
		handlers,
		sent,
		sendMessage,
		entries,
		appendEntry,
		/** Without a payload a shutdown is a `quit` (what pi emits on exit); the other reasons pass theirs. */
		async emit(event: "session_start" | "session_shutdown", payload: Record<string, unknown> = event === "session_shutdown" ? { reason: "quit" } : {}): Promise<void> {
			const h = handlers.get(event);
			if (!h) throw new Error(`${event} handler not registered`);
			await h({ type: event, ...payload }, { sessionManager: { getBranch: () => entries } });
		},
	};
}
