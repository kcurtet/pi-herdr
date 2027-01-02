/**
 * The `model` of a launch (`provider/id`) is resolved through pi's model registry BEFORE anything is
 * created (NUT-48): the extension runs inside the orchestrator's pi, which hands its registry to every
 * tool (`ctx.modelRegistry`), and the child resolves the same `models.json` — nothing shells out to pi.
 *
 * Why: with an unknown provider pi prints a diagnostic and exits at start, and the launch would answer
 * «launched» over an agent already gone — an orphan record until the watcher says `GONE`. The registry is
 * exact (`find` is); pi's command line (`resolveCliModel`) lowercases provider and id before it resolves,
 * so the compare is made here the same way, over `getAll()`. What pi would not start is refused, saying
 * why: a provider pi does not know, or an id that provider does not carry (naming who carries it, when
 * somebody does). A bare id is refused too: it is the form pi finds ambiguous across providers.
 */
import { HerdrToolsError } from "./errors.ts";

/** What the launch reads of pi's `ModelRegistry` (`getAll()`): every model as `provider`/`id`, as the registry holds them — exact in both. */
export interface ModelLookup {
	getAll(): { provider: string; id: string }[];
}

/** pi's command line compares both lowercased (`resolveCliModel`): the registry's `find` is exact, so the compare is made here. */
const lower = (m: { provider: string; id: string }): { provider: string; id: string } => ({ provider: m.provider.toLowerCase(), id: m.id.toLowerCase() });

/** How many known models a refusal names. */
const KNOWN_SHOWN = 5;

const few = (refs: string[]): string => refs.slice(0, KNOWN_SHOWN).join(", ");

/**
 * The model as pi's registry knows it, or the refusal (`<what> — <model> is not known to pi: <why> (known: …) —
 * nothing was launched`). `source` names the role file the model came from, when it is a role's.
 */
export function assertKnownModel(model: string, registry: ModelLookup | undefined, what: string, source?: string): void {
	const label = source === undefined ? what : `${what} — ${source}`;
	const said = (why: string): string => (source === undefined ? why : `model ${why}`);
	const refuse = (why: string): HerdrToolsError => HerdrToolsError.validation(label, why);
	if (registry === undefined) {
		throw refuse(said(`pi's model registry is not reachable from this session: ${model} cannot be checked — nothing was launched`));
	}
	const exact = registry.getAll();
	const all = exact.map(lower);
	const known = few(exact.map((m) => `${m.provider}/${m.id}`).sort());
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) {
		const id = (slash < 0 ? model : "").toLowerCase();
		// The carriers as the registry spells them.
		const carriers = [...new Set(exact.filter((_, i) => all[i].id === id).map((m) => m.provider))];
		const hint = carriers.length > 0 ? ` — the id "${slash < 0 ? model : ""}" is carried by ${carriers.join(", ")}: write provider/id` : "";
		throw refuse(said(`"${model}" is not a \`provider/id\` pair${hint} — nothing was launched`));
	}
	const provider = model.slice(0, slash);
	const wanted = lower({ provider, id: model.slice(slash + 1) });
	if (all.some((m) => m.provider === wanted.provider && m.id === wanted.id)) return;
	if (!all.some((m) => m.provider === wanted.provider)) {
		throw refuse(said(`${model} is not known to pi: unknown provider "${provider}" (known: ${known}) — nothing was launched`));
	}
	const id = model.slice(slash + 1);
	const carriers = exact.filter((_, i) => all[i].id === wanted.id);
	const hint = carriers.length > 0 ? ` — the id "${wanted.id}" is carried by ${carriers[0].provider}: write ${carriers[0].provider}/${carriers[0].id}` : "";
	throw refuse(said(`${model} is not known to pi: unknown id "${id}" for provider "${provider}"${hint} (known: ${known}) — nothing was launched`));
}
