import { BACKLOG, DONE } from "./tracks.ts";

/**
 * Whether a step's section on the compact board starts folded (decision 31). Backlog and Done
 * are parked work, so they start folded; an empty step is a one-line header either way.
 */
export function defaultFolded(stepId: string, cardCount: number): boolean {
  return stepId === BACKLOG.id || stepId === DONE.id || cardCount === 0;
}

