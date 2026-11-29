import { z } from "zod";
import { matchTrack, trackChoices } from "./tracks.ts";

// Suggested follow-ups (CONTEXT.md): work outside a task's scope that one of its agents proposes in a
// report, for you to file or dismiss (decision 67).

export const MAX_SUGGESTIONS = 5;
/** A card-sized title, for tasks filed by agents and suggested follow-ups alike. */
export const TITLE_MAX = 120;

export interface SuggestedFollowUp {
  title: string;
  description: string;
  trackId: string | null;
  /** The agent confirms a possible repeat is distinct work. Never stored. */
  distinct?: true;
}

export const SUGGESTION_STATES = ["open", "filed", "dismissed"] as const;

/** A suggested follow-up as the task detail shows it. `filedOpenable`: the filed task still exists. */
export const suggestionSchema = z.object({
  id: z.number(),
  agentId: z.string(),
  reportedAt: z.string(),
  title: z.string(),
  description: z.string(),
  trackId: z.string().nullable(),
  state: z.enum(SUGGESTION_STATES),
  filedTaskId: z.string().nullable(),
  filedTaskKey: z.string().nullable(),
  filedOpenable: z.boolean(),
});
export type SuggestionView = z.output<typeof suggestionSchema>;

/**
 * Reads the report tool's `suggestions` argument. Nothing (or an empty list) means none; anything the
 * tracker couldn't file is an error that tells the agent how to fix its call.
 */
export function readSuggestions(raw: unknown, tracks: readonly { id: string; name: string; merges?: unknown }[]): { suggestions: SuggestedFollowUp[] } | { error: string } {
  if (raw === undefined || raw === null) return { suggestions: [] };
  if (!Array.isArray(raw)) return { error: "suggestions must be a list of { title, description, track? }." };
  if (raw.length > MAX_SUGGESTIONS) return { error: `List at most ${MAX_SUGGESTIONS} suggestions: keep the ones that matter most.` };
  const suggestions: SuggestedFollowUp[] = [];
  for (const [i, s] of raw.entries()) {
    const title = trimmed(field(s, "title"));
    if (!title) return { error: `Suggestion ${i + 1} has no title.` };
    if (title.length > TITLE_MAX) return { error: `Suggestion ${i + 1}: keep the title card-sized, at most ${TITLE_MAX} characters. Put the detail in the description.` };
    const description = trimmed(field(s, "description"));
    if (!description) return { error: `Suggestion ${i + 1} needs a description that stands on its own: the new task's agents won't see this session.` };
    const track = trimmed(field(s, "track"));
    const trackId = track ? matchTrack(tracks, track)?.id : null;
    if (trackId === undefined) return { error: `Suggestion ${i + 1}: Unknown track "${track}". Use one of: ${trackChoices(tracks)}.` };
    // Filing it would fail: such a track's tasks come only from PRs it adopts.
    const merging = trackId ? tracks.find((t) => t.id === trackId && t.merges) : undefined;
    if (merging) return { error: `Suggestion ${i + 1}: ${merging.name} merges PRs on its own, so its tasks come only from PRs it adopts. Use one of: ${trackChoices(tracks.filter((t) => !t.merges))}.` };
    suggestions.push({ title, description, trackId, ...(field(s, "distinct") === true ? { distinct: true as const } : {}) });
  }
  return { suggestions };
}

/** Title overlap at or above this is a repeat: the suggestion isn't added, even marked distinct. */
export const REPEAT_AT = 0.75;
/** Title overlap below this is new work. In between is a possible repeat, which the agent must confirm is distinct. */
export const NEW_BELOW = 0.4;

/** How much two titles share: the Jaccard overlap of their lowercase word sets. */
export function titleOverlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  const union = x.size + y.size - shared;
  return union ? shared / union : 0;
}

/**
 * Checks a suggestion's title against the task's earlier suggestions, in any state. `of` is the closest one
 * (the earliest on a tie). `distinct` only lets a possible repeat through.
 */
export function checkSuggestion<T extends { title: string }>(
  title: string,
  distinct: boolean,
  against: readonly T[],
): { kind: "new" } | { kind: "repeat" | "possible"; of: T } {
  let best: { of: T; overlap: number } | null = null;
  for (const of of against) {
    const overlap = titleOverlap(title, of.title);
    if (!best || overlap > best.overlap) best = { of, overlap };
  }
  if (!best || best.overlap < NEW_BELOW) return { kind: "new" };
  if (best.overlap >= REPEAT_AT) return { kind: "repeat", of: best.of };
  return distinct ? { kind: "new" } : { kind: "possible", of: best.of };
}

function words(title: string): Set<string> {
  return new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
