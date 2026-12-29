/**
 * Transport over `herdr --machine <id> <args>`: one child process per request, the machine's answer
 * on stdout, herdr's errors on stderr. Two transports, one parser (D13): a JSON envelope on stdout is
 * parsed by `parseReply` like the socket's; the commands that print text (`agent read`, `pane read`) get
 * the envelope the socket would have answered, so the client functions do not change.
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

/** `code` is null when the child died by a `signal` (then the signal is the reason, node's `close` carries both). */
export type RunOutcome = { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } | { kind: "timeout" };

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
			reject(missingBinary(err));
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
			reject(missingBinary(err));
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolve(timedOut ? { kind: "timeout" } : { kind: "exit", code, signal, stdout, stderr });
		});
	});
}

/** spawn's synchronous throw and the child's `error` event: the binary is not on PATH — a node system error carries the `code` (ENOENT, EACCES…), anything else is said by its message. */
function missingBinary(err: unknown): HerdrUnavailableError {
	const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
	const why = code !== undefined ? String(code) : err instanceof Error ? err.message : String(err);
	return new HerdrUnavailableError(`herdr not available on PATH (${why})`);
}

/** The group leader is the child (`detached`): the negative pid reaches ssh too. */
function killGroup(child: ChildProcess): void {
	try {
		process.kill(-child.pid!, "SIGKILL");
	} catch {
		// Already gone.
	}
}

/** Socket method → `herdr --machine` command: the three the read tools request (#58); #66's mutations land here as kind "mutation" and never retry (D13). */
interface Command {
	args: string[];
	kind: "read" | "mutation";
	/** `envelope`: a JSON reply on stdout; `text`: the read commands' plain output. */
	output: "envelope" | "text";
}

function commandFor(method: string, params: Record<string, unknown>): Command | undefined {
	switch (method) {
		case "session.snapshot":
			return { args: ["api", "snapshot"], kind: "read", output: "envelope" };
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
	return ["--source", source, "--lines", String(params.lines), "--format", "text"];
}

export function machineTransport(opts: MachineTransportOptions): Transport {
	const timeoutMs = opts.timeoutMs ?? CONTROL_TIMEOUT_MS;
	const env = opts.env ?? process.env;
	const what = `herdr --machine ${opts.machine.label}`;

	const unreachable = (reason: string): MachineUnreachableError => new MachineUnreachableError(opts.machine.label, opts.machine.target, reason);

	/** herdr's stderr: a JSON `{id, error}` (a method error), a usage error, or the wire failing (then it is the machine that is unreachable). */
	function stderrError(method: string, command: Command, stderr: string): HerdrToolsError {
		const line = stderr.trim();
		if (line.startsWith("{")) {
			try {
				parseReply(line, { method, source: what });
			} catch (err) {
				if (err instanceof HerdrToolsError) return err;
			}
		}
		if (line.startsWith("error: ")) return HerdrToolsError.validation(`${what} ${command.args.join(" ")}`, line);
		return unreachable(wireReason(stderr));
	}

	async function runOnce(method: string, command: Command, params: Record<string, unknown>): Promise<unknown> {
		const run = await runHerdr(["--machine", opts.machine.id, ...command.args], { env, timeoutMs, binary: opts.binary });
		if (run.kind === "timeout") throw unreachable(`timeout after ${timeoutMs} ms without a reply`);
		const cmd = `${what} ${command.args.join(" ")}`;
		// Exit 0 is the answer whatever stderr says: a text read is its stdout, empty included (a pane with nothing on screen).
		if (run.code === 0 && command.output === "text") return readEnvelope(method, params, stripFinalNewline(run.stdout));
		if (run.code === 0) {
			// A reply-less exit 0 (a warning on stderr, nothing else) is said, not retried: the machine answered.
			if (run.stdout) return parseReply(run.stdout.trim(), { method, source: what });
			throw HerdrToolsError.validation(cmd, run.stderr ? `no reply (exit 0; stderr: ${run.stderr.trim()})` : "no reply (exit 0; stdout and stderr empty)");
		}
		// Any other exit is a failure even with a reply on stdout (the code decides, not the stdout): stderr says why.
		if (run.stderr) throw stderrError(method, command, run.stderr);
		const stdio = run.stdout ? "stdout not empty" : "stdout and stderr empty";
		throw HerdrToolsError.validation(cmd, run.signal ? `killed by ${run.signal} without stderr (${stdio})` : `exit ${run.code} without stderr (${stdio})`);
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
			if (!command) return Promise.reject(HerdrToolsError.validation(`${what} ${method}`, `no \`herdr --machine\` command for ${method}`));
			return command.kind === "read" ? retriedOnce(method, command, params) : runOnce(method, command, params);
		},
	};
}

/** The envelope the socket answers for a read, built from the CLI's `--format text` output: the client's parsers stay the same (`format` is their default). */
function readEnvelope(method: string, params: Record<string, unknown>, text: string): unknown {
	return {
		type: "pane_read",
		read: {
			pane_id: method === "pane.read" ? String(params.pane_id) : "",
			source: params.source ?? "recent_unwrapped",
			text,
		},
	};
}

/** Rust's `Error: Custom { kind: …, error: "…" }`: the quoted text is the reason worth reading, anchored after `error: ` so a banner's quotes do not win; `"` inside it is escaped, so the reason runs to the real closing quote. */
function wireReason(stderr: string): string {
	return /error: "((?:[^"\\]|\\.)*)"/.exec(stderr)?.[1] ?? stderr.trim().split("\n")[0];
}

function stripFinalNewline(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}
