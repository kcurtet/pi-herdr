import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrUnavailableError } from "../src/errors.ts";
import { CHROME_READ, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

function client(fakeServer: FakeHerdr, env: Record<string, string | undefined> = { ...IN_HERDR, HERDR_SOCKET_PATH: fakeServer.socketPath }): HerdrClient {
	return createClient({ env, transport: socketTransport({ socketPath: fakeServer.socketPath }) });
}

describe("HerdrClient.ensureAvailable", () => {
	it("pings once per session and caches the pong", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const [a, b] = [await c.ensureAvailable(), await c.ensureAvailable()];
		expect(a.protocol).toBe(22);
		expect(b).toBe(a);
		expect(fake.requests.filter((r) => r.method === "ping")).toHaveLength(1);
	});

	it("outside herdr (HERDR_ENV ausente) → 'sin herdr' without touching the socket", async () => {
		fake = await startFakeHerdr();
		const c = client(fake, {});
		await expect(c.snapshot()).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		expect(fake.requests).toHaveLength(0);
	});

	it("protocol mismatch → 'sin herdr (protocolo N ≠ 22)' and every method reports it", async () => {
		fake = await startFakeHerdr({ protocol: 23 });
		const c = client(fake);
		await expect(c.snapshot()).rejects.toThrow("herdr-tools: sin herdr (protocolo 23 ≠ 22)");
		await expect(c.listAgents()).rejects.toThrow("herdr-tools: sin herdr (protocolo 23 ≠ 22)");
	});

	it("herdr dying mid-session → the failing call reports it and the NEXT call re-probes instead of trusting the cache", async () => {
		// A closed fake records nothing, so the sequence is observed through a stub transport.
		const calls: string[] = [];
		let listFails = false;
		const transport: Transport = {
			async request(method) {
				calls.push(method);
				if (method === "ping") return { type: "pong", version: "0.9.5", protocol: 22 };
				if (method === "agent.list") {
					if (listFails) throw new HerdrUnavailableError("socket gone inaccesible — ENOENT");
					return { type: "agent_list", agents: [] };
				}
				throw new Error(`unexpected ${method}`);
			},
		};
		const c = createClient({ env: { ...IN_HERDR }, transport });
		await c.listAgents();
		listFails = true;
		await expect(c.listAgents()).rejects.toBeInstanceOf(HerdrUnavailableError);
		await expect(c.listAgents()).rejects.toBeInstanceOf(HerdrUnavailableError);
		expect(calls).toEqual(["ping", "agent.list", "agent.list", "ping", "agent.list"]);
	});
});

describe("typed reads against the fake server", () => {
	it("snapshot → SessionSnapshot (workspaces → tabs → panes → agents), one request", async () => {
		fake = await startFakeHerdr();
		const snap = await client(fake).snapshot();
		expect(snap.protocol).toBe(22);
		expect(snap.workspaces.map((w) => w.workspace_id)).toEqual(["w1", "w2"]);
		expect(snap.panes.map((p) => p.pane_id)).toEqual(["w1:p1", "w1:p2", "w2:p1", "w2:p2"]);
		expect(snap.agents.map((a) => a.name)).toEqual(["alpha", "beta", undefined]);
		expect(fake.requests.map((r) => r.method)).toEqual(["ping", "session.snapshot"]);
	});

	it("snapshot with a malformed result → explicit §10 error", async () => {
		fake = await startFakeHerdr();
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { workspaces: "nope" } } }));
		await expect(client(fake).snapshot()).rejects.toThrow(/^herdr-tools: herdr session\.snapshot — respuesta malformada/);
	});

	it("readAgent sends {target, source:'recent_unwrapped', lines, strip_ansi:true, format:'text'} and returns result.read", async () => {
		fake = await startFakeHerdr();
		const read = await client(fake).readAgent("alpha", { rawLines: 6 });
		expect(fake.requests[1]).toEqual({
			id: expect.any(String),
			method: "agent.read",
			params: { target: "alpha", source: "recent_unwrapped", lines: 6, strip_ansi: true, format: "text" },
		});
		expect(read.text).toBe(CHROME_READ);
		expect(read.pane_id).toBe("w1:p1");
		expect(read.source).toBe("recent_unwrapped");
	});

	it("readAgent forwards an explicit source (default recent_unwrapped)", async () => {
		fake = await startFakeHerdr();
		await client(fake).readAgent("alpha", { rawLines: 6, source: "visible" });
		expect(fake.requests[1].params.source).toBe("visible");
	});

	it("readPane sends pane_id + source (default recent_unwrapped)", async () => {
		fake = await startFakeHerdr();
		const read = await client(fake).readPane("w1:p2", { rawLines: 3, source: "visible" });
		expect(fake.requests[1].method).toBe("pane.read");
		expect(fake.requests[1].params).toEqual({ pane_id: "w1:p2", source: "visible", lines: 3, strip_ansi: true, format: "text" });
		expect(read.text).toBe(" $ ls\n file-a\n file-b");
	});

	it("herdr error code travels as HerdrMethodError with .code", async () => {
		fake = await startFakeHerdr();
		const err = await client(fake).readAgent("ghost", { rawLines: 3 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError).code).toBe("agent_not_found");
	});

	it("listAgents / getAgent → AgentInfo[] / AgentInfo", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		expect((await c.listAgents()).map((a) => a.name)).toEqual(["alpha", "beta", undefined]);
		expect((await c.getAgent("beta")).pane_id).toBe("w2:p1");
	});
});
