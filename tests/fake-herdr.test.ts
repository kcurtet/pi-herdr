import { expect, it } from "vitest";
import { connect } from "node:net";
import { startFakeHerdr } from "./fake-herdr.ts";

it("close() resolves even with an accepted socket that never sent its line (a subscription whose handshake is in flight)", async () => {
	const fake = await startFakeHerdr();
	const late = connect(fake.socketPath); // accepted by the server, nothing written: not a subscriber yet
	late.on("error", () => {});
	await new Promise((r) => setTimeout(r, 50));
	// Before 2a71e8d only known subscribers were destroyed: this one kept `server.close` waiting forever
	// (a test that ends while the extension resubscribes hit vitest's 10 s hook timeout, 1 run in ~6).
	const outcome = await Promise.race([fake.close().then(() => "closed"), new Promise((r) => setTimeout(() => r("HUNG"), 2000))]);
	late.destroy();
	expect(outcome).toBe("closed");
});
