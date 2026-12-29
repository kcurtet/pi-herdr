/**
 * `ping` with protocol check: the gate every session crosses before using herdr
 * (spec §4 "no herdr", §9 "protocol: 22 checked on ping and a clear error if it
 * does not match").
 */
import { HerdrToolsError, HerdrUnavailableError } from "../errors.ts";
import { EXPECTED_PROTOCOL, isRecord, peek, type Pong, type ServerCapabilities } from "../herdr-types.ts";
import type { Transport } from "./socket.ts";

export async function ping(transport: Transport): Promise<Pong> {
	const result: unknown = await transport.request("ping", {});
	const pong = parsePong(result);
	if (pong.protocol !== EXPECTED_PROTOCOL) {
		throw new HerdrUnavailableError(`protocol ${pong.protocol} ≠ ${EXPECTED_PROTOCOL}`);
	}
	return pong;
}

function parsePong(result: unknown): Pong {
	if (!isRecord(result) || result.type !== "pong" || typeof result.version !== "string" || typeof result.protocol !== "number") {
		throw HerdrToolsError.validation(
			"herdr ping",
			`malformed reply (expected pong {version, protocol}): ${peek(result)}`,
		);
	}
	return { type: "pong", version: result.version, protocol: result.protocol, capabilities: parseCapabilities(result.capabilities) };
}

/** Only the boolean flags we may branch on later; anything else stays out of the type. */
function parseCapabilities(value: unknown): ServerCapabilities | null {
	if (!isRecord(value) || typeof value.live_handoff !== "boolean") return null;
	const flags: ServerCapabilities = { live_handoff: value.live_handoff };
	for (const key of ["detached_server_daemon", "health_check", "surface_interest", "ssh_agent_registration"] as const) {
		if (typeof value[key] === "boolean") flags[key] = value[key];
	}
	if (typeof value.endpoint_protocol_generation === "number") flags.endpoint_protocol_generation = value.endpoint_protocol_generation;
	return flags;
}
