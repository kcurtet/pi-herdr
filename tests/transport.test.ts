import { describe, expect, it, afterEach } from "vitest";
import { CHROME_READ, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { HerdrMethodError, HerdrUnavailableError } from "../src/errors.ts";
import { EXPECTED_PROTOCOL, isRecord } from "../src/herdr-types.ts";
import { ping } from "../src/transport/ping.ts";
import { herdrUnavailableReason, resolveSocketPath } from "../src/transport/resolve.ts";
import { CONTROL_TIMEOUT_MS, socketTransport, type Transport } from "../src/transport/socket.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

describe("socket transport (one connection per request, JSON line)", () => {
	it("ping against the fake → pong with protocol 22; the request is {id, method, params}", async () => {
		fake = await startFakeHerdr();
		const pong = await ping(socketTransport({ socketPath: fake.socketPath }));
		expect(pong.protocol).toBe(EXPECTED_PROTOCOL);
		expect(pong.version).toBe("0.9.5");
		expect(fake.requests).toHaveLength(1);
		const req = fake.requests[0];
		expect(req.method).toBe("ping");
		expect(req.params).toEqual({});
		expect(typeof req.id).toBe("string");
		expect(req.id.length).toBeGreaterThan(0);
	});

	it("two requests → two distinct ids and two recorded requests", async () => {
		fake = await startFakeHerdr();
		const t = socketTransport({ socketPath: fake.socketPath });
		await ping(t);
		await t.request("agent.list", {});
		expect(fake.requests.map((r) => r.id)).toEqual([expect.any(String), expect.any(String)]);
		expect(new Set(fake.requests.map((r) => r.id)).size).toBe(2);
		expect(fake.requests[1].method).toBe("agent.list");
	});

	it("protocol mismatch → explicit 'sin herdr (protocolo N ≠ 22)'", async () => {
		fake = await startFakeHerdr({ protocol: 21 });
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrUnavailableError);
		expect((err as Error).message).toBe("herdr-tools: sin herdr (protocolo 21 ≠ 22)");
	});

	it("herdr error envelope {id, error:{code,message}} → HerdrMethodError 'herdr-tools: herdr <method>: <code> — <message>' keeping .code", async () => {
		fake = await startFakeHerdr();
		const err = await socketTransport({ socketPath: fake.socketPath })
			.request("agent.read", { target: "nobody", source: "recent_unwrapped" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		const e = err as HerdrMethodError;
		expect(e.message).toBe("herdr-tools: herdr agent.read: agent_not_found — agent target nobody not found");
		expect(e.code).toBe("agent_not_found");
		expect(e.method).toBe("agent.read");
	});

	it("successful result is returned unwrapped (result.read.text from agent.read)", async () => {
		fake = await startFakeHerdr();
		const result = await socketTransport({ socketPath: fake.socketPath }).request("agent.read", {
			target: "alpha",
			source: "recent_unwrapped",
			lines: 6,
		});
		expect(isRecord(result)).toBe(true);
		const read = (result as { read: { text: string } }).read;
		expect(read.text).toBe(CHROME_READ);
	});
});

describe("socket failures → format §10, no stack traces leaking", () => {
	it("missing socket → 'herdr-tools: sin herdr (socket <path> inaccesible — ENOENT)'", async () => {
		const path = "/tmp/fake-herdr-does-not-exist/herdr.sock";
		const err = await ping(socketTransport({ socketPath: path })).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrUnavailableError);
		expect((err as Error).message).toBe(`herdr-tools: sin herdr (socket ${path} inaccesible — ENOENT)`);
	});

	it("connection reset by peer → sin herdr (socket inaccesible — ECONNRESET/EPIPE)", async () => {
		fake = await startFakeHerdr();
		fake.setResponder((_req, sock) => sock.destroy());
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrUnavailableError);
		// The peer dropping the connection surfaces either as an errno (ECONNRESET/EPIPE)
		// or as a clean close before any line; both mean "socket inaccesible".
		expect((err as Error).message).toMatch(/^herdr-tools: sin herdr \(socket .* inaccesible — (ECONNRESET|EPIPE|conexión cerrada sin respuesta)\)$/);
	});

	it("response id ≠ request id → §10 error (never answer a request with someone else's reply)", async () => {
		fake = await startFakeHerdr();
		fake.setResponder((_req, sock) => sock.end(`${JSON.stringify({ id: "bogus", result: { type: "pong", version: "0.9.5", protocol: 22 } })}\n`));
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect((err as Error).message).toMatch(/^herdr-tools: herdr ping — respuesta con id "bogus" ≠ "pi-herdr:\d+:\d+"$/);
	});

	it("closed without a line → sin herdr (conexión cerrada sin respuesta)", async () => {
		fake = await startFakeHerdr();
		fake.setResponder((_req, sock) => sock.end());
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect((err as Error).message).toMatch(/^herdr-tools: sin herdr \(socket .* inaccesible — conexión cerrada sin respuesta\)$/);
	});

	it("no answer within the timeout → 'herdr-tools: herdr <method> — timeout tras N ms sin respuesta'", async () => {
		fake = await startFakeHerdr();
		fake.setResponder(() => {});
		const err = await ping(socketTransport({ socketPath: fake.socketPath, timeoutMs: 60 })).catch((e: unknown) => e);
		expect((err as Error).message).toMatch(/^herdr-tools: herdr ping — timeout tras 60 ms sin respuesta \(/);
	});

	it("garbage line → 'herdr-tools: herdr ping — respuesta no es JSON: <peek>'", async () => {
		fake = await startFakeHerdr();
		fake.setResponder((_req, sock) => sock.end("not json at all\n"));
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect((err as Error).message).toBe("herdr-tools: herdr ping — respuesta no es JSON: not json at all");
	});

	it("pong without a numeric protocol → explicit malformed error", async () => {
		fake = await startFakeHerdr();
		fake.on("ping", () => ({ result: { type: "pong", version: "0.9.5" } }));
		const err = await ping(socketTransport({ socketPath: fake.socketPath })).catch((e: unknown) => e);
		expect((err as Error).message).toMatch(/^herdr-tools: herdr ping — respuesta malformada/);
	});
});

describe("socket resolution from the environment", () => {
	it("HERDR_ENV ausente → static reason, no I/O", () => {
		expect(herdrUnavailableReason({})).toBe("HERDR_ENV ausente");
		expect(herdrUnavailableReason({ HERDR_SOCKET_PATH: "/x/herdr.sock" })).toBe("HERDR_ENV ausente");
	});

	it("HERDR_ENV=1 without HERDR_SOCKET_PATH → reason names the missing variable", () => {
		expect(herdrUnavailableReason({ HERDR_ENV: "1" })).toBe("HERDR_SOCKET_PATH ausente");
	});

	it("inside herdr → no static reason, path resolved from HERDR_SOCKET_PATH", () => {
		expect(herdrUnavailableReason({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/x/herdr.sock" })).toBeUndefined();
		expect(resolveSocketPath({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/x/herdr.sock" })).toBe("/x/herdr.sock");
		expect(resolveSocketPath({})).toBeUndefined();
	});

	it("default timeout is the 15 s control timeout of the protocol", () => {
		expect(CONTROL_TIMEOUT_MS).toBe(15_000);
	});

	it("Transport is satisfied by socketTransport (structural)", () => {
		const t: Transport = socketTransport({ socketPath: "/tmp/never-used.sock" });
		expect(typeof t.request).toBe("function");
	});
});
