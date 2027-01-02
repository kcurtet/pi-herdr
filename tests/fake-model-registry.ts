/**
 * A stand-in for pi's model registry as the launch reads it (`ctx.modelRegistry.getAll()`): a list of
 * `provider/id` the orchestrator's pi is taken to know, exact in both — the way the registry holds them.
 * How a `model` is matched against them (pi lowercases both on its command line) is the launch's own.
 */
import type { ModelLookup } from "../src/models.ts";

/** The models every launch rig knows unless a test says otherwise: the ids the fixtures' role files name, and an ambiguity. */
export const RIG_MODELS = ["p/m", "q/n", "acme/one", "acme/two", "other/two"];

export function fakeRegistry(models: readonly string[] = RIG_MODELS): ModelLookup {
	const known = models.map((ref) => {
		const at = ref.indexOf("/");
		return { provider: ref.slice(0, at), id: ref.slice(at + 1) };
	});
	return { getAll: () => known.map((m) => ({ ...m })) };
}
