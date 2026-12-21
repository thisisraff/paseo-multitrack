import { z } from "zod";

export const sessionSettingsSchema = z.object({
  /** The session defaults' provider (CONTEXT.md). Unset: the first available provider. */
  defaultProvider: z.string().optional(),
  /** Default model id per bare provider. Missing key: Paseo's default model. */
  defaultModels: z.record(z.string(), z.string()).default({}),
  /** Default thinking effort per bare provider, applied while the model used offers it. */
  defaultEfforts: z.record(z.string(), z.string()).default({}),
  /**
   * Default permission mode (Paseo `modeId`) per bare provider. Missing key: the provider's own default.
   * Picking "Provider default" saves the key away.
   */
  defaultModes: z.record(z.string(), z.string()).default({}),
});

/** Merge PR (decision 44): whether it deletes the PR's branch on GitHub once merged. */
export const mergeSettingsSchema = z.object({ deleteBranch: z.boolean().default(true) });

/** What `server/host-settings.ts` keeps in the plugin's data folder (decision 69). */
export const hostSettingsSchema = z.object({
  sessions: sessionSettingsSchema.prefault({}),
  merge: mergeSettingsSchema.prefault({}),
  /** Each project's Lead (CONTEXT.md): project root path → paseo-bots bot id. Edited by hand; a project without one refuses `close_research`. */
  leads: z.record(z.string(), z.string()).default({}),
});

export type HostSettingsValues = z.output<typeof hostSettingsSchema>;
export type SessionValues = HostSettingsValues["sessions"];

const DEFAULTS_KEY = { model: "defaultModels", mode: "defaultModes", effort: "defaultEfforts" } as const;

/**
 * The session defaults with `provider`'s default model, mode or effort set to `value`; empty removes
 * it ("Provider default"). Efforts are per model, so a new default model drops the provider's effort.
 */
export function setSessionDefault(values: SessionValues, provider: string, field: keyof typeof DEFAULTS_KEY, value: string): SessionValues {
  const set = (record: Record<string, string>, v: string) => {
    const { [provider]: _, ...rest } = record;
    return v ? { ...rest, [provider]: v } : rest;
  };
  const next = { ...values, [DEFAULTS_KEY[field]]: set(values[DEFAULTS_KEY[field]], value) };
  return field === "model" ? { ...next, defaultEfforts: set(values.defaultEfforts, "") } : next;
}

/**
 * The session defaults without `provider`'s saved `field`, or without all three of its values. Unlike
 * picking "Provider default" for a model, it leaves the effort alone. The default provider stays (decision 75).
 */
export function clearSessionDefault(values: SessionValues, provider: string, field?: keyof typeof DEFAULTS_KEY): SessionValues {
  const next = { ...values };
  for (const f of field ? [field] : (Object.keys(DEFAULTS_KEY) as (keyof typeof DEFAULTS_KEY)[])) {
    const { [provider]: _, ...rest } = values[DEFAULTS_KEY[f]];
    next[DEFAULTS_KEY[f]] = rest;
  }
  return next;
}

/** `claude/opus` → `claude`. Modes and defaults are per provider, not per model. */
export const bareProvider = (provider: string) => provider.split("/")[0]!;
