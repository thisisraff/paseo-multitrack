import { prKeptFresh, type PullRequest } from "./pull-request.ts";
import type { DeployConfirmation, DeployRunView } from "./rpc.ts";
import { findStep, isHumanStep, requestDetour, routeTarget, type Step, type Track } from "./tracks.ts";

/** What a human step (Tests & QA, Deploy, Decide) offers you. The client renders it as is, so the rules live here. */
export interface HumanStep {
  /**
   * "Done with Decide → Done". `primary`: it's the task's one main action (the PR has merged, or
   * Deploy is yours to finish). Null while a deploy runs: nothing may move the task then.
   */
  done: { label: string; primary: boolean } | null;
  /**
   * "Merge PR #42 → Done": the main action while the task's PR is open, in any human step, once its
   * hooks have finished (decision 44). It opens an "Are you sure?"; Done with stays beside it, not primary.
   */
  merge: null | { prNumber: number; label: string };
  /**
   * The PR merge would merge conflicts with `base` (PR conflicts), and the changes step can rebase it: the rebase is
   * the main action and Merge isn't offered, since GitHub won't merge it. `merge` stays set, for the server's Merge PR.
   */
  rebase: null | { prNumber: number; base: string };
  /** Present when the track names a changes step for this step, the PR merged or not (and no deploy runs). */
  requestChanges: null | {
    changesStep: string;
    /** "Skip Review": the first step after the changes step that isn't a script step. Null when that's already back here. */
    skipLabel: string | null;
    /** The PR was closed without merging: the agent has to reopen it, or open a new one. */
    reopenPr: boolean;
  };
  /** In a Deploy step only. */
  deploy: null | {
    /** "manual": no command to run (a broken project file, or moved in without automation), you ship it yourself. "ready": the recipe's command hasn't run in this visit. */
    status: "manual" | "ready" | "checking" | "running" | "succeeded" | "failed" | "unknown";
    /** "deploy" and "retry" open the "Are you sure?"; "stop" stops the running deploy. */
    action: "deploy" | "retry" | "stop" | null;
    /** Why Deploy or Retry can't run now ("Waiting: <task> is deploying"). */
    disabledReason: string | null;
  };
}

/** What `deploy.prepare` said about the task's project. Unknown (not loaded yet) counts as manual. */
export type DeployInfo = Pick<DeployConfirmation, "recipe" | "waitingFor">;

/**
 * Where Done with (and a merge) sends the task, named only when that's certain: an optional step may be
 * skipped for the project (Deploy without a project file goes on to Done), so it isn't promised.
 */
export function doneTarget(track: Track, step: Step): Step | null {
  const next = routeTarget(track, step, "done");
  return next && !next.optional ? next : null;
}

/** Null when the task's step isn't a step you complete yourself. */
export function humanStep(
  track: Track,
  /** `wrapup`: the step's hooks (FEAT-365). While they haven't finished, nothing but Request changes or a move by hand goes on. */
  task: {
    stepId: string;
    pr: PullRequest | null;
    deploy?: DeployRunView | null;
    wrapup?: { state: string } | null;
    /** PR conflicts, shown only while the board keeps the PR fresh (`prKeptFresh`, which needs the two after it). */
    prConflictsWith?: string | null;
    archivedAt?: string | null;
    workspaceId?: string | null;
  },
  deployInfo?: DeployInfo,
): HumanStep | null {
  const step = findStep(track, task.stepId);
  if (!step || !isHumanStep(step)) return null;
  const next = doneTarget(track, step);
  const changes = step.changes ? findStep(track, step.changes) : undefined;
  const skipped = requestDetour(track, step)?.skipped;
  const requestChanges = changes
    ? { changesStep: changes.id, skipLabel: skipped ? `Skip ${skipped.name}` : null, reopenPr: task.pr?.state === "closed" }
    : null;
  if (task.wrapup && task.wrapup.state !== "done") return { done: null, merge: null, rebase: null, requestChanges, deploy: null };
  const doneLabel = `Done with ${step.name}${next ? ` → ${next.name}` : ""}`;
  // The old Deploy step's own buttons, for a run it started before Deploy became an ordinary step.
  if (step.deploy) {
    const deploy = deployPart(task.deploy ?? null, deployInfo);
    if (deploy.status === "running") return { done: null, merge: null, rebase: null, requestChanges: null, deploy };
    const primary = deploy.status === "manual" || deploy.status === "succeeded";
    return { done: { label: doneLabel, primary }, merge: null, rebase: null, requestChanges, deploy };
  }
  // A merged PR nudges you to finish; it never moves the task by itself. Changes then go into a follow-up PR (decision 28).
  if (task.pr?.state === "merged") {
    return { done: { label: `PR merged · Done with ${step.name}`, primary: true }, merge: null, rebase: null, requestChanges, deploy: null };
  }
  // Judged by the last known state: the "Are you sure?" looks the PR up again before anything merges.
  const merge = task.pr?.state === "open" ? { prNumber: task.pr.number, label: `Merge PR #${task.pr.number}${next ? ` → ${next.name}` : ""}` } : null;
  const fresh = prKeptFresh({ pr: task.pr, stepId: task.stepId, archivedAt: task.archivedAt ?? null, workspaceId: task.workspaceId ?? null });
  const rebase = merge && requestChanges && task.prConflictsWith && fresh ? { prNumber: merge.prNumber, base: task.prConflictsWith } : null;
  return { done: { label: doneLabel, primary: false }, merge, rebase, requestChanges, deploy: null };
}

/** A button a human step shows. "rebase": Ask <changes step> to rebase. "reload": Deploy's info couldn't be loaded; "deploy" is Deploy… or Redeploy…. */
export type StepButton = "rebase" | "merge" | "reload" | "deploy" | "stop" | "done" | "changes";

/**
 * Which buttons the step shows, in order: the one filled button, if any, then those beside it.
 * `infoFailed`: Deploy's info couldn't be loaded. `changes`: Request changes… is on offer (its form isn't open).
 */
export function stepButtons(step: HumanStep, { infoFailed, changes }: { infoFailed: boolean; changes: boolean }): { primary: StepButton | null; secondaries: StepButton[] } {
  const beside = (...order: StepButton[]) => order.filter((b) => (b === "done" ? !!step.done : b === "changes" ? changes : true));
  const status = step.deploy?.status;
  const action = step.deploy?.action;
  if (step.rebase) return { primary: "rebase", secondaries: beside("done", "changes") };
  if (step.merge) return { primary: "merge", secondaries: beside("done", "changes") };
  if (infoFailed) return { primary: "reload", secondaries: beside("done", "changes") };
  if (status === "running") return { primary: null, secondaries: ["stop"] };
  if (action === "deploy" || action === "retry") return { primary: "deploy", secondaries: action === "retry" ? beside("changes", "done") : beside("done", "changes") };
  if (step.done && (!step.deploy || status === "manual" || status === "succeeded")) return { primary: "done", secondaries: beside("changes") };
  return { primary: null, secondaries: beside("done", "changes") };
}

function deployPart(run: DeployRunView | null, info: DeployInfo | undefined): NonNullable<HumanStep["deploy"]> {
  const waiting = info?.waitingFor ? `Waiting: ${info.waitingFor.title} is deploying` : null;
  if (run?.kind === "deploy") {
    if (run.state === "running") return { status: "running", action: "stop", disabledReason: null };
    if (run.state === "succeeded") return { status: "succeeded", action: null, disabledReason: null };
    if (run.state === "failed" || run.state === "unknown") return { status: run.state, action: "retry", disabledReason: waiting };
  }
  if (run?.kind === "check" && run.state === "running") return { status: "checking", action: null, disabledReason: null };
  if (info?.recipe !== "command") return { status: "manual", action: null, disabledReason: null };
  return { status: "ready", action: "deploy", disabledReason: waiting };
}
