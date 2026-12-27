/**
 * Transport over `herdr --machine <id> <args>` (D12): one child process per request, the
 * machine's answer on stdout, herdr's errors on stderr. A JSON envelope on stdout is parsed
 * by `parseReply` like the socket's; the commands that print text (`agent read`, `pane read`)
 * get the envelope the socket would have answered, so the client functions do not change.
 *
 * The child runs in its own process group: at the deadline the whole group dies, ssh included.
 */
import { spawn, type ChildProcess } from "node:child_process";

import { HerdrToolsError, HerdrUnavailableError, MachineUnreachableError } from "../errors.ts";
import { parseReply } from "./envelope.ts";
import { CONTROL_TIMEOUT_MS, type Transport } from "./socket.ts";

/** What the messages and the command line need from a saved machine. */
export interface MachineIdentity {
	id: string;
	label: string;
	target: string;
}

export interface MachineTransportOptions {
	machine: MachineIdentity;
	/** Deadline per command (v1's control timeout): a hung ssh is killed at it. */
	timeoutMs?: number;
	/** Defaults to this process's environment: the herdr binary comes from its PATH. */
	env?: Record<string, string | undefined>;
	binary?: string;
}

export type RunOutcome = { kind: "exit"; code: number | null; stdout: string; stderr: string } | { kind: "timeout" };

interface RunOptions {
	env: Record<string, string | undefined>;
	timeoutMs: number;
	binary?: string;
}

/** Runs `herdr <args>` with stdin closed and a deadline; resolves when the process (and its children) is gone. */
export function runHerdr(args: readonly string[], opts: RunOptions): Promise<RunOutcome> {
	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = spawn(opts.binary ?? "herdr", [...args], { env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
		} catch (err) {
			reject(new HerdrUnavailableError(`herdr no disponible en PATH (${(err as NodeJS.ErrnoException).code ?? String(err)})`));
			return;
		}
		let stdout = "";
		let stderr = "";
		// `stdio: ["ignore", "pipe", "pipe"]` above: the pipes exist.
		child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child);
		}, opts.timeoutMs);
		child.once("error", (err) => {
			clearTimeout(timer);
			reject(new HerdrUnavailableError(`herdr no disponible en PATH (${(err as NodeJS.ErrnoException).code ?? err.message})`));
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve(timedOut ? { kind: "timeout" } : { kind: "exit", code, stdout, stderr });
		});
	});
}

/** The group leader is the child (`detached`): the negative pid reaches ssh too. */
function killGroup(child: ChildProcess): void {
	try {
		process.kill(-child.pid!, "SIGKILL");
	} catch {
		// Already gone.
	}
}

/** Socket method → `herdr --machine` command. Reads only in #58; the mutations of later tickets land here as kind "mutation" (never retried, D13). */
interface Command {
	args: string[];
	kind: "read" | "mutation";
	/** `envelope`: a JSON reply on stdout; `text`: the read commands' plain output. */
	output: "envelope" | "text";
}

export function commandFor(method: string, params: Record<string, unknown>): Command | undefined {
	const envelope = (args: string[]): Command => ({ args, kind: "read", output: "envelope" });
	switch (method) {
		case "session.snapshot":
			return envelope(["api", "snapshot"]);
		case "workspace.list":
			return envelope(["workspace", "list"]);
		case "tab.list":
			return envelope(["tab", "list"]);
		case "pane.list":
			return envelope(["pane", "list"]);
		case "agent.list":
			return envelope(["agent", "list"]);
		case "agent.get":
			return envelope(["agent", "get", String(params.target)]);
		case "agent.read":
			return { args: ["agent", "read", String(params.target), ...readFlags(params)], kind: "read", output: "text" };
		case "pane.read":
			return { args: ["pane", "read", String(params.pane_id), ...readFlags(params)], kind: "read", output: "text" };
		default:
			return undefined;
	}
}

/** The CLI spells the sources with hyphens and strips ANSI through `--format text` (the socket: `strip_ansi`). */
function readFlags(params: Record<string, unknown>): string[] {
	const source = String(params.source ?? "recent_unwrapped").replaceAll("_", "-");
	const format = params.format === "ansi" ? "ansi" : "text";
	return ["--source", source, "--lines", String(params.lines), "--format", format];
}

export function machineTransport(opts: MachineTransportOptions): Transport {
	const timeoutMs = opts.timeoutMs ?? CONTROL_TIMEOUT_MS;
	const env = opts.env ?? process.env;
	const what = `herdr --machine ${opts.machine.label}`;

	const unreachable = (reason: string): MachineUnreachableError => new MachineUnreachableError(opts.machine.label, opts.machine.target, reason);

	async function runOnce(method: string, command: Command, params: Record<string, unknown>): Promise<unknown> {
		const run = await runHerdr(["--machine", opts.machine.id, ...command.args], { env, timeoutMs, binary: opts.binary });
		if (run.kind === "timeout") throw unreachable(`timeout tras ${timeoutMs} ms sin respuesta`);
		const cmd = `${what} ${command.args.join(" ")}`;
		// Exit 0 is the answer whatever stderr says: a text read is its stdout, `"` included (a pane with nothing on screen).
		if (run.code === 0 && command.output === "text") return readEnvelope(method, params, stripFinalNewline(run.stdout));
		// Any other exit is a failure even with a reply on stdout (the code decides, not the stdout): stderr says why.
		if (run.code === 0 && run.stdout) return parseReply(run.stdout.trim(), { method, source: what });
		if (run.stderr) throw stderrError(what, method, command.args, run.stderr, unreachable);
		throw HerdrToolsError.validation(
			cmd,
			run.code === 0 ? "sin respuesta (exit 0; stdout y stderr vacíos)" : `exit ${run.code} sin stderr (${run.stdout ? "stdout no vacío" : "stdout y stderr vacíos"})`,
		);
	}

	/** Reads (and only reads, D13) get one more chance when the wire failed — a machine that did not answer. A missing herdr binary is this session's own problem: once is enough. */
	async function retriedOnce(method: string, command: Command, params: Record<string, unknown>): Promise<unknown> {
		try {
			return await runOnce(method, command, params);
		} catch (err) {
			if (!(err instanceof MachineUnreachableError)) throw err;
			return runOnce(method, command, params);
		}
	}

	return {
		request(method, params) {
			const command = commandFor(method, params);
			if (!command) return Promise.reject(HerdrToolsError.validation(`${what} ${method}`, `sin comando \`herdr --machine\` para ${method}`));
			return command.kind === "read" ? retriedOnce(method, command, params) : runOnce(method, command, params);
		},
	};
}

/** The envelope the socket answers for a read, built from the CLI's text: the client's parsers stay the same. */
function readEnvelope(method: string, params: Record<string, unknown>, text: string): unknown {
	return {
		type: "pane_read",
		read: {
			pane_id: method === "pane.read" ? String(params.pane_id) : "",
			source: params.source ?? "recent_unwrapped",
			format: "text",
			text,
		},
	};
}

/** herdr's stderr: a JSON `{id, error}` (a method error), a usage error, or the wire failing. */
function stderrError(what: string, method: string, args: readonly string[], stderr: string, unreachable: (reason: string) => MachineUnreachableError): HerdrToolsError {
	const line = stderr.trim();
	if (line.startsWith("{")) {
		try {
			parseReply(line, { method, source: what });
		} catch (err) {
			if (err instanceof HerdrToolsError) return err;
		}
	}
	if (line.startsWith("error: ")) return HerdrToolsError.validation(`${what} ${args.join(" ")}`, line);
	return unreachable(wireReason(stderr));
}

/** Rust's `Error: Custom { kind: …, error: "…" }`: the quoted text is the reason worth reading. */
function wireReason(stderr: string): string {
	return /error: "([^"]*)"/.exec(stderr)?.[1] ?? stderr.trim().split("\n")[0];
}

function stripFinalNewline(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}
