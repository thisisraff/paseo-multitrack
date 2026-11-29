import { z } from "zod";

/**
 * Agent settings (CONTEXT.md): the four optional choices a new agent starts with. Set in the
 * start-session composer (a pick), on an agent step, hook agent or Done agent action (its own),
 * or in the session defaults. The model is a bare model id of the provider.
 */
export const agentSettingsSchema = z.object({
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  mode: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

export const AGENT_SETTING_KEYS = ["provider", "model", "mode", "effort"] as const;

export const isEmptySettings = (s: AgentSettings | undefined): boolean => !s || AGENT_SETTING_KEYS.every((k) => s[k] === undefined);

/** What's wrong with a step's own settings in a track file: a model, mode or effort only goes with a provider. */
export function agentSettingsProblems(s: AgentSettings | undefined): string[] {
  if (!s || s.provider !== undefined) return [];
  return (["model", "mode", "effort"] as const).filter((k) => s[k] !== undefined).map((k) => `${k} only goes with provider`);
}

/** The settings a file entry (a step or hook) carries in its flat keys, or undefined for none. */
export function settingsOf(raw: AgentSettings): AgentSettings | undefined {
  const settings = Object.fromEntries(AGENT_SETTING_KEYS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
  return isEmptySettings(settings) ? undefined : settings;
}

/**
 * A task's Models section (CONTEXT.md): its task-wide agent settings (`all`) and its step agent
 * settings keyed by step id. Null on a task when nothing is set.
 */
export const taskModelsSchema = z.object({ all: agentSettingsSchema.optional(), steps: z.record(z.string(), agentSettingsSchema).optional() });
export type TaskModels = z.infer<typeof taskModelsSchema>;

/** Settings in a line, e.g. "claude/opus · plan · high". */
export function settingsLabel(s: AgentSettings): string {
  return [[s.provider, s.model].filter(Boolean).join("/"), s.mode, s.effort].filter(Boolean).join(" · ");
}
