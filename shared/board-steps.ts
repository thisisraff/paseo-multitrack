import type { Step, Track } from "./tracks.ts";

/** A step a card is in but its track doesn't have (a stranded task's), shown muted at the end of the lane. */
export type BoardStep = Step & { unknown?: true };

/**
 * The steps a track's lane shows: its own, then one "Unknown step: <id>" per step its
 * cards hold that the track lacks, e.g. after a step was removed from the track file
 * (decision 40). Stranded tasks stay visible and can be moved from there like any card.
 */
export function boardSteps(track: Track, cards: readonly { trackId: string; stepId: string }[]): BoardStep[] {
  const known = new Set(track.steps.map((c) => c.id));
  const unknown = new Set<string>();
  for (const card of cards) if (card.trackId === track.id && !known.has(card.stepId)) unknown.add(card.stepId);
  return [...track.steps, ...[...unknown].map((id) => ({ id, name: `Unknown step: ${id}`, agent: false, unknown: true as const }))];
}

export function isUnknownStep(step: Step): boolean {
  return (step as BoardStep).unknown === true;
}
