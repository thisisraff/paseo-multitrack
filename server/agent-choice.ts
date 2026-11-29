import type { AgentSettings, TaskModels } from "../shared/agent-settings.ts";
import type { ProviderInfo } from "../shared/rpc.ts";
import type { ModeInfo, ModelInfo } from "./sessions.ts";
import { bareProvider } from "../shared/settings.ts";

/** The session defaults (CONTEXT.md) as the `sessions` setting holds them, per bare provider. */
export type SessionDefaults = {
  defaultProvider?: string;
  defaultModels: Record<string, string>;
  defaultModes: Record<string, string>;
  defaultEfforts: Record<string, string>;
};

/**
 * What Paseo offers: its available providers (CONTEXT.md) in Paseo's order, empty with the error when
 * the list can't be read; and per provider, models empty with the error when they can't be listed, modes null.
 */
export interface ProviderCatalog {
  providers(): Promise<{ providers: ProviderInfo[]; error: string | null }>;
  models(provider: string): Promise<{ models: ModelInfo[]; defaultModelId: string | null; error: string | null }>;
  modes(provider: string): Promise<{ modes: ModeInfo[] | null; error: string | null }>;
}

/** One level of agent settings above the session defaults. A level without settings counts for nothing. */
export type AgentLevel =
  /** The composer's pick, for this session only. */
  | { from: "pick"; settings?: AgentSettings }
  /** The task's step agent settings for a step; `step` is its name, for notes. */
  | { from: "step"; step: string; settings?: AgentSettings }
  /** The task-wide agent settings. */
  | { from: "task"; settings?: AgentSettings }
  /** The track file's: a step's, hook agent's or Done agent action's own. */
  | { from: "own"; settings?: AgentSettings };
/** The levels highest first, then the session defaults. */
export type Levels = { stack: AgentLevel[]; defaults: SessionDefaults | null };

/** Where a value came from, in a note's words. */
type Source = AgentLevel | "default";

/**
 * The one place the order of the levels lives (decisions 8 and 73). A step's own agent: the pick,
 * the task's step agent settings for this step, the task-wide ones, then the step's own. A hook
 * agent or Done agent action (`hook`): its own, then the task-wide ones; step settings never apply.
 * A step entry is found by the step's id, so one for a removed or renamed step never counts.
 */
export function agentLevels(input: {
  pick?: AgentSettings;
  models: TaskModels | null;
  step: { id: string; name: string; agentSettings?: AgentSettings };
  hook?: { agentSettings?: AgentSettings };
}): AgentLevel[] {
  const { pick, models, step, hook } = input;
  const stack: AgentLevel[] = hook
    ? [{ from: "own", settings: hook.agentSettings }, { from: "task", settings: models?.all }]
    : [
        { from: "pick", settings: pick },
        { from: "step", step: step.name, settings: models?.steps?.[step.id] },
        { from: "task", settings: models?.all },
        { from: "own", settings: step.agentSettings },
      ];
  return stack.filter((l) => l.settings);
}

/**
 * The agent a new session starts with (decision 8). Per field, the first level of the stack that sets
 * a value Paseo still offers wins (`agentLevels` orders them), then the session defaults, then Paseo's
 * own default. A level's model and mode
 * count only for the provider actually used; a pick without a provider goes with whatever is used.
 * An effort counts only if the chosen model offers it, and falls through silently. Anything else
 * skipped leaves a note for the timeline: invalid settings never stop an agent from starting.
 */
export async function chooseAgent(
  levels: Levels,
  catalog: ProviderCatalog,
): Promise<{ provider: string; model: string; mode?: string; effort?: string; notes: string[] }> {
  const { stack, defaults } = levels;
  const notes: string[] = [];

  const available = await catalog.providers();
  const ids = available.providers.map((p) => p.id);
  const skipped: string[] = [];
  const tried: string[] = [];
  const candidates = [...new Set([...stack.map((l) => l.settings?.provider), defaults?.defaultProvider, ...ids].filter((p) => p !== undefined))];
  let provider: string | undefined;
  let listed: Awaited<ReturnType<ProviderCatalog["models"]>> | undefined;
  for (const p of candidates) {
    // An unreadable list can't tell what's available, so a configured provider is still tried.
    if (!available.error && !ids.includes(bareProvider(p))) {
      skipped.push(`${p} isn't available in Paseo`);
      continue;
    }
    listed = await catalog.models(p);
    if (listed.models.length && listed.defaultModelId) {
      provider = p;
      break;
    }
    const why = listed.error ?? "none reported";
    tried.push(`${p} (${why})`);
    skipped.push(`Couldn't list ${p}'s models (${why})`);
  }
  if (!provider || !listed) {
    throw new Error(tried.length ? `No provider could start: tried ${tried.join(", ")}` : `No provider could start: ${available.error ?? "Paseo reports no available provider"}`);
  }
  notes.push(...skipped.map((s) => `${s}; started on ${provider} instead.`));
  // Only before provider setup has saved a default: with a real choice nobody made, say what was used and where to choose.
  const unchosen = !stack.some((l) => l.settings?.provider) && !defaults?.defaultProvider && available.providers.filter((p) => p.status === "ready").length > 1;
  if (unchosen) {
    const label = available.providers.find((p) => p.id === provider)?.label ?? provider;
    notes.push(`No default provider is saved, so this started on ${label}, the first available. Choose a default provider in Multitrack's settings.`);
  }

  const fromLevels = (key: Field) => levelValues(levels, provider!, key);
  const models = listed.models;
  let model: ModelInfo | undefined;
  for (const [level, id] of fromLevels("model")) {
    model = models.find((m) => m.id === id);
    if (model) break;
    notes.push(staleNote("model", id, level, provider));
  }
  model ??= models.find((m) => m.id === listed!.defaultModelId)!;

  let mode: string | undefined;
  const modeLevels = fromLevels("mode");
  if (modeLevels.length) {
    const { modes, error } = await catalog.modes(provider);
    for (const [level, id] of modeLevels) {
      if (modes?.some((m) => m.id === id)) {
        mode = id;
        break;
      }
      notes.push(modes ? staleNote("mode", id, level, provider) : uncheckedNote(id, level, provider, error));
    }
  }

  const effort = effortFor(model, levels, provider);
  return { provider, model: model.id, ...(mode ? { mode } : {}), ...(effort ? { effort } : {}), notes };
}

type Field = "model" | "mode" | "effort";
const DEFAULTS_KEY = { model: "defaultModels", mode: "defaultModes", effort: "defaultEfforts" } as const;

/**
 * Each level's value for `key` with `provider` used, highest first. A level's counts only if it names
 * that provider; a pick without a provider goes with whatever is used.
 */
export function levelValues({ stack, defaults }: Levels, provider: string, key: Field): (readonly [Source, string])[] {
  const values = stack.flatMap((level) => {
    const s = level.settings;
    const value = s?.[key];
    return value !== undefined && (s!.provider ?? (level.from === "pick" ? provider : undefined)) === provider ? [[level, value] as const] : [];
  });
  const fallback = defaults?.[DEFAULTS_KEY[key]][provider];
  return fallback !== undefined ? [...values, ["default", fallback] as const] : values;
}

/** The first level's effort that `model` offers; undefined leaves the model's own default. */
export function effortFor(model: ModelInfo, levels: Levels, provider: string): string | undefined {
  return levelValues(levels, provider, "effort").find(([, id]) => model.thinking.some((t) => t.id === id))?.[1];
}

/** Where a level's value was set, in a note's words. */
function setFor(level: Exclude<AgentLevel, { from: "pick" }>): string {
  return level.from === "own" ? "set for this step" : level.from === "task" ? "set for this task" : `set for this task's ${level.step}`;
}

function staleNote(field: "model" | "mode", id: string, level: Source, provider: string): string {
  if (level === "default") return `The default ${field} "${id}" isn't offered by ${provider} any more; started ${field === "model" ? "on" : "in"} its own default.`;
  return level.from === "pick" ? `The picked ${field} "${id}" isn't offered by ${provider} any more; skipped it.` : `The ${field} "${id}" ${setFor(level)} isn't offered by ${provider} any more; skipped it.`;
}

function uncheckedNote(id: string, level: Source, provider: string, error: string | null): string {
  const why = error ?? "no modes reported";
  if (level === "default") return `Couldn't check the default mode "${id}" (${why}); started in ${provider}'s own default.`;
  return level.from === "pick" ? `Couldn't check the picked mode "${id}" (${why}); skipped it.` : `Couldn't check the mode "${id}" ${setFor(level)} (${why}); skipped it.`;
}
