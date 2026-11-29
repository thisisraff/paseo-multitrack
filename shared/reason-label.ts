import { OUTCOME_REASON, WAIT_REASON, type Ball, type BallDeploy, type BallWrapup } from "./ball.ts";
import { DONE, stepLabel, findStep, isHumanStep, type Track } from "./tracks.ts";

export interface ReasonInput {
  ball: Pick<Ball, "state" | "reason" | "questions">;
  stepId: string;
  gate: string | null;
  wrapup: Pick<BallWrapup, "state" | "name" | "kind" | "confirm"> | null;
  deploy: Pick<BallDeploy, "state"> | null;
}

/**
 * The short label of why a task waits on you ("Approval", "Question", "Tests & QA"), for the
 * Needs you rows; the full reason stays on the task's status line. Null when the ball isn't yours.
 * It reads the reason sentences through the constants `ball.ts` builds them from, so they can't drift apart.
 */
export function reasonLabel(task: ReasonInput, track: Track | undefined): string | null {
  const { ball, wrapup, deploy } = task;
  if (ball.state !== "needs_me" && ball.state !== "failed") return null;
  // Done's list decides while it has one; another step's hooks only while they haven't finished.
  if (wrapup && (task.stepId === DONE.id || wrapup.state !== "done")) {
    if (wrapup.state === "held") return wrapup.kind === "archive-workspace" || wrapup.kind === "archive-sessions" ? "Cleanup" : wrapup.confirm ? wrapup.name : "Held";
    if (wrapup.state === "failed") return "Failed";
    // A hook agent's reason is "<hook>: <reason>".
    const prefix = `${wrapup.name}: `;
    const reason = ball.reason.startsWith(prefix) ? ball.reason.slice(prefix.length) : ball.reason;
    return waitLabel(reason, ball.questions.length > 0) ?? "Your turn";
  }
  if (ball.state === "failed" || deploy?.state === "failed") return "Failed";
  if (deploy?.state === "unknown") return stepLabel(track, task.stepId);
  // Before the gate: an agent at an approval gate can wait on you again, and that wait is what the ball says.
  const wait = waitLabel(ball.reason, ball.questions.length > 0);
  if (wait) return wait;
  if (task.gate === "approval") return "Approval";
  const step = track && findStep(track, task.stepId);
  if (step && isHumanStep(step)) return step.name;
  return "Your turn";
}

export function waitLabel(reason: string, questions: boolean): string | null {
  if (reason === WAIT_REASON.plan) return "Plan";
  if (reason === WAIT_REASON.permission) return "Permission";
  if (questions || reason === OUTCOME_REASON.question) return "Question";
  if (reason === OUTCOME_REASON.blocked) return "Blocked";
  if (reason === OUTCOME_REASON.issues) return "Issues";
  return null;
}
