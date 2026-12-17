/**
 * Comando /dispatch (spec 002 D6): estado de defaults, set directo, wizard
 * interactivo y autocompletado. Patrón turnkit.
 */
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { BUILTIN as DEFAULTS, BACKENDS, TOPOLOGIES, loadRawDefaults, type DispatchDefaults, type DagrFlags } from "./config.ts";
import { BUILTIN_TIERS, TIERS, type Tier, type TierSpec } from "./tiers.ts";

export const CONFIG_KEYS = ["skills", "extensions", "topology", "kind", "keepOpen", "worktree", "board", "contextFiles", "appendSystemPrompt", "backend"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** Display del builtin por key, DERIVADO de config.ts (única fuente de verdad). */
const BUILTIN: Record<ConfigKey, string> = Object.fromEntries(
	CONFIG_KEYS.map((key) => [key, fmt(DEFAULTS[key])]),
) as Record<ConfigKey, string>;

export interface CommandDeps {
	configPath: string;
	load: () => { defaults: DispatchDefaults; warnings: string[]; dagr: DagrFlags };
	save: (d: DispatchDefaults) => void;
	skillNames: () => string[];
	extNames: () => string[];
	kinds: string[];
	/** Spec 007 D6: efecto inmediato del board en la sesión viva — llamado tras
	 * saveValue("board", ...) y tras reset (por key y total → "on" builtin). */
	onBoardChange?: (v: "on" | "off") => void;
}

export interface CommandCtxLike {
	hasUI: boolean;
	ui: {
		notify(msg: string, level: "info" | "error" | "warning"): void;
		select(title: string, items: string[]): Promise<string | undefined>;
		/** Texto libre (spec 008 D5): el wizard de appendSystemPrompt lo usa;
		 * ausente en seams sin UI → notify de usage. */
		input?: (title: string) => Promise<string | undefined>;
	};
}

function fmt(v: unknown): string {
	// spec 008 D2: builtin ausente (undefined) se pinta, no "undefined"
	if (v === undefined) return "(ausente)";
	return Array.isArray(v) ? `[${v.join(", ")}]` : String(v);
}

/** Cómo se parsea y qué opciones tiene cada key de config. */
interface ValueSpec {
	/** Parsea el valor textual según el key; undefined si es inválido. */
	parse: (raw: string) => DispatchDefaults[ConfigKey] | undefined;
	/** Opciones válidas (wizard/autocompletado); algunas dependen de deps. */
	options: (deps: CommandDeps) => string[];
}

const parseListOrBool = (raw: string): boolean | string[] | undefined => {
	if (raw === "true" || raw === "false") return raw === "true";
	const list = raw.split(/[,\s]+/).filter(Boolean);
	return list.length > 0 ? list : undefined;
};

const parseBool = (raw: string): boolean | undefined =>
	raw === "true" || raw === "false" ? raw === "true" : undefined;

/** Spec 007 D6: board on|off — mismo patrón que parseBool para el enum propio. */
const parseOnOff = (raw: string): "on" | "off" | undefined =>
	raw === "on" || raw === "off" ? raw : undefined;

/** Spec 009 D2: backend auto|herdr|local — mismo patrón enum que parseOnOff. */
const parseBackend = (raw: string): "auto" | "herdr" | "local" | undefined =>
	(BACKENDS as readonly string[]).includes(raw) ? (raw as "auto" | "herdr" | "local") : undefined;

/** Tabla por key: única fuente para parse y options (adiós switches paralelos). */
const VALUE_SPECS: Record<ConfigKey, ValueSpec> = {
	skills: { parse: parseListOrBool, options: (d) => ["true", "false", ...d.skillNames()] },
	extensions: { parse: parseListOrBool, options: (d) => ["true", "false", ...d.extNames()] },
	topology: {
		parse: (raw) => ((TOPOLOGIES as readonly string[]).includes(raw) ? raw : undefined),
		options: () => [...TOPOLOGIES],
	},
	kind: { parse: (raw) => (raw.length > 0 ? raw : undefined), options: (d) => [...d.kinds] },
	keepOpen: { parse: parseBool, options: () => ["true", "false"] },
	worktree: { parse: parseBool, options: () => ["true", "false"] },
	board: { parse: parseOnOff, options: () => ["on", "off"] },
	// spec 008 D5: contextFiles es un bool más; appendSystemPrompt es texto
	// libre (options vacías: ni wizard-select ni autocompletado tienen lista)
	contextFiles: { parse: parseBool, options: () => ["true", "false"] },
	appendSystemPrompt: { parse: (raw) => (raw.trim() ? raw : undefined), options: () => [] },
	backend: { parse: parseBackend, options: () => [...BACKENDS] },
};

/** Key de config válido, o notify de error (reset y config comparten). */
function asConfigKey(raw: string, ctx: CommandCtxLike): ConfigKey | undefined {
	if ((CONFIG_KEYS as readonly string[]).includes(raw)) return raw as ConfigKey;
	ctx.ui.notify(`pi-dispatch: key desconocida "${raw}" (${CONFIG_KEYS.join(", ")})`, "error");
	return undefined;
}

/**
 * Persiste value bajo un key válido y notifica (wizard y config directo comparten).
 * M2: el merge se hace sobre los defaults CRUDOS del fichero (loadRawDefaults),
 * no sobre los filtrados por loadDefaults, para no borrar claves inválidas o
 * desconocidas que el usuario tenga en disco (siguen ignorándose al cargar).
 */
function saveValue(
	deps: CommandDeps,
	key: ConfigKey,
	value: DispatchDefaults[ConfigKey],
	ctx: CommandCtxLike,
): void {
	const next = { ...loadRawDefaults(deps.configPath) } as Record<string, unknown>;
	next[key] = value;
	deps.save(next as DispatchDefaults);
	ctx.ui.notify(`pi-dispatch: ${key} = ${fmt(value)} (config)`, "info");
	// spec 007 D6: el board es estado de SESIÓN — el cambio surte ya, no tras reiniciar
	if (key === "board") deps.onBoardChange?.(value as "on" | "off");
	warnIfUndispatchable(key, next, ctx);
}

/**
 * M3: kind≠pi + skills/extensions/contextFiles/appendSystemPrompt en config no
 * despacha (gate D4 de dispatch: key PRESENTE aunque iguale el builtin). Avisa
 * al setear una de las partes de la combinación; no rechaza (kind≠pi + sin
 * recursos en config sí despacha). kind sin setear cuenta el builtin "pi".
 */
function warnIfUndispatchable(
	key: ConfigKey,
	next: Record<string, unknown>,
	ctx: CommandCtxLike,
): void {
	const touchesCombo = key === "skills" || key === "extensions" || key === "contextFiles" || key === "appendSystemPrompt" || key === "kind";
	const kind = typeof next.kind === "string" && next.kind.length > 0 ? next.kind : DEFAULTS.kind;
	const hasResources =
		next.skills !== undefined || next.extensions !== undefined || next.contextFiles !== undefined || next.appendSystemPrompt !== undefined;
	if (touchesCombo && kind !== DEFAULTS.kind && hasResources) {
		ctx.ui.notify(
			`pi-dispatch: ⚠ combinación no despachable: kind "${kind}" + skills/extensions/contextFiles/appendSystemPrompt en config — todo dispatch fallará el gate "solo aplican a kind pi". Quita los recursos (reset skills / extensions / contextFiles / appendSystemPrompt) o usa kind pi.`,
			"warning",
		);
	}
}

/** Niveles de agente, readonly (se editan en el JSON): cada campo con su origen. */
function tiersText(defaults: DispatchDefaults): string[] {
	const field = (tier: Tier, key: keyof TierSpec): string => {
		const fromConfig = defaults.tiers?.[tier]?.[key];
		const fromBuiltin = BUILTIN_TIERS[tier][key];
		if (fromConfig !== undefined) return `${key} ${fromConfig} (config)`;
		if (fromBuiltin !== undefined) return `${key} ${fromBuiltin} (builtin)`;
		return `${key} (ausente)`;
	};
	return TIERS.map((tier) => `  tiers.${tier.padEnd(12)} ${field(tier, "model")} · ${field(tier, "thinking")}`);
}

function statusText(deps: CommandDeps): string {
	const { defaults, warnings, dagr } = deps.load();
	const lines = CONFIG_KEYS.map((key) => {
		const v = defaults[key];
		const shown = v === undefined ? `${BUILTIN[key]} (builtin)` : `${fmt(v)} (config)`;
		return `  ${key.padEnd(19)} ${shown}`;
	});
	return [
		"pi-dispatch defaults (param de la tool > config > builtin):",
		...lines,
		"",
		`  herdr_dagr          ${dagr.enabled} (${dagr.origin.enabled}) — graba el grafo dagr de la sesión`,
		`  herdr_dagr_children ${dagr.children} (${dagr.origin.children}) — auto-exime pi-dispatch en hijos`,
		"",
		...tiersText(defaults),
		...(warnings.length > 0 ? ["", `⚠ config: ${warnings.join(" · ")}`] : []),
		"",
		"Comandos:",
		"  /dispatch config                       wizard interactivo",
		"  /dispatch config <key> <valor>         e.g. /dispatch config skills writing-specs,triage",
		"  /dispatch reset [key]                  volver a builtin",
	].join("\n");
}

async function wizard(deps: CommandDeps, ctx: CommandCtxLike): Promise<void> {
	while (true) {
		const key = await ctx.ui.select("pi-dispatch — default a configurar", [...CONFIG_KEYS, "Done"]);
		if (key === undefined || key === "Done") return;
		const k = key as ConfigKey;
		const opts = VALUE_SPECS[k].options(deps);
		// spec 008 D5: valor libre (sin opciones) — input de texto si la UI lo trae
		if (opts.length === 0) {
			if (ctx.ui.input === undefined) {
				ctx.ui.notify(`pi-dispatch: ${k} requiere texto libre: usa /dispatch config ${k} <texto o path>`, "info");
				continue;
			}
			const raw = await ctx.ui.input(`pi-dispatch — ${k} (texto o path; vacío = cancelar)`);
			if (raw !== undefined && raw.trim().length > 0) saveValue(deps, k, raw, ctx);
			continue;
		}
		const hint = k === "skills" || k === "extensions" ? " (listas: /dispatch config <key> a,b)" : "";
		const value = await ctx.ui.select(`pi-dispatch — ${k}${hint}`, [...opts, "Back"]);
		if (value === undefined || value === "Back") continue;
		const parsed = VALUE_SPECS[k].parse(value);
		if (parsed === undefined) {
			ctx.ui.notify(`pi-dispatch: valor "${value}" no válido para ${k}`, "error");
			continue;
		}
		saveValue(deps, k, parsed, ctx);
	}
}

function makeHandler(deps: CommandDeps) {
	return async (args: string, ctx: CommandCtxLike): Promise<void> => {
		const parts = args.trim().split(/\s+/).filter(Boolean);
		if (parts.length === 0) {
			ctx.ui.notify(statusText(deps), "info");
			return;
		}
		if (parts[0] === "reset") {
			if (parts[1]) {
				const key = asConfigKey(parts[1], ctx);
				if (!key) return;
				// M2: borra SOLO ese key del fichero crudo; el resto queda intacto
				const next = { ...loadRawDefaults(deps.configPath) } as Record<string, unknown>;
				delete next[key];
				deps.save(next as DispatchDefaults);
				ctx.ui.notify(`pi-dispatch: ${parts[1]} vuelto a builtin`, "info");
				if (key === "board") deps.onBoardChange?.("on"); // builtin = on (D6)
			} else {
				deps.save({});
				ctx.ui.notify("pi-dispatch: config vaciada (todo builtin)", "info");
				deps.onBoardChange?.("on"); // reset total: TODAS las claves a builtin
			}
			return;
		}
		if (parts[0] === "config") {
			if (parts.length === 1) {
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /dispatch config <key> <valor>  (wizard requiere UI interactiva)", "error");
					return;
				}
				await wizard(deps, ctx);
				return;
			}
			const key = asConfigKey(parts[1]!, ctx);
			if (!key) return;
			const raw = parts.slice(2).join(" ");
			if (!raw) {
				// sin lista de opciones (valor libre) → hint de qué acepta (spec 008 D5)
				const opts = VALUE_SPECS[key].options(deps);
				const list = opts.length > 0 ? opts.join(" | ") : "(texto o path a un fichero)";
				ctx.ui.notify(`pi-dispatch: falta el valor. Opciones: ${list}`, "error");
				return;
			}
			const parsed = VALUE_SPECS[key].parse(raw);
			if (parsed === undefined) {
				ctx.ui.notify(`pi-dispatch: valor "${raw}" no válido para ${key}`, "error");
				return;
			}
			saveValue(deps, key, parsed, ctx);
			return;
		}
		ctx.ui.notify(`pi-dispatch: subcomando desconocido "${parts[0]}" (config | reset)`, "error");
	};
}

function makeCompletions(deps: CommandDeps) {
	return (argumentPrefix: string): AutocompleteItem[] | null => {
		const endsInSpace = /\s$/.test(argumentPrefix);
		const realTokens = argumentPrefix.trim().split(/\s+/).filter(Boolean);
		// token en edición: sin espacio final es el último real; con espacio, el siguiente
		const position = Math.max(0, endsInSpace ? realTokens.length : realTokens.length - 1);
		const partial = endsInSpace ? "" : (realTokens[realTokens.length - 1] ?? "");
		const matches = (value: string) => value.startsWith(partial);
		const build = (values: string[], trailingSpace = false): AutocompleteItem[] | null => {
			const items = values.map((v) => ({ value: trailingSpace ? `${v} ` : v, label: v }));
			const filtered = items.filter((i) => matches(i.value));
			return filtered.length > 0 ? filtered : null;
		};

		if (position === 0) {
			return build(["config", "reset"], true);
		}
		const sub = realTokens[0];
		if (position === 1 && (sub === "config" || sub === "reset")) {
			return build([...CONFIG_KEYS], true);
		}
		if (position === 2 && sub === "config") {
			const key = realTokens[1] as ConfigKey;
			if ((CONFIG_KEYS as readonly string[]).includes(key)) return build(VALUE_SPECS[key].options(deps));
			return null;
		}
		return null;
	};
}

export function makeDispatchCommand(deps: CommandDeps): {
	handler: (args: string, ctx: CommandCtxLike) => Promise<void>;
	completions: (argumentPrefix: string) => AutocompleteItem[] | null;
} {
	return { handler: makeHandler(deps), completions: makeCompletions(deps) };
}
