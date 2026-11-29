import { humanStep } from "./human-step.ts";
import type { PullRequest } from "./pull-request.ts";
import type { DeployRunView } from "./rpc.ts";
import { stepLabel, type Track } from "./tracks.ts";

/**
 * Where the Request changes form can send a task: today's routes only. A human step's changes step,
 * the approval gate's request changes (the task stays in its step), a plan's Keep planning, and the
 * gate's Reject to Backlog, which confirms in place.
 */
export type ChangeRoute =
  | { kind: "changes-step"; stepId: string; name: string; skipLabel: string | null; reopenPr: boolean }
  | { kind: "gate" }
  | { kind: "keep-planning" }
  | { kind: "reject" };

/** The form's destinations, Request changes first and Reject last; the first is the default. Empty: no form. */
export function changeRoutes(
  track: Track | undefined,
  task: { stepId: string; gate: string | null; pr: PullRequest | null; deploy?: DeployRunView | null; ball: { request?: { kind: "permission" | "plan" } } },
): ChangeRoute[] {
  const routes: ChangeRoute[] = [];
  const changes = track ? humanStep(track, task)?.requestChanges : null;
  if (changes) {
    routes.push({ kind: "changes-step", stepId: changes.changesStep, name: stepLabel(track, changes.changesStep), skipLabel: changes.skipLabel, reopenPr: changes.reopenPr });
  }
  if (task.gate === "approval") routes.push({ kind: "gate" });
  if (task.ball.request?.kind === "plan") routes.push({ kind: "keep-planning" });
  if (task.gate === "approval") routes.push({ kind: "reject" });
  return routes;
}
