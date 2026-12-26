import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

interface Registered {
	name: string;
	label: string;
	description: string;
	parameters: { $id?: string; required?: string[]; properties: Record<string, unknown> };
	execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
}

/** Structural stand-in for the pi API surface this extension uses. */
function fakePi() {
	const tools = new Map<string, Registered>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
	const sendMessage = vi.fn();
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => void handlers.set(event, handler),
		sendMessage,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		handlers,
		sendMessage,
		async startSession(): Promise<void> {
			const h = handlers.get("session_start");
			if (!h) throw new Error("session_start handler not registered");
			await h({}, {});
		},
	};
}

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

describe("extension glue", () => {
	it("registers exactly herdr_status and herdr_read, with $id schemas and model-facing descriptions", () => {
		const f = fakePi();
		extension(f.pi, { env: {} });
		expect([...f.tools.keys()]).toEqual(["herdr_status", "herdr_read"]);
		const status = f.tools.get("herdr_status")!;
		expect(status.parameters.$id).toBe("HerdrStatusParams");
		expect(status.parameters.required).toBeUndefined();
		expect(status.description).toMatch(/scope/);
		expect(status.description).toMatch(/lines/);
		const read = f.tools.get("herdr_read")!;
		expect(read.parameters.$id).toBe("HerdrReadParams");
		expect(read.parameters.required).toEqual(["target"]);
		expect(read.description).toMatch(/pane_id/);
		expect(read.description).toMatch(/200/);
	});

	it("sin HERDR_ENV: session_start warns once (visible, no triggerTurn); tools still registered; calling them fails with the clear error", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" } });
		await f.startSession();
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = f.sendMessage.mock.calls[0] as [{ customType: string; content: string; display: boolean }, { triggerTurn?: boolean } | undefined];
		expect(message.customType).toBe("herdr-tools-unavailable");
		expect(message.display).toBe(true);
		expect(message.content).toMatch(/^herdr-tools: sin herdr \(HERDR_ENV ausente\)/);
		expect(options?.triggerTurn).not.toBe(true);
		expect(f.tools.size).toBe(2);
		await expect(f.tools.get("herdr_status")!.execute("c1", {})).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_read")!.execute("c2", { target: "alpha" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("protocol mismatch at startup → one warning naming both protocols", async () => {
		fake = await startFakeHerdr({ protocol: 21 });
		const f = fakePi();
		extension(f.pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HOME: "/home/kx" } });
		await f.startSession();
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		expect((f.sendMessage.mock.calls[0] as [{ content: string }])[0].content).toBe(
			"herdr-tools: sin herdr (protocolo 21 ≠ 22) — herdr_status y herdr_read devolverán este error.",
		);
	});

	it("malformed pong at session_start → visible error notice (not swallowed), no triggerTurn", async () => {
		fake = await startFakeHerdr();
		fake.on("ping", () => ({ result: { type: "pong", version: "0.9.5" } }));
		const f = fakePi();
		extension(f.pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HOME: "/home/kx" } });
		await f.startSession();
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = f.sendMessage.mock.calls[0] as [{ customType: string; content: string; display: boolean }, { triggerTurn?: boolean } | undefined];
		expect(message.customType).toBe("herdr-tools-error");
		expect(message.display).toBe(true);
		expect(message.content).toMatch(/^herdr-tools: extensión con problemas al contactar herdr — herdr ping — respuesta malformada \(esperado pong/);
		expect(options?.triggerTurn).not.toBe(true);
	});

	it("inside herdr: session_start is silent and the tools return the tree / the clean lines", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w1:p1", HOME: "/home/kx" } });
		await f.startSession();
		expect(f.sendMessage).not.toHaveBeenCalled();
		const st = await f.tools.get("herdr_status")!.execute("c1", { lines: 1 });
		expect(st.content[0]?.type).toBe("text");
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		expect(st.content[0]?.text).toContain("● alpha pi w1:p1 working ~/dev/pi-herdr");
		const rd = await f.tools.get("herdr_read")!.execute("c2", { target: "alpha", lines: 2 });
		expect(rd.content[0]?.text).toBe("todo listo\n186 passed");
		expect(fake.requests.map((r) => r.method)).toEqual(["ping", "session.snapshot", "agent.read", "agent.read", "agent.read", "agent.read"]); // 3 from status + 1 from read
	});

	it("tool errors travel as the §10 message (no wrapping, no stack)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HOME: "/home/kx" } });
		await f.startSession();
		await expect(f.tools.get("herdr_read")!.execute("c1", { target: "ghost" })).rejects.toThrow(
			/^herdr-tools: herdr_read target "ghost" — no existe; agentes: alpha/,
		);
	});
});
