import type { ProviderInfo } from "../shared/rpc.ts";

/** What `session.providers` answers; undefined while it loads. */
export type ProviderList = { providers: ProviderInfo[]; error: string | null } | undefined;

/**
 * The providers a picker offers: those Paseo has settled as ready. One still being discovered may
 * turn out not to be installed, so it isn't offered until Paseo knows.
 */
export const readyProviders = (list: ProviderList) => list?.providers.filter((p) => p.status === "ready") ?? [];

/**
 * A provider picker's choices after its own default entry: Paseo's ready providers under their
 * labels, in Paseo's order, then `current` when it isn't among them. Marked "(not available)" only
 * when Paseo listed it as neither ready nor still being discovered.
 */
export function providerOptions(list: ProviderList, current: string | undefined): { id: string; label: string }[] {
  const options = readyProviders(list).map((p) => ({ id: p.id, label: p.label }));
  if (!current || options.some((p) => p.id === current)) return options;
  const known = !list || !!list.error || isAvailable(list, current);
  return [...options, { id: current, label: known ? providerLabel(list, current) : `${current} (not available)` }];
}

/** Whether Paseo lists `id` as available (CONTEXT.md): ready, or still being discovered. */
export const isAvailable = (list: ProviderList, id: string) => !!list?.providers.some((p) => p.id === id && (p.status === "ready" || p.status === "loading"));

/** The provider's label in Paseo, or its id. */
export const providerLabel = (list: ProviderList, id: string) => list?.providers.find((p) => p.id === id)?.label ?? id;

/** The "" entry of a mode picker: "Provider default", naming the provider's default mode when Paseo reports one. */
export function defaultModeLabel(list: ProviderList, id: string | undefined): string {
  const mode = list?.providers.find((p) => p.id === id)?.defaultMode;
  return mode ? `Provider default (${mode.label})` : "Provider default";
}

// A provider's own default mode may ask for permission, which an unattended step can only wait on.
export const UNATTENDED_HINT =
  "Steps run unattended. In a mode that asks for permission they wait for you in Needs you; pick a mode to choose how much they may do alone."
