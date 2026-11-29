import type { AgentState, BallRequest, BallState, ReplyTo } from "./ball.ts";
import { humanStep, type DeployInfo } from "./human-step.ts";
import { backlogAction } from "./primary-action.ts";
import type { PullRequest } from "./pull-request.ts";
import type { Question } from "./questions.ts";
import type { DeployRunView, WrapupView } from "./rpc.ts";
import { DONE, findStep, isAgentStep, isMergeStep, isScriptStep, type Track } from "./tracks.ts";

/** What Your move is about: one per task at a time, in priority order. */
export type MoveKind =
  | "archived"
  | "questions"
  | "permission"
  | "plan"
  | "wait-elsewhere"
  | "approval"
  /** A human step: merge, done, deploy (humanStep). */
  | "step"
  | "wrapup"
  /** A script step once its hooks have finished (FEAT-390): Stop while it runs, else Run or Retry. */
  | "script"
  /** A merge step whose merge didn't run (a move by hand, a restart): Run Merge, which you confirm. */
  | "merge"
  | "start-agent"
  /** A Backlog task whose track is known: Start or Advance (backlogAction). */
  | "backlog"
  | "working"
  | "delivered"
  | "idle";

export interface YourMove {
  kind: MoveKind;
  /** The one sentence under the status line; null where the status line says it all. */
  headline: string | null;
  /** The session to answer in, for a wait the tracker can't answer: its row is marked as needing you. */
  waitingAgentId: string | null;
}

export interface YourMoveInput {
  track: Track | undefined;
  task: {
    stepId: string;
    gate: string | null;
    archivedAt: string | null;
    workspaceId: string | null;
    currentAgentId: string | null;
    pr: PullRequest | null;
    /** PR conflicts: the base GitHub says the PR conflicts with. */
    prConflictsWith?: string | null;
    deploy: DeployRunView | null;
    wrapup: WrapupView | null;
    ball: { state: BallState; reason: string; questions: readonly Question[]; replyTo: ReplyTo; request?: BallRequest };
  };
  /** The task's sessions; `label` is how the session list names them ("Build", "QA"). */
  agents: readonly { agentId: string; stepId: string | null; state: AgentState; label: string }[];
  deployInfo?: DeployInfo;
  /** The newest timeline event's summary. */
  latestEvent: string | null;
  /** Whether starting the step's agent can be the move. TaskPanelPage, which both the Task panel and the board's pane render, always offers it. */
  offerStart: boolean;
}

/** The one place that decides what Your move is about and says it in a sentence. Both hosts render it as is. */
export function yourMove({ track, task, agents, deployInfo, latestEvent, offerStart }: YourMoveInput): YourMove {
  const move = (kind: MoveKind, headline: string | null, waitingAgentId: string | null = null): YourMove => ({ kind, headline, waitingAgentId });
  const { ball } = task;
  const current = track ? findStep(track, task.stepId) : undefined;
  const name = current?.name ?? "this step";
  const count = (n: number) => `${n} question${n === 1 ? "" : "s"}`;

  if (task.archivedAt) return move("archived", "Archived: off the board, and nothing runs until you unarchive it.");
  if (ball.questions.length > 0 && ball.replyTo) return move("questions", `Answer ${ball.questions.length === 1 ? "the question" : `the ${count(ball.questions.length)}`} to continue.`);
  if (ball.request?.kind === "permission") return move("permission", ball.request.tool ? `The agent asks to use ${ball.request.tool}.` : "The agent asks for permission.");
  if (ball.request?.kind === "plan") return move("plan", "The plan is ready: approve it, or keep planning.");

  const step = track ? humanStep(track, task, deployInfo) : null;
  const inDone = task.stepId === DONE.id;

  // The step's list (Done's actions, or another step's hooks) comes before the step's own work, which waits for it.
  const wrapup = task.wrapup;
  if (wrapup?.state === "held" && wrapup.confirm) return move("wrapup", `${wrapup.name} is waiting for you to run it.`);
  if (wrapup?.state === "held" && wrapup.inProject) return move("wrapup", `${wrapup.detail ?? wrapup.name}.`);
  if (wrapup?.state === "held") return move("wrapup", `Wrap-up is held: ${wrapup.detail ?? wrapup.name}.`);
  if (wrapup?.state === "failed") return move("wrapup", `${wrapup.name} failed: retry it, or skip this ${inDone ? "action" : "hook"}.`);
  if (wrapup?.state === "needs_you") {
    const session = agents.find((a) => a.agentId === wrapup.agentId);
    return move("wrapup", `${session?.label ?? wrapup.name} is waiting on you: answer it in its session.`, wrapup.agentId);
  }
  if (wrapup?.state === "stopped") return move("wrapup", `${inDone ? "Wrap-up" : "Hooks"} stopped before ${wrapup.name}.`);
  // A script running in the main checkout holds the task: its Stop is the only move.
  if (wrapup?.state === "running" && wrapup.inProject) return move("wrapup", ball.reason);

  // A script step's own run, once its hooks have finished: its failure is yours to retry, not a session's wait.
  if (current && isScriptStep(current) && (!wrapup || wrapup.state === "done")) {
    const run = task.deploy?.kind === "script" ? task.deploy : null;
    if (run?.state === "running") return move("script", `Running \`${run.command}\`.`);
    return move("script", run ? "Retry it, or move the task on." : `Nothing has run in ${name}.`);
  }

  // A merge step's merge is the tracker's: no session waits on you there, whatever the ball's state.
  if (current && isMergeStep(current)) return ball.state === "working" ? move("working", ball.reason) : move("merge", "Run Merge, or move the task on.");

  const waiter = agents.find((a) => a.state === "permission") ?? agents.find((a) => a.agentId === task.currentAgentId);
  const unanswerable = ball.questions.length > 0 || (ball.state === "needs_me" && task.gate === null && !step && !inDone);
  if (unanswerable && waiter) return move("wait-elsewhere", `${waiter.label} is waiting on you: answer it in its session.`, waiter.agentId);
  if (unanswerable) return move("wait-elsewhere", "An agent is waiting on you: answer it in its session.");

  if (task.gate === "approval") return move("approval", `Approve ${name}, or request changes.`);
  // The step's hooks run first: only Request changes or a move by hand goes on meanwhile.
  if (step && wrapup?.state === "running") return move("step", ball.reason);
  if (step) return move("step", stepHeadline(step, name, task.deploy, !!deployInfo));

  // A PR closed without merging ended the task (on a track that merges on its own): nothing was delivered.
  const delivered = task.pr?.state === "closed" ? `PR #${task.pr.number} closed without merging.` : "Delivered.";
  if (inDone && task.workspaceId !== null && wrapup?.state !== "running") return move("wrapup", `${delivered} The workspace is kept.`);

  const running = agents.some((a) => a.stepId === task.stepId && (a.state === "working" || a.state === "permission"));
  if (offerStart && current && isAgentStep(current) && !running && ball.state !== "needs_me" && ball.state !== "working") return move("start-agent", `Nothing is running in ${name}.`);
  if (ball.state === "working") return move("working", latestEvent ?? ball.reason);
  if (inDone) return move("delivered", delivered);
  if (ball.state === "backlog") {
    const action = backlogAction(track, task);
    return move(action ? "backlog" : "idle", action?.kind === "start" ? "In Backlog: nothing runs until you start it." : "In Backlog: nothing runs until it moves.");
  }
  return move("idle", ball.state === "failed" ? null : "Nothing needs you right now.");
}

/** The moves a session is behind: it asked, or it's the one working. The rest are the task's own (your step, a script, Done, Backlog). */
const SESSION_MOVES: readonly MoveKind[] = ["questions", "permission", "plan", "wait-elsewhere", "approval"];

/**
 * The session behind Your move's status, which the status line names and its Open opens: the session a wait
 * is in, the one that asked or failed, or the one working. Null when the status is the task's own, a hook's
 * script holding the task as working included.
 */
export function statusSession(
  move: YourMove,
  { task, agents }: { task: Pick<YourMoveInput["task"], "currentAgentId" | "wrapup"> & { ball: { state: BallState } }; agents: readonly { agentId: string; state: AgentState }[] },
): string | null {
  if (move.waitingAgentId) return move.waitingAgentId;
  // The ball names its session: the newest working one, or none while a hook's script holds the task.
  const current = agents.find((a) => a.agentId === task.currentAgentId);
  // While a hook's script runs, currentAgentId falls back to the newest live session, which the ball isn't with.
  const hookScript = task.wrapup?.state === "running" && task.wrapup.agentId !== current?.agentId;
  if (move.kind === "working") return current && !hookScript && (current.state === "working" || current.state === "permission") ? current.agentId : null;
  if (!SESSION_MOVES.includes(move.kind) && task.ball.state !== "failed") return null;
  // A hook agent that asked is the session to open, whichever session moved last.
  if (task.wrapup?.state === "needs_you" && task.wrapup.agentId) return task.wrapup.agentId;
  return (agents.find((a) => a.state === "permission") ?? current)?.agentId ?? null;
}

function stepHeadline(step: NonNullable<ReturnType<typeof humanStep>>, name: string, run: DeployRunView | null, deployKnown: boolean): string {
  const deploy = step.deploy;
  if (deploy) {
    switch (deploy.status) {
      case "running":
        return "Deploying.";
      case "checking":
        return "Checking whether this needs a deploy.";
      case "failed":
        return run?.exitCode != null ? `The deploy stopped with exit ${run.exitCode}.` : "The deploy couldn't start.";
      case "unknown":
        return "The deploy's result is unknown.";
      case "succeeded":
        return "Deployed: check it works, then finish Deploy.";
      case "manual":
        // humanStep counts an unanswered lookup as manual, but it may still turn up a recipe.
        return deployKnown ? "Ship it yourself, then finish Deploy." : "Deploy to move on.";
      default:
        return "Deploy to move on.";
    }
  }
  if (step.rebase) return `PR #${step.rebase.prNumber} conflicts with ${step.rebase.base}: rebase it first.`;
  if (step.merge) return `PR #${step.merge.prNumber} is open: merge it to move on.`;
  if (step.done?.primary) return `PR merged: finish ${name}.`;
  return `${name} is yours: finish it, or request changes.`;
}
