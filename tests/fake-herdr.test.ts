import { expect, it } from "vitest";
import { tick } from "./wait.ts";
import { connect } from "node:net";
import { startFakeHerdr } from "./fake-herdr.ts";

it("close() resolves even with an accepted socket that never sent its line (a subscription whose handshake is in flight)", async () => {
	const fake = await startFakeHerdr();
	const late = connect(fake.socketPath); // accepted by the server, nothing written: not a subscriber yet
	late.on("error", () => {});
	await new Promise<void>((r) => late.once("connect", () => r())); // the condition: the kernel accepted the socket
	await tick(); // unconditional: one event-loop turn for the server's own `connection` callback to run; nothing observable says «accepted, handshake in flight»
	// Before 2a71e8d only known subscribers were destroyed: this one kept `server.close` waiting forever
	// (a test that ends while the extension resubscribes hit vitest's 10 s hook timeout, 1 run in ~6).
	// Unconditional: the 2 s is the bound that turns a hanging close() into a failure, not a wait for something.
	const hung = new Promise((r) => setTimeout(() => r("HUNG"), 2000)); // unconditional: the bound on a hang
	const outcome = await Promise.race([fake.close().then(() => "closed"), hung]);
	late.destroy();
	expect(outcome).toBe("closed");
});
