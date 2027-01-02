/**
 * A stand-in for pi's model registry as the launch reads it (`ctx.modelRegistry`: `find(provider, id)`, `getAll()`):
 * a list of `provider/id` the orchestrator's pi is taken to know. The provider is matched the way pi matches it
 * on its command line (case-insensitively), the id exactly.
 */
import type { ModelLookup } from "../src/models.ts";

/** The models every launch rig knows unless a test says otherwise: the ids the fixtures' role files name, and an ambiguity. */
export const RIG_MODELS = ["p/m", "q/n", "acme/one", "acme/two", "other/two"];

export function fakeRegistry(models: readonly string[] = RIG_MODELS): ModelLookup & { findCalls: [string, string][] } {
	const known = models.map((ref) => {
		const at = ref.indexOf("/");
		return { provider: ref.slice(0, at), id: ref.slice(at + 1) };
	});
	const findCalls: [string, string][] = [];
	return {
		findCalls,
		find: (provider, id) => {
			findCalls.push([provider, id]);
			return known.find((m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id === id);
		},
		getAll: () => known.map((m) => ({ ...m })),
	};
}
