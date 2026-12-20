import type { PullRequest } from "../shared/pull-request.ts";
import { reasonLabel } from "../shared/reason-label.ts";
import { timeAgo } from "../shared/time.ts";
import { taskMatcher } from "../shared/task-search.ts";
import { stepLabel, DONE, matchTrack, trackChoices, type TrackSource } from "../shared/tracks.ts";
import type { Store } from "./store.ts";

// The board as list_tasks shows it to agents (DESIGN decision 63): short rows, no definitions.

export interface TaskListFilter {
  /** Null lists every project. */
  projectPath: string | null;
  /** A step id or name on any track, in any case, `all`, or `archived`. Unset lists every task not in Done. Only `archived` lists archived tasks. */
  step?: string;
  /** A track id or name, in any case. */
  track?: string;
  /** Matched by the board's search rules (decision 42). */
  text?: string;
  limit: number;
}

export interface TaskListRow {
  key: string;
  title: string;
  trackName: string;
  stepName: string;
  projectName: string;
  pr: PullRequest | null;
  archived: boolean;
  /** "Closed by <bot>: <outcome>", on a Done task a bot closed with close_research. */
  closed: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The tasks the filter matches, newest-updated first and cut to `limit`; `total` counts every match.
 * Throws for a step or track no track has, naming the valid ones.
 */
export function listTaskRows(store: Store, tracks: TrackSource, filter: TaskListFilter): { rows: TaskListRow[]; total: number } {
  const projectPath = filter.projectPath === null ? null : trimSlash(filter.projectPath);
  const archived = filter.step?.toLowerCase() === "archived";
  const inStep = archived ? () => true : stepFilter(tracks, filter.step);
  const trackId = filter.track === undefined ? undefined : findTrack(tracks, filter.track);
  const matchesText = taskMatcher(filter.text ?? "");
  const matches = store
    .listTasks()
    .filter((t) => projectPath === null || trimSlash(t.projectPath) === projectPath)
    .filter((t) => !!t.archivedAt === archived && inStep(t.stepId))
    .filter((t) => trackId === undefined || t.trackId === trackId)
    .filter((t) => !matchesText || matchesText(t))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rows = matches.slice(0, filter.limit).map((t) => {
    const track = tracks.find(t.trackId);
    return {
      key: t.key,
      title: t.title,
      trackName: track?.name ?? t.trackId,
      stepName: stepLabel(track, t.stepId),
      projectName: t.projectName,
      pr: t.pr,
      archived: !!t.archivedAt,
      closed: t.stepId === DONE.id ? store.closedLine(t.id) : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  });
  return { rows, total: matches.length };
}

export interface NeedsYouRow {
  key: string;
  title: string;
  trackName: string;
  stepName: string;
  projectName: string;
  /** The Needs you row's label: Approval, Question, Failed… */
  reason: string;
  /** How long the ball has waited on you ("3h ago"), when known. */
  waited: string | null;
  /** The pending questions. */
  questions: number;
  pr: PullRequest | null;
  parked: boolean;
}

/** The board's Needs you as list_needs_you shows it, through the same funnel as the sidebar (`needsYouCards`), so they can't disagree. */
export function listNeedsYouRows(store: Store, tracks: TrackSource, filter: { projectPath: string | null; includeParked: boolean }): NeedsYouRow[] {
  const projectPath = filter.projectPath === null ? null : trimSlash(filter.projectPath);
  return store
    .needsYouCards(filter.includeParked)
    .filter((t) => projectPath === null || trimSlash(t.projectPath) === projectPath)
    .map((t) => {
      const track = tracks.find(t.trackId);
      return {
        key: t.key,
        title: t.title,
        trackName: track?.name ?? t.trackId,
        stepName: stepLabel(track, t.stepId),
        projectName: t.projectName,
        reason: reasonLabel(t, track) ?? t.ball.reason,
        waited: timeAgo(t.ball.since),
        questions: t.ball.questions.length,
        pr: t.pr,
        parked: t.parked,
      };
    });
}

function stepFilter(tracks: TrackSource, step: string | undefined): (stepId: string) => boolean {
  // Stranded tasks (on a step their track no longer has) aren't in Done, so the default keeps them (decision 40).
  if (step === undefined) return (id) => id !== DONE.id;
  const wanted = step.toLowerCase();
  if (wanted === "all") return () => true;
  const steps = tracks.list().flatMap((t) => t.steps);
  const ids = new Set(steps.filter((c) => c.id.toLowerCase() === wanted || c.name.toLowerCase() === wanted).map((c) => c.id));
  if (ids.size === 0) throw new Error(`Unknown step "${step}". Steps: ${[...new Set(steps.map((c) => c.name))].join(", ")}; or all, or archived.`);
  return (id) => ids.has(id);
}

function findTrack(tracks: TrackSource, track: string): string {
  const found = matchTrack(tracks.list(), track);
  if (!found) throw new Error(`Unknown track "${track}". Tracks: ${trackChoices(tracks.list())}.`);
  return found.id;
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}
