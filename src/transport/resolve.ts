/**
 * Where herdr's socket lives, from the environment every herdr pane inherits
 * (`HERDR_ENV=1`, `HERDR_PANE_ID`, `HERDR_WORKSPACE_ID`, `HERDR_SOCKET_PATH`).
 * Pure: no I/O here, so "not inside herdr" is decided without touching the disk.
 */
import { HerdrUnavailableError } from "../errors.ts";

export function resolveSocketPath(env: Record<string, string | undefined>): string | undefined {
	return env.HERDR_SOCKET_PATH;
}

/** Static reason why herdr cannot be used from this session, or undefined if the env looks right. */
export function herdrUnavailableReason(env: Record<string, string | undefined>): string | undefined {
	if (env.HERDR_ENV !== "1") return "HERDR_ENV ausente";
	if (!env.HERDR_SOCKET_PATH) return "HERDR_SOCKET_PATH ausente";
	return undefined;
}

/** Throws `sin herdr (<reason>)` when the environment does not look like a herdr pane. */
export function assertHerdrEnv(env: Record<string, string | undefined>): string {
	const reason = herdrUnavailableReason(env);
	if (reason) throw new HerdrUnavailableError(reason);
	return env.HERDR_SOCKET_PATH as string;
}
