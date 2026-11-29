import { humanStep, type DeployInfo } from "./human-step.ts";
import { finishingArchives } from "./done-actions.ts";
import type { PullRequest } from "./pull-request.ts";
import type { DeployRunView } from "./rpc.ts";
import { BACKLOG, findStep, hasOwnWork, isAgentStep, routeTarget, type Step, type Track } from "./tracks.ts";

/** The one main action of the compact board's Move sheet. The client renders it as is, so the rules live here. */
export type PrimaryAction =
  | { kind: "approve"; label: "Approve"; cleansUp: boolean }
  | { kind: "complete-step"; label: string; cleansUp: boolean }
  | { kind: "advance"; label: string; stepId: string };

/**
 * What finishes the task's current step (decision 31): Approve an open gate, "Done with" a human
 * step, or Advance from Backlog or an auto step to where its `done` would send it. An approve
 * step whose gate isn't open gets nothing, whatever its agent is doing: a shortcut must never
 * skip an approval, so only the explicit step list (a deliberate override) moves it on. Null too
 * for Done, an unknown step, or nowhere to advance to. In a Deploy step, Done is the main action
 * only when it's primary there (decision 43): a recipe's Deploy isn't on the sheet, so it gets
 * nothing rather than a Done that would skip the deploy. `deployInfo` is `deploy.prepare`'s answer.
 * Likewise a step whose main action is Merge PR (decision 44) gets nothing: merging needs its
 * "Are you sure?", which lives in the task's own step, and Done there would skip the merge.
 */
export function primaryAction(
  track: Track,
  task: { stepId: string; gate: "approval" | null; pr: PullRequest | null; deploy?: DeployRunView | null; wrapup?: { state: string } | null },
  deployInfo?: DeployInfo,
): PrimaryAction | null {
  const cleansUp = finishingArchives(track, task.stepId);
  if (task.gate === "approval") return { kind: "approve", label: "Approve", cleansUp };
  const step = humanStep(track, task, deployInfo);
  // While a deploy runs nothing may move the task, so its Deploy step offers no action.
  if (step) return step.done && !step.merge && (!step.deploy || step.done.primary) ? { kind: "complete-step", label: step.done.label, cleansUp } : null;
  const current = findStep(track, task.stepId);
  if (current && (current.id === BACKLOG.id || current.exit === "auto")) {
    const next = routeTarget(track, current, "done");
    if (next) return { kind: "advance", label: `Advance to ${next.name}`, stepId: next.id };
  }
  return null;
}

/** What moves a Backlog task on in one action, from Your move and from the Grid's task menu. */
export type BacklogAction = { kind: "start" | "advance"; label: string; step: Step };

/**
 * The step right after Backlog, as the Move sheet offers it: Start when it has work of its own (an agent or
 * a script step), else Advance (Done included), since a human step has nothing to start. Null for an archived task or an unknown track.
 */
export function backlogAction(track: Track | undefined, task: { stepId: string; archivedAt: string | null }): BacklogAction | null {
  if (!track || task.archivedAt || task.stepId !== BACKLOG.id) return null;
  const step = track.steps[1];
  if (!step) return null;
  return hasOwnWork(step) ? { kind: "start", label: `Start ${step.name}`, step } : { kind: "advance", label: `Advance to ${step.name}`, step };
}
