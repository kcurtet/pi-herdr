import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension from "../index.ts";
import { machineReadClient } from "../src/client/machine.ts";
import { type HerdrReadClient } from "../src/client/herdr.ts";
import { readPane } from "../src/client/pane.ts";
import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError, MachineUnreachableError } from "../src/errors.ts";
import { describeMachines, listSavedMachines, resolveMachine, type SavedMachine } from "../src/machine.ts";
import { machineTransport } from "../src/transport/cli.ts";
import { startFakeHerdrCli, type FakeCliRule, type FakeHerdrCli } from "./fake-herdr-cli.ts";
import { fakePi, type Registered } from "./fake-pi.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

// A pass-through: `spawn` keeps working for every test, but the missing-binary one counts how many times the transport tried.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** What `herdr machine list --json` prints on this machine (Phase 0, #58). */
const PANTHER: SavedMachine = { id: "365c2de6263945f1da0f8f365c630f3e", label: "panther", target: "panther-wifi", session: "default", enabled: true };
const MACHINE_LIST = JSON.stringify([PANTHER]) + "\n";
const REMOTE = ["--machine", PANTHER.id];
const SNAPSHOT = JSON.stringify({ id: "cli:api:snapshot", result: { type: "session_snapshot", snapshot: sampleSnapshot() } }) + "\n";
/** The unreachable path as herdr prints it (ssh exit 255 → exit 1, stdout empty). */
const UNREACHABLE = {
	args: [...REMOTE, "api", "snapshot"],
	exitCode: 1,
	stderr: 'Error: Custom { kind: ConnectionAborted, error: "machine \'panther\' (session default): remote SSH connection failed: ssh: connect to host 192.168.1.100 port 22: No route to host" }\n',
};
const baseRules: FakeCliRule[] = [
	{ args: ["machine", "list", "--json"], stdout: MACHINE_LIST },
	{ args: [...REMOTE, "api", "snapshot"], stdout: SNAPSHOT },
	{ args: [...REMOTE, "agent", "read"], stdout: " history line\n❯ " },
	{ args: [...REMOTE, "pane", "read"], stdout: " pane line 1\n pane line 2\n❯ " },
];

let cli: FakeHerdrCli | undefined;
let fake: FakeHerdr | undefined;
afterEach(async () => {
	cli?.close();
	cli = undefined;
	await fake?.close();
	fake = undefined;
});

/** A fake `herdr` first on PATH, and the transport over it. */
const fakeCli = (rules: FakeCliRule[] = baseRules): FakeHerdrCli => (cli = startFakeHerdrCli(rules));
const transport = (timeoutMs?: number) => machineTransport({ machine: PANTHER, env: cli!.env, timeoutMs });
const message = (err: unknown) => (err instanceof HerdrToolsError ? err.message : String(err));

/** A child that dies by a signal — node reports it as `close(null, signal)` — after printing `stdout`. */
function signalledChild(signal: NodeJS.Signals, stdout = ""): ChildProcess {
	const pipe = () => {
		const stream = new EventEmitter();
		return Object.assign(stream, { setEncoding: () => stream });
	};
	const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: pipe(), stderr: pipe() });
	process.nextTick(() => {
		if (stdout) child.stdout.emit("data", stdout);
		child.emit("close", null, signal);
	});
	return child as unknown as ChildProcess;
}

describe("saved machines", () => {
	it("listSavedMachines parses `herdr machine list --json` and runs nothing else", async () => {
		cli = startFakeHerdrCli(baseRules);
		const machines = await listSavedMachines(cli.env);
		expect(machines).toEqual([PANTHER]);
		expect(cli.invocations()).toEqual([["machine", "list", "--json"]]);
	});

	it("listSavedMachines fails as unavailable when herdr is not there", async () => {
		cli = startFakeHerdrCli([], { PATH: "/nonexistent" });
		await expect(listSavedMachines(cli.env)).rejects.toBeInstanceOf(HerdrUnavailableError);
	});

	it("listSavedMachines names the signal when herdr died by one, not «exit null»", async () => {
		cli = startFakeHerdrCli([]);
		vi.mocked(spawn).mockReturnValueOnce(signalledChild("SIGTERM"));
		await expect(listSavedMachines(cli.env)).rejects.toThrow("herdr-tools: no herdr (herdr machine list --json — killed by SIGTERM without stderr)");
	});

	it("resolveMachine takes the label or the id", () => {
		expect(resolveMachine([PANTHER], "panther")).toBe(PANTHER);
		expect(resolveMachine([PANTHER], PANTHER.id)).toBe(PANTHER);
	});

	it("resolveMachine: an unknown machine lists the saved ones", () => {
		const err = (() => { try { resolveMachine([PANTHER], "nosuch"); return undefined; } catch (err) { return err; } })();
		expect(message(err)).toBe("herdr-tools: herdr --machine nosuch — unknown machine: saved panther (panther-wifi, enabled)");
	});

	it("resolveMachine: a disabled machine says so and lists the saved ones with their state", () => {
		const disabled: SavedMachine = { ...PANTHER, enabled: false };
		const err = (() => { try { resolveMachine([disabled], "panther"); return undefined; } catch (err) { return err; } })();
		expect(message(err)).toBe("herdr-tools: herdr --machine panther — machine disabled: saved panther (panther-wifi, disabled)");
	});

	it("resolveMachine: with nothing saved, an unknown machine says how to add one", () => {
		const err = (() => { try { resolveMachine([], "panther"); return undefined; } catch (err) { return err; } })();
		expect(message(err)).toBe("herdr-tools: herdr --machine panther — unknown machine: no machine is saved (herdr machine add <ssh-target>)");
	});

	it("resolveMachine: with nothing saved, an empty machine says how to add one", () => {
		const err = (() => { try { resolveMachine([], "  "); return undefined; } catch (err) { return err; } })();
		expect(message(err)).toBe("herdr-tools: machine parameter — empty; no machine is saved (herdr machine add <ssh-target>); omit it for the local machine");
	});

	it("resolveMachine: a label shared by two machines is an error listing both with their ids — the id disambiguates", () => {
		const wifi: SavedMachine = { ...PANTHER, id: "aaa1", target: "panther-wifi" };
		const lan: SavedMachine = { ...PANTHER, id: "bbb2", target: "panther-lan" };
		expect(resolveMachine([wifi, lan], "bbb2")).toBe(lan);
		const err = (() => { try { resolveMachine([wifi, lan], "panther"); return undefined; } catch (e) { return e; } })();
		expect(message(err)).toBe("herdr-tools: herdr --machine panther — ambiguous label: panther (panther-wifi, enabled) id aaa1, panther (panther-lan, enabled) id bbb2; the id disambiguates");
	});

	it("describeMachines renders `label (target, enabled|disabled)`", () => {
		expect(describeMachines([PANTHER, { ...PANTHER, id: "x", label: "other", target: "h", enabled: false }])).toBe("panther (panther-wifi, enabled), other (h, disabled)");
	});
});

describe("machine transport", () => {
	it("runs `herdr --machine <id> <command>` with the machine first and resolves with the envelope's result", async () => {
		fakeCli();
		const t = transport();
		const result = (await t.request("session.snapshot", {})) as { type: string; snapshot: { version: string } };
		expect(result.type).toBe("session_snapshot");
		expect(result.snapshot.version).toBe("0.9.5");
		expect(cli!.invocations()).toEqual([[...REMOTE, "api", "snapshot"]]);
	});

	it("a method error on stderr (exit 1) is a HerdrMethodError and is not retried", async () => {
		fakeCli([{ args: [...REMOTE, "pane", "read"], exitCode: 1, stderr: '{"error":{"code":"pane_not_found","message":"pane w4T:p9 not found"},"id":"cli:pane:read"}\n' }]);
		const t = transport();
		const err = await t.request("pane.read", { pane_id: "w4T:p9", lines: 7 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect(message(err)).toBe("herdr-tools: herdr pane.read: pane_not_found — pane w4T:p9 not found");
		expect(cli!.invocations()).toEqual([[...REMOTE, "pane", "read", "w4T:p9", "--source", "recent-unwrapped", "--lines", "7", "--format", "text"]]);
	});

	it("a wire reason with an escaped quote inside is read to its real closing quote", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], exitCode: 1, stderr: 'Error: Custom { kind: Other, error: "ssh: \\"connect to host\\" failed: No route to host" }\n' }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(MachineUnreachableError);
		expect(message(err)).toBe('herdr-tools: machine panther (panther-wifi) unreachable — ssh: \\"connect to host\\" failed: No route to host');
	});

	it("a remote banner with a quoted word before the wire error does not become the reason", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], exitCode: 1, stderr: 'Welcome to "panther", have a nice day\nError: Custom { kind: ConnectionAborted, error: "ssh: connect to host 192.168.1.100 port 22: No route to host" }\n' }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(MachineUnreachableError);
		expect(message(err)).toBe("herdr-tools: machine panther (panther-wifi) unreachable — ssh: connect to host 192.168.1.100 port 22: No route to host");
	});

	it("herdr's own unknown-machine error (exit 2) is a validation error", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], exitCode: 2, stderr: "error: unknown machine 'panther'; use `herdr machine list`\n" }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect(err).not.toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther api snapshot — error: unknown machine 'panther'; use `herdr machine list`");
		expect(cli!.invocations()).toHaveLength(1);
	});

	it("an unreachable machine rejects naming it and herdr's reason, after one retry", async () => {
		fakeCli([UNREACHABLE, ...baseRules]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(MachineUnreachableError);
		expect(message(err)).toBe(
			"herdr-tools: machine panther (panther-wifi) unreachable — machine 'panther' (session default): remote SSH connection failed: ssh: connect to host 192.168.1.100 port 22: No route to host",
		);
		expect(cli!.invocations()).toEqual([[...REMOTE, "api", "snapshot"], [...REMOTE, "api", "snapshot"]]);
	});

	it("a command still running at the deadline is killed and reported as unreachable", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], stdout: SNAPSHOT, delayMs: 2_000 }]);
		const t = transport(50);
		const spawns = vi.mocked(spawn).mock.calls.length;
		const started = Date.now();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: machine panther (panther-wifi) unreachable — timeout after 50 ms without a reply");
		// Contract: «at least one invocation, every invocation cut before its 2 s, the message names the deadline». The count is not exactly
		// two: the retry starts only when the first invocation's 50 ms cut is over, and under load that can already be past the deadline.
		// Counted at `spawn` (the transport's own act), not on the shim's log: under load the shim's node can boot slower than the deadline.
		// Every invocation was cut: one that ran its 2 s would hold the request for at least that long.
		expect(vi.mocked(spawn).mock.calls.length - spawns).toBeGreaterThanOrEqual(1);
		expect(Date.now() - started).toBeLessThan(1_500);
	});

	it("a read that fails once on the transport is retried once and then answers", async () => {
		fakeCli([{ args: [...REMOTE, "pane", "read"], exitCode: 1, stderr: "Error: Custom { kind: TimedOut, error: \"machine 'panther' (session default): server status probe timed out\" }\n", times: 1 }, ...baseRules]);
		const t = transport();
		const read = await readPane(t, "w4T:p1", { rawLines: 7 });
		expect(read.text).toBe(" pane line 1\n pane line 2\n❯ ");
		const calls = cli!.invocations();
		expect(calls).toHaveLength(2);
		expect(calls[0]).toEqual([...REMOTE, "pane", "read", "w4T:p1", "--source", "recent-unwrapped", "--lines", "7", "--format", "text"]);
	});

	it("a missing herdr binary is not retried — D13 retries the wire, not this session's own PATH", async () => {
		const spawnCalls = vi.mocked(spawn);
		spawnCalls.mockClear();
		const t = machineTransport({ machine: PANTHER, env: fakeCli().env, binary: "/nonexistent/bin/herdr" });
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: no herdr (herdr not available on PATH (ENOENT))");
		expect(spawnCalls).toHaveBeenCalledTimes(1);
	});

	it("a method without a CLI command fails before anything runs", async () => {
		fakeCli();
		const t = transport();
		const err = await t.request("agent.start", {}).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther agent.start — no `herdr --machine` command for agent.start");
		expect(cli!.invocations()).toEqual([]);
	});

	it("exit 0 with nothing on stdout or stderr is «no reply»", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], stdout: "" }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther api snapshot — no reply (exit 0; stdout and stderr empty)");
	});

	it("exit 0 with an empty stdout and a warning on stderr is «no reply» naming the warning, not retried", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], stdout: "", stderr: "warning: ignoring an unreadable config file\n" }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect(err).not.toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther api snapshot — no reply (exit 0; stderr: warning: ignoring an unreadable config file)");
		expect(cli!.invocations()).toHaveLength(1);
	});

	it("a non-zero exit is a failure even with a reply on stdout: the code decides, not the stdout", async () => {
		fakeCli([{ ...UNREACHABLE, stdout: SNAPSHOT }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toMatch(/unreachable — machine 'panther' \(session default\): remote SSH connection failed/);
		expect(cli!.invocations()).toHaveLength(2);
	});

	it("a non-zero exit without stderr is reported, not retried", async () => {
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], exitCode: 7, stdout: SNAPSHOT }]);
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect(err).not.toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther api snapshot — exit 7 without stderr (stdout not empty)");
		expect(cli!.invocations()).toHaveLength(1);
	});

	it("a child killed by a signal is reported naming the signal — never «exit null» — and not retried", async () => {
		fakeCli();
		const spawnCalls = vi.mocked(spawn);
		spawnCalls.mockClear();
		spawnCalls.mockReturnValueOnce(signalledChild("SIGKILL", SNAPSHOT));
		const t = transport();
		const err = await t.request("session.snapshot", {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect(err).not.toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toBe("herdr-tools: herdr --machine panther api snapshot — killed by SIGKILL without stderr (stdout not empty)");
		expect(spawnCalls.mock.calls).toHaveLength(1);
	});

	it("a text read with exit 0 and an empty stdout is an empty read (a pane with nothing on screen)", async () => {
		fakeCli([{ args: [...REMOTE, "pane", "read"], stdout: "" }]);
		const t = transport();
		const read = await readPane(t, "w4T:p1", { rawLines: 7 });
		expect(read.text).toBe("");
		expect(read.source).toBe("recent_unwrapped");
	});
});

describe("machine read client", () => {
	it("snapshot goes through `api snapshot` and the reads through their CLI commands", async () => {
		fakeCli();
		const t = transport();
		const client: HerdrReadClient = machineReadClient(t, PANTHER);
		const snapshot = await client.snapshot();
		expect(snapshot.workspaces.map((w) => w.workspace_id)).toEqual(["w1", "w2"]);
		const read = await client.readPane("w4T:p1", { rawLines: 3 });
		expect(read.text).toBe(" pane line 1\n pane line 2\n❯ ");
		expect(read.pane_id).toBe("w4T:p1");
		expect(read.source).toBe("recent_unwrapped");
	});

	it("a snapshot of another protocol is unavailable, naming the machine", async () => {
		const other = JSON.stringify({ id: "cli:api:snapshot", result: { type: "session_snapshot", snapshot: { ...sampleSnapshot(), protocol: 21 } } }) + "\n";
		fakeCli([{ args: [...REMOTE, "api", "snapshot"], stdout: other }]);
		const t = transport();
		const err = await machineReadClient(t, PANTHER).snapshot().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrUnavailableError);
		expect(message(err)).toBe("herdr-tools: no herdr (machine panther (panther-wifi): protocol 21 ≠ 22)");
	});
});

/** The pi surface the extension needs to register its tools; nothing of the feed runs. NUT-169: a cache root under no real `~` — nothing is launched here, so nothing is written. */
function registerTools(env: Record<string, string | undefined>): Map<string, Registered> {
	const fake = fakePi();
	extension(fake.pi, { env, cwd: "/tmp", agentDir: "/nonexistent", selfExtension: "/nonexistent/index.ts", cacheRoot: "/nonexistent" });
	return fake.tools;
}
const run = (tool: Registered | undefined, params: Record<string, unknown>) => tool!.execute("call", params);

describe("herdr_status and herdr_read with a machine", () => {
	it("with a machine prints that machine's tree with the local renderer, and no machines line", async () => {
		const tools = registerTools({ ...fakeCli().env, HOME: "/home/kx" });
		const { content } = await run(tools.get("herdr_status"), { machine: "panther", lines: 3 });
		const text = content[0].text;
		expect(text.split("\n")[0]).toBe("herdr 0.9.5 · 2 workspaces · 4 panes · 3 agents · focus w1:p1");
		expect(text).toContain('workspace w1 "pi-herdr"');
		expect(text).toContain('workspace w2 "nyx"');
		expect(text).toContain(" history line");
		expect(text).not.toContain("saved machines");
		expect(cli!.invocations()[0]).toEqual(["machine", "list", "--json"]);
		expect(cli!.invocations()[1]).toEqual([...REMOTE, "api", "snapshot"]);
		expect(cli!.invocations().every((args) => args[0] === "machine" || args[0] === "--machine")).toBe(true);
	});

	it("a remote tree renders absolute paths: the local $HOME abbreviates nothing of another machine (D15)", async () => {
		const tools = registerTools({ ...fakeCli().env, HOME: "/home/kx" });
		const { content } = await run(tools.get("herdr_status"), { machine: "panther", lines: 0 });
		const text = content[0].text;
		expect(text).toContain("● alpha pi w1:p1 working /home/kx/dev/pi-herdr \"ticket #33\"");
		expect(text).toContain("○ w1:p2 (no agent) /home/kx/dev/pi-herdr");
		expect(text).not.toContain("~/");
	});

	it("without a machine the local tree ends with the machines line, read without probing them", async () => {
		fake = await startFakeHerdr();
		cli = startFakeHerdrCli(baseRules);
		const tools = registerTools({ ...cli.env, HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" });
		const { content } = await run(tools.get("herdr_status"), { lines: 0 });
		const lines = content[0].text.split("\n");
		expect(lines.at(-1)).toBe("saved machines: panther (panther-wifi, enabled)");
		expect(lines.at(-2)).toMatch(/^\s+[●○]/); // the line above is still the tree
		expect(cli.invocations()).toEqual([["machine", "list", "--json"]]);
		expect(fake.requests.every((r) => r.method !== "machine.status")).toBe(true);
	});

	it("when the machines cannot be listed the tree stays and the line says so", async () => {
		fake = await startFakeHerdr();
		cli = startFakeHerdrCli([{ args: ["machine", "list", "--json"], exitCode: 1, stderr: "error: boom\n" }]);
		const tools = registerTools({ ...cli.env, HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" });
		const { content } = await run(tools.get("herdr_status"), { lines: 0 });
		expect(content[0].text.split("\n").at(-1)).toBe("saved machines: unavailable (herdr machine list --json — exit 1: error: boom)");
	});

	it("an unknown machine fails listing the saved ones, before anything runs", async () => {
		const tools = registerTools(fakeCli().env);
		const err = await run(tools.get("herdr_status"), { machine: "nosuch" }).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: herdr --machine nosuch — unknown machine: saved panther (panther-wifi, enabled)");
		expect(cli!.invocations()).toEqual([["machine", "list", "--json"]]);
	});

	it("an empty machine is an error naming the saved ones, never the local tree", async () => {
		const tools = registerTools(fakeCli().env);
		const status = await run(tools.get("herdr_status"), { machine: "" }).catch((e: unknown) => e);
		expect(message(status)).toBe("herdr-tools: machine parameter — empty; pass the label or the id of a saved one (panther (panther-wifi, enabled)) or omit it for the local machine");
		const read = await run(tools.get("herdr_read"), { machine: "", target: "w4T:p1" }).catch((e: unknown) => e);
		expect(message(read)).toBe(message(status));
		expect(cli!.invocations()).toEqual([["machine", "list", "--json"], ["machine", "list", "--json"]]);
	});

	it("an empty machine with nothing saved says how to add one, never the local tree", async () => {
		const tools = registerTools(fakeCli([{ args: ["machine", "list", "--json"], stdout: "[]\n" }]).env);
		const err = await run(tools.get("herdr_status"), { machine: "" }).catch((e: unknown) => e);
		expect(message(err)).toBe("herdr-tools: machine parameter — empty; no machine is saved (herdr machine add <ssh-target>); omit it for the local machine");
		expect(cli!.invocations()).toEqual([["machine", "list", "--json"]]);
	});

	it("an unreachable machine fails naming it — never the local tree", async () => {
		const tools = registerTools(fakeCli([UNREACHABLE, ...baseRules]).env);
		const err = await run(tools.get("herdr_status"), { machine: "panther" }).catch((e: unknown) => e);
		expect(message(err)).toMatch(/^herdr-tools: machine panther \(panther-wifi\) unreachable — machine 'panther' \(session default\): remote SSH connection failed/);
		expect(cli!.invocations()).toHaveLength(3);
	});

	it("herdr_read reads that machine's pane", async () => {
		const tools = registerTools(fakeCli().env);
		const { content, details } = await run(tools.get("herdr_read"), { machine: "panther", target: "w4T:p1", lines: 5 });
		expect(content[0].text).toBe(" pane line 1\n pane line 2\n❯");
		expect(details).toEqual({ target: "w4T:p1", lines: 5, machine: "panther" });
		// `--lines` carries the raw window of the 5 clean lines asked (rawWindowFor), like the socket's `lines`.
		expect(cli!.invocations()).toEqual([["machine", "list", "--json"], [...REMOTE, "pane", "read", "w4T:p1", "--source", "recent-unwrapped", "--lines", "35", "--format", "text"]]);
	});

	it("herdr_read of a working agent: `agent read` refused with agent_not_idle → its visible screen, behind the marker", async () => {
		const notIdle = { args: [...REMOTE, "agent", "read"], exitCode: 1, stderr: '{"error":{"code":"agent_not_idle","message":"agent alpha is working; read its visible screen"},"id":"cli:agent:read"}\n' };
		const tools = registerTools(fakeCli([notIdle, ...baseRules]).env);
		const { content, details } = await run(tools.get("herdr_read"), { machine: "panther", target: "alpha", lines: 5 });
		expect(content[0].text.split("\n")[0]).toBe("(agent working — visible screen)");
		expect(content[0].text).toContain(" pane line 1");
		expect(details).toEqual({ target: "alpha", lines: 5, machine: "panther" });
		// The refusal is not retried: a snapshot locates alpha's pane and the visible read follows at once (an idle agent costs no snapshot).
		expect(cli!.invocations()).toEqual([
			["machine", "list", "--json"],
			[...REMOTE, "agent", "read", "alpha", "--source", "recent-unwrapped", "--lines", "35", "--format", "text"],
			[...REMOTE, "api", "snapshot"],
			[...REMOTE, "pane", "read", "w1:p1", "--source", "visible", "--lines", "35", "--format", "text"],
		]);
	});
});
