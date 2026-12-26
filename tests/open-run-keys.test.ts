import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { openPanel, type OpenResult } from "../src/intents/open.ts";
import { OwnedRegistry } from "../src/lifecycle/owned.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p2", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };

interface Rig {
	client: HerdrClient;
	owned: OwnedRegistry;
	env: Record<string, string | undefined>;
	open(args: Record<string, unknown>): Promise<OpenResult>;
	/** Injected clock: `now` is bumped by `tickMs` on every call. */
	setClock(startMs: number, tickMs: number): void;
}

function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}): Rig {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env: herdrEnv });
	const owned = new OwnedRegistry();
	const clock = { now: 0, tick: 0, calls: 0 };
	const now = () => clock.now + clock.tick * clock.calls++;
	return {
		client,
		owned,
		env: herdrEnv,
		open: (args) => openPanel(client, args, { env: herdrEnv, cwd: "/tmp", owned }),
		setClock: (startMs, tickMs) => {
			clock.now = startMs;
			clock.tick = tickMs;
			clock.calls = 0;
		},
	};
}

const calls = (server: FakeHerdr, method: string) => server.requests.filter((r) => r.method === method).map((r) => r.params);

describe("herdr_open (muestra GO/no-GO)", () => {
	it("topology tab: ids devueltos, tab.create grabado con focus:false y anclado a la workspace de esta sesión; el pane aparece en el snapshot", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "tab", label: "build" });
		expect(result).toMatchObject({ topology: "tab", workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p3", label: "build" });
		expect(calls(fake, "tab.create")).toEqual([{ cwd: "/tmp", label: "build", workspace_id: "w1", focus: false }]);
		const snapshot = await r.client.snapshot();
		expect(snapshot.tabs.map((t) => t.tab_id)).toContain("w1:t2");
		expect(snapshot.panes.map((p) => p.pane_id)).toContain("w1:p3");
		expect(snapshot.panes.find((p) => p.pane_id === "w1:p3")).toMatchObject({ focused: false, cwd: "/tmp" });
		expect(r.owned.find("w1:t2")).toMatchObject({ kind: "opening", topology: "tab", targetId: "w1:t2", paneId: "w1:p3", status: "live" });
	});
});

describe("herdr_open: las otras dos topologías", () => {
	it("topology pane → pane.split de ESTE panel (HERDR_PANE_ID) con direction down, focus:false; se registra como opening", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "pane", direction: "down", cwd: "/tmp" });
		expect(result).toMatchObject({ topology: "pane", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p3", label: "" });
		expect(calls(fake, "pane.split")).toEqual([{ direction: "down", cwd: "/tmp", target_pane_id: "w1:p2", focus: false }]);
		expect(result.text).toMatch(/^Abierto pane w1:p3 \(split down de w1:p2, tab w1:t1\), sin foco, cwd \/tmp\./);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "opening", topology: "pane", targetId: "w1:p3" });
	});

	it("topology workspace → workspace.create con label por defecto = basename(cwd) y focus:false", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "workspace", cwd: "/home/kx/dev/nyx" });
		expect(result).toMatchObject({ topology: "workspace", workspaceId: "w3", tabId: "w3:t1", paneId: "w3:p1", label: "nyx" });
		expect(calls(fake, "workspace.create")).toEqual([{ cwd: "/home/kx/dev/nyx", label: "nyx", focus: false }]);
		expect(result.text).toMatch(/^Abierto workspace w3 "nyx" \(tab w3:t1, pane w3:p1\), sin foco/);
		expect(r.owned.find("w3")).toMatchObject({ kind: "opening", topology: "workspace", targetId: "w3" });
	});
});

describe("herdr_open: validaciones antes de crear nada", () => {
	it("topology pane sin HERDR_PANE_ID → error; sin llamada de creación", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: undefined });
		await expect(r.open({ topology: "pane" })).rejects.toThrow(/^herdr-tools: herdr_open topology pane — HERDR_PANE_ID ausente/);
		expect(calls(fake, "pane.split")).toEqual([]);
	});

	it("cwd inexistente → error; topología o direction fuera de lista → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.open({ cwd: "/no/existe/37" })).rejects.toThrow(/herdr_open cwd — no existe/);
		await expect(r.open({ topology: "window" })).rejects.toThrow(/herdr_open topology — debe ser uno de tab\|pane\|workspace/);
		await expect(r.open({ topology: "tab", direction: "down" })).rejects.toThrow(/herdr_open direction — solo con topology pane/);
		expect(calls(fake, "tab.create")).toEqual([]);
	});
});
