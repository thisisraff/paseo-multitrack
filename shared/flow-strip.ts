import type { Track } from "./tracks.ts";

export type SegmentState = "passed" | "current" | "future";

/** Where a task stands in its track, as the Task panel's flow strip draws it: one segment per step, in order. */
export interface FlowStrip {
  segments: { id: string; state: SegmentState }[];
  /** The current step's name, or "Unknown step" for a stranded task. */
  current: string;
  /** The following step's name; null in Done and for a stranded task. */
  next: string | null;
}

export function flowStrip(track: Track | undefined, stepId: string): FlowStrip {
  const steps = track?.steps ?? [];
  const at = steps.findIndex((c) => c.id === stepId);
  // A stranded task has no current segment: every step reads as still to come.
  const state = (i: number): SegmentState => (at < 0 || i > at ? "future" : i < at ? "passed" : "current");
  return {
    segments: steps.map((c, i) => ({ id: c.id, state: state(i) })),
    current: at < 0 ? "Unknown step" : steps[at]!.name,
    next: at < 0 ? null : (steps[at + 1]?.name ?? null),
  };
}

/** One line of the session rail: a step and the sessions that ran in it, or a run of steps that ran none. */
export interface RailLine {
  /** The (first) step's id. */
  id: string;
  /** One name for a step with sessions and for the current step; every name of a joined run. */
  names: string[];
  state: SegmentState;
  /** Agent ids, oldest first. */
  sessions: string[];
}

/**
 * The flow strip opened into a rail: the track's steps top to bottom with their sessions on them. Steps
 * that ran no session join their neighbours in the same state into one line, as the compact board joins its
 * empty steps, so a long track stays short. `outside`: sessions no step of the track holds (started with
 * no step, or in one the track has since lost).
 */
export function flowRail(track: Track | undefined, stepId: string, agents: readonly { agentId: string; stepId: string | null; startedAt: string }[]): { lines: RailLine[]; outside: string[] } {
  const oldestFirst = [...agents].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const steps = track?.steps ?? [];
  const states = flowStrip(track, stepId).segments;
  const lines: RailLine[] = [];
  steps.forEach((step, i) => {
    const state = states[i]!.state;
    const sessions = oldestFirst.filter((a) => a.stepId === step.id).map((a) => a.agentId);
    const last = lines.at(-1);
    if (sessions.length === 0 && state !== "current" && last && last.sessions.length === 0 && last.state === state) last.names.push(step.name);
    else lines.push({ id: step.id, names: [step.name], state, sessions });
  });
  return { lines, outside: oldestFirst.filter((a) => !steps.some((c) => c.id === a.stepId)).map((a) => a.agentId) };
}
