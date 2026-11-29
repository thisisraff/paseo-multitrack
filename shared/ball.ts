import { scriptBallMessage } from "./script-report.ts";
import type { Question } from "./questions.ts";
import type { SuggestedFollowUp } from "./suggestions.ts";
import { BACKLOG, DONE } from "./tracks.ts";

// "Who has the ball": the universal state of a task, independent of its track's steps.
// Derived from the task's step and the latest known state of its agents.

// The enums below are `as const` arrays so the RPC and track schemas, the MCP tool and the
// outcome parser all derive from one list.

/** "permission" means waiting mid-turn on the developer; `BallAgent.wait` says on what. */
export const AGENT_STATES = ["working", "permission", "finished", "failed", "canceled", "archived"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const OUTCOME_KINDS = ["done", "issues", "question", "blocked"] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

export interface Outcome {
  kind: OutcomeKind;
  message: string;
  /** A `question` outcome's pending questions, listed one by one. Absent on older and marker reports. */
  questions?: Question[];
  /** Suggested follow-ups sent with the report (decision 67). Only on the way in: they're stored apart, and no view carries them. */
  suggestions?: SuggestedFollowUp[];
}

/** What a waiting agent waits on: an interactive question, a plan approval or a permission request. */
export const WAIT_KINDS = ["question", "plan", "permission"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

export interface AgentWait {
  kind: WaitKind;
  /** A plan approval's plan; recorded before waits had questions, the interactive question's text; else null. */
  message: string | null;
  /** The interactive question's questions, with their options; empty for other waits. */
  questions: Question[];
  /**
   * What answering the interactive question through Paseo needs: its request id and each question's
   * header, in the order of `questions`. Absent when they couldn't be read, and on waits recorded before.
   */
  prompt?: WaitPrompt | null;
  /**
   * What answering a plan approval or permission request through Paseo needs, and what it shows. Absent when
   * the request had no id, and on waits recorded before.
   */
  request?: WaitRequest | null;
}

export interface WaitPrompt {
  requestId: string;
  headers: string[];
}

export interface WaitRequest {
  requestId: string;
  /** The tool the agent asks to use, as Paseo names it. */
  tool: string | null;
  /** The request's text (the command, the file, the query, the URL, else its title) with its real lines and spacing, never its raw input. */
  summary: string | null;
  /** A cut request: `summary` is only the start of a permission request too long to hold, so it can't be allowed here. */
  cut?: true;
  /** The provider's own choices, shown in place of the default pair; empty when it offers none. */
  actions: RequestAction[];
}

export interface RequestAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
}

export const BALL_STATES = ["backlog", "working", "needs_me", "failed", "idle", "done"] as const;
export type BallState = (typeof BALL_STATES)[number];

export interface BallAgent {
  state: AgentState;
  stateAt: string;
  lastMessage: string | null;
  /** What the agent reported about its last turn, if anything. */
  outcome: Outcome | null;
  /** What it last reported in any turn: what you read, never what waits on you (decision 61). */
  report: Outcome | null;
  /** When `report` was made; a later turn moves `stateAt`, not this. */
  reportAt: string | null;
  /** Null when not waiting, or recorded before waits had a kind. */
  wait: AgentWait | null;
  /** The step it works (or last worked); null for an ad-hoc session. */
  stepId: string | null;
  /** A hook session's name ("QA"), else null (decision 49). */
  hook: string | null;
}

export interface Ball {
  state: BallState;
  reason: string;
  since: string | null;
  /** The agent's last words, e.g. the intro to its questions. */
  message: string | null;
  /** The pending questions, when the agent waits on you with a list of them. */
  questions: Question[];
  /**
   * How the pending questions can be answered from the tracker: a message to the asking agent's session
   * (a `question` outcome), Paseo's prompt response (an interactive prompt), or not at all.
   */
  replyTo: ReplyTo;
  /** The plan approval or permission request the tracker can answer, when the agent waits on one. */
  request?: BallRequest;
}

export type ReplyTo = "message" | "prompt" | null;

export type BallRequest = WaitRequest & { kind: "permission" | "plan" };

/** The run of a task's current visit to its Deploy step. */
export interface BallDeploy {
  kind: "deploy" | "check" | "action" | "project" | "script";
  /** The command as it runs: a script step's ball names it. */
  command?: string;
  state: "running" | "succeeded" | "failed" | "unknown" | "skip" | "proceed";
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  reason: string | null;
  outputTail: string | null;
}

/** Where the task's step list stands (Done's actions or a step's hooks); on Done, positions count the snapshot as 1. */
export interface BallWrapup {
  state: "running" | "done" | "failed" | "held" | "needs_you" | "stopped";
  position: number;
  total: number;
  name: string;
  kind: string;
  detail: string | null;
  inProject?: true;
  confirm?: true;
}

export interface BallInput<A extends BallAgent = BallAgent> {
  stepId: string;
  stepName: string;
  /** Whether the step has agent work (a prompt). Steps without it are human steps. */
  stepHasAgent: boolean;
  /** The step's work is done and waiting for the developer's approval. */
  awaitingApproval: boolean;
  agents: readonly A[];
  /** The step's list (Done's actions, or its hooks), if one started on this visit. */
  wrapup?: BallWrapup | null;
  /** The session of the wrap-up's agent action, when it has one. */
  wrapupAgent?: A | null;
  /** In a Deploy step: its current run, if one has started. */
  deploy?: BallDeploy | null;
  /** In a human step the task came back to from a trivial conflict resolution: the agent's summary. */
  conflictsResolved?: string | null;
  /** The outcomes other steps route into this one, as "<step id>:<kind>": a report routed here is what a human step is about. */
  routedHere?: readonly string[];
  /** In a merge step (FEAT-430): whether its merge is running now, and the task's PR. */
  mergeStep?: { running: boolean; prNumber: number | null };
}

export const OUTCOME_REASON: Record<OutcomeKind, string> = {
  done: "Step done, your turn",
  issues: "Agent reported issues",
  question: "Agent asked a question",
  blocked: "Agent is blocked",
};

export const WAIT_REASON: Record<WaitKind, string> = {
  question: OUTCOME_REASON.question,
  plan: "Agent wants plan approval",
  permission: "Agent needs permission",
};

/** The most recently active agent that isn't archived: the one a task's card opens, and whose state counts. */
export function newestLiveAgent<T extends { state: AgentState; stateAt: string }>(agents: readonly T[]): T | undefined {
  return newestLive(agents)[0];
}

function newestLive<T extends { state: AgentState; stateAt: string }>(agents: readonly T[]): T[] {
  return agents.filter((a) => a.state !== "archived").sort((a, b) => b.stateAt.localeCompare(a.stateAt));
}

export function deriveBall(input: BallInput): Ball {
  return taskBall(input).ball;
}

/**
 * The ball, the task's current session (the one the ball is with, else its newest live one: what Open session
 * opens) and the agent whose pending questions the ball carries, from one newest-first sort of the sessions.
 * Agents may come in any order; the sort is stable, so equal timestamps keep their input order.
 */
export function taskBall<A extends BallAgent>(input: BallInput<A>): { ball: Ball; current: A | undefined; asker: A | undefined; waiter: A | undefined } {
  const newest = newestLive(input.agents);
  const { asker: found, by, questions = [], ...ball } = ballOf(input, newest);
  const asker = questions.length ? found : undefined;
  // A waiting agent is answered through its prompt, which only a prompt recorded with its identity allows.
  const replyTo: ReplyTo = !asker ? null : asker.state !== "permission" ? "message" : asker.wait?.prompt ? "prompt" : null;
  // Likewise a plan approval or permission request, through Paseo's response to the request it recorded.
  const wait = found?.state === "permission" ? found.wait : null;
  const request: BallRequest | undefined = wait?.request && wait.kind !== "question" ? { kind: wait.kind, ...wait.request } : undefined;
  const waiter = request ? found : undefined;
  return { ball: { ...ball, questions, replyTo, ...(request ? { request } : {}) }, current: by ?? newest[0], asker, waiter };
}

/**
 * Questions default to none: only the branches that wait on questions set them, with the agent that asked.
 * `by` is the session the ball is with, when one is.
 */
type BallParts<A> = Omit<Ball, "questions" | "replyTo"> & { questions?: Question[]; asker?: A; by?: A };

function ballOf<A extends BallAgent>({ stepId, stepName, stepHasAgent, awaitingApproval, wrapup, wrapupAgent, deploy, conflictsResolved, mergeStep, routedHere = [] }: BallInput<A>, newest: readonly A[]): BallParts<A> {
  if (stepId === BACKLOG.id) return { state: "backlog", reason: "In backlog", since: null, message: null };
  if (stepId === DONE.id) return (wrapup && wrapupBall(wrapup, wrapupAgent ?? null, true)) ?? { state: "done", reason: "Done", since: null, message: null };
  // The step's hooks, while they run or wait: its own work hasn't started yet (FEAT-365).
  const hooks = wrapup && wrapupBall(wrapup, wrapupAgent ?? null, false);
  if (hooks) return hooks;
  const deployBall = deploy && deployRunBall(deploy, stepName);
  if (deployBall) return deployBall;
  // A merge step runs once, on a routed entry: one that isn't running (a move by hand, a restart mid-merge) waits for Run Merge.
  if (mergeStep) {
    if (mergeStep.running) return { state: "working", reason: mergeStep.prNumber === null ? "Merging the PR" : `Merging PR #${mergeStep.prNumber}`, since: null, message: null };
    return { state: "needs_me", reason: "Merge didn't run", since: null, message: null };
  }

  const latest = (state: AgentState) => newest.find((a) => a.state === state);

  const permission = latest("permission");
  if (permission) {
    const wait = permission.wait;
    return { state: "needs_me", reason: WAIT_REASON[wait?.kind ?? "permission"], since: permission.stateAt, message: wait?.message ?? null, questions: wait?.questions ?? [], asker: permission, by: permission };
  }

  const failed = latest("failed");
  if (failed) return { state: "failed", reason: "Agent failed", since: failed.stateAt, message: failed.lastMessage, by: failed };

  const working = latest("working");
  if (working) return { state: "working", reason: working.hook ? `${working.hook} agent working` : "Agent is working", since: working.stateAt, message: null, by: working };

  if (awaitingApproval) {
    // By when they reported: chatting with an agent afterwards doesn't make its report the newest.
    const reported = newest.filter((a) => a.report?.kind === "done").sort((a, b) => (b.reportAt ?? "").localeCompare(a.reportAt ?? ""))[0];
    return {
      state: "needs_me",
      reason: `${stepName} ready for approval`,
      since: reported?.reportAt ?? null,
      message: reported?.report?.message ?? null,
      by: reported,
    };
  }

  if (!stepHasAgent) {
    // Once its hook agent has reported, the step is yours; what it reported reads as the message, and
    // `issues` only changes how the ball reads. Only while that agent is the newest session: after a
    // move without automation it's an earlier visit's report.
    const own = newest[0]?.hook && newest[0].stepId === stepId ? newest[0] : undefined;
    const kind = own?.outcome?.kind;
    const reason = kind && kind !== "done" ? OUTCOME_REASON[kind] : `Ready for you: ${stepName}`;
    const questions = own?.outcome?.questions ?? [];
    // With a question list, no fallback to the agent's last words: they would usually repeat the questions.
    if (questions.length) return { state: "needs_me", reason, since: own!.stateAt, message: own!.outcome!.message || null, questions, asker: own };
    const since = own?.stateAt ?? null;
    // Without a hook of its own, the newest report routed in is what the step is about (QA's video and steps in
    // Tests & QA; a question or issues routed here, such as a risk judgment, says why the task is with you).
    const incoming = own ? undefined : newest.filter((a) => a.stepId && !a.hook && a.report && (a.report.kind === "done" || routedHere.includes(`${a.stepId}:${a.report.kind}`))).sort((a, b) => (b.reportAt ?? "").localeCompare(a.reportAt ?? ""))[0];
    const message = own ? own.report?.message || own.lastMessage : (incoming?.report?.message ?? null);
    if (kind && kind !== "done") return { state: "needs_me", reason, since, message };
    if (conflictsResolved != null) return { state: "needs_me", reason: "Ready to merge: conflicts resolved (trivial)", since, message: conflictsResolved };
    return { state: "needs_me", reason, since, message };
  }

  // An ad-hoc session that reported nothing (a chat, another plugin's helper) doesn't hide the step agent's
  // report: the newest run of the step, or a session that reported (even if a later chat made it stale), decides.
  const stopped = newest.find((a) => a.report || (a.stepId === stepId && !a.hook)) ?? newest[0];
  if (stopped) {
    const { outcome } = stopped;
    if (outcome?.questions?.length) {
      // No fallback to the agent's last words: they would usually repeat the questions.
      return { state: "needs_me", reason: OUTCOME_REASON[outcome.kind], since: stopped.stateAt, message: outcome.message || null, questions: outcome.questions, asker: stopped, by: stopped };
    }
    if (outcome) {
      return { state: "needs_me", reason: OUTCOME_REASON[outcome.kind], since: stopped.stateAt, message: outcome.message || stopped.lastMessage, by: stopped };
    }
    const reason = stopped.state === "canceled" ? "Agent was stopped" : "Agent finished, your turn";
    return { state: "needs_me", reason, since: stopped.stateAt, message: stopped.lastMessage, by: stopped };
  }

  return { state: "idle", reason: "No session started", since: null, message: null };
}

/**
 * A task while its step's list runs or waits. On Done a failed action keeps the done ball, which
 * views mark with a warning icon: it isn't under Needs you (decision 57), and a finished or stopped
 * list is plain Done. Elsewhere a failed or stopped hook is yours, and a finished list is the step's.
 */
function wrapupBall<A extends BallAgent>(wrapup: BallWrapup, agent: A | null, done: boolean): BallParts<A> | null {
  const { name } = wrapup;
  switch (wrapup.state) {
    case "running":
      if (agent?.state === "permission") {
        const wait = agent.wait;
        return { state: "needs_me", reason: `${name}: ${WAIT_REASON[wait?.kind ?? "permission"]}`, since: agent.stateAt, message: wait?.message ?? null, questions: wait?.questions ?? [], asker: agent };
      }
      return { state: "working", reason: done ? `Wrapping up · ${name} (${wrapup.position}/${wrapup.total})` : `${name} running (${wrapup.position}/${wrapup.total})`, since: null, message: null, ...(agent ? { by: agent } : {}) };
    case "held": {
      const archive = wrapup.kind === "archive-workspace" || wrapup.kind === "archive-sessions";
      // A script waiting for your click, or for the project's slot: "Deploy: waiting for you to run it".
      const waits = (wrapup.confirm || wrapup.inProject) && wrapup.detail;
      const reason = archive ? `Cleanup held: ${wrapup.detail ?? ""}` : waits ? `${name}: ${waits.charAt(0).toLowerCase()}${waits.slice(1)}` : `${name} held: ${wrapup.detail ?? ""}`;
      return { state: "needs_me", reason, since: null, message: null };
    }
    case "needs_you": {
      // Answered, from the tracker or the session: the wrap-up stays needs_you until the agent's turn ends.
      if (agent?.state === "working" || agent?.state === "permission") return wrapupBall({ ...wrapup, state: "running" }, agent, done);
      const reason = agent?.outcome ? OUTCOME_REASON[agent.outcome.kind] : (wrapup.detail ?? "Needs you");
      const questions = agent?.outcome?.questions ?? [];
      // As for a step agent: with a list, the last words would repeat the questions.
      const message = questions.length > 0 ? agent?.outcome?.message || null : (agent?.report?.message || agent?.lastMessage) ?? null;
      return { state: "needs_me", reason: `${name}: ${reason}`, since: agent?.stateAt ?? null, message, questions, asker: agent ?? undefined };
    }
    case "failed":
      if (!done) return { state: "needs_me", reason: `${name} failed: ${wrapup.detail ?? "unknown error"}`, since: null, message: null };
      return { state: "done", reason: `${name} failed`, since: null, message: null };
    case "stopped":
      return done ? null : { state: "needs_me", reason: `${name} stopped: ${wrapup.detail ?? "not run"}`, since: null, message: null };
    default:
      return null;
  }
}

/**
 * The step's own run, once it has started: a Deploy step's (null when the step is as before a run: a
 * check said deploy as usual), or a script step's (FEAT-390), whose reason was written when it ended
 * so a human step its failure was routed into reads it as it was.
 */
function deployRunBall(run: BallDeploy, stepName: string): BallParts<never> | null {
  const since = run.finishedAt ?? run.startedAt;
  if (run.kind === "script") {
    if (run.state === "running") return { state: "working", reason: `${stepName} running: ${run.command ?? ""}`, since: run.startedAt, message: null };
    return { state: "needs_me", reason: run.reason ?? `${stepName} finished`, since, message: run.exitCode !== null ? scriptBallMessage(run.command ?? "", run.exitCode, run.outputTail) : null };
  }
  if (run.state === "running") {
    const reason = run.kind === "check" ? "Checking whether this needs a deploy" : "Deploying";
    return { state: "working", reason, since: run.startedAt, message: null };
  }
  if (run.kind === "check") return null;
  if (run.state === "succeeded") return { state: "needs_me", reason: "Deployed · check it works", since, message: null };
  if (run.state === "failed") {
    const reason = run.exitCode === null ? "Deploy failed (couldn't start)" : `Deploy failed (exit ${run.exitCode})`;
    return { state: "needs_me", reason, since, message: run.outputTail || run.reason };
  }
  if (run.state === "unknown") return { state: "needs_me", reason: "Deploy result unknown", since, message: run.reason };
  return null;
}

/** Whether a task is under Needs you: the ball is in your court (needs you, or failed). An archived task waits on nobody. */
export function waitsOnYou(task: { archivedAt: string | null; ball: { state: BallState } }): boolean {
  return !task.archivedAt && (task.ball.state === "needs_me" || task.ball.state === "failed");
}

/** The ball a park was made for (a parked item). The park holds only while it is still the task's ball. */
export interface Park {
  state: BallState;
  reason: string;
  since: string | null;
}

/** Whether a park still holds: any change of the ball's state, reason or since lifts it. */
export function isParked(park: Park | null, ball: Park): boolean {
  return !!park && park.state === ball.state && park.reason === ball.reason && park.since === ball.since;
}

/** A Needs you item that isn't parked: what the sidebar counts and lists. */
export function needsYouNow(task: { archivedAt: string | null; ball: { state: BallState }; parked: boolean }): boolean {
  return waitsOnYou(task) && !task.parked;
}

/** Inbox ordering: what needs you first, then what broke, then what's running, then what's untouched. */
export const INBOX_GROUPS: readonly { state: BallState; title: string }[] = [
  { state: "needs_me", title: "Needs me" },
  { state: "failed", title: "Failed" },
  { state: "working", title: "Agent working" },
  { state: "idle", title: "Not started" },
];
