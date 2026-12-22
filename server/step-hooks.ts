import { BUILTIN_ACTION_KINDS, WORKSPACE_ARCHIVED_IN_PASEO, actionName, doneActionsOf, hookActions, hookNext, type DoneAction } from "../shared/done-actions.ts";
import { DONE, stepLabel, findStep, type Step, type PromptedStep, type PromptedTrack, type Track, type TrackSource } from "../shared/tracks.ts";
import { agentLevels } from "./agent-choice.ts";
import type { TaskView } from "../shared/rpc.ts";
import type { PullRequest } from "../shared/pull-request.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import { errorMessage } from "../shared/errors.ts";
import { renderScript } from "../shared/prompt-placeholders.ts";
import type { Commands } from "../shared/qa.ts";
import type { NeededValues } from "./project-values.ts";
import { capped, tail, type CommandRuns, type FinishedRun } from "./command-runs.ts";
import { deployEnv } from "./deploys.ts";
import type { SessionLauncher } from "./session-launcher.ts";
import { ProjectSlotTakenError, type DeployRecord, type EntryWork, type Store, type TaskAgentRecord, type WrapupRecord } from "./store.ts";
import { endedTurn, type AgentGateway, type TurnOutcome, type WorktreeState } from "./workflow.ts";

/** What the hooks need from Workflow, which knows prompts, workspaces and what a step's own work is. */
export interface StepWork {
  /** A Done agent action's prompt, rendered like a step's. `next`: what its done lets go ahead. */
  promptFor(task: TaskView, track: Track, step: Step, session: { name: string; prompt: string }, next: string): Promise<string>;
  /** Starts a step hook's agent, creating the task's workspace when it has none, as the step's agent would. */
  startHook(gateway: AgentGateway, taskId: string, step: PromptedStep, action: Extract<DoneAction, { kind: "agent" }>, next: string): Promise<{ agentId: string }>;
  /**
   * The step's own work once its list has finished: called exactly once per entry, never inside the
   * task's chain (it may route, which enters the next step). `deferred`: nobody waits for the answer,
   * so a failure is only a note; otherwise it throws as a start without hooks does.
   */
  ownWork(gateway: AgentGateway, taskId: string, work: EntryWork, deferred: boolean): Promise<OwnWorkResult>;
  /** Creates and binds the task's workspace, as the step's agent would: for a script hook on a task without one. */
  createWorkspace(gateway: AgentGateway, taskId: string): Promise<void>;
  /**
   * The project values a template needs, `{port}` filled for this session. `inProject`: from the main
   * checkout's project file only, for a script that runs there.
   */
  values(task: TaskView, template: string, inProject: boolean): Promise<NeededValues>;
}

/** The step's agent, when its own work started one. */
export type OwnWorkResult = { agentId: string; workspaceId: string } | null;

/** What entering a step did: its hooks are still running (or wait on you), or its own work ran. */
export type EntryResult = { waiting: true } | { waiting: false; started: OwnWorkResult };

/**
 * How one action ended, as the list sees it (ADR 0003). `running`: an agent or a command whose
 * result comes later. `summary` goes on the timeline.
 */
type ActionResult =
  | { kind: "done" }
  | { kind: "skipped" }
  | { kind: "running"; agentId?: string; runId?: string }
  | { kind: "held" | "failed" | "needs_you"; detail: string; summary: string };

/** What one pass through the list may reuse: the worktree as the snapshot just read it, and a forced archive. */
interface Pass {
  read: WorktreeState | null;
  force: boolean;
  /** You confirmed the first action's command (Run): a `confirm: true` script runs. */
  confirmed?: boolean;
}

export type DoneActionOp = "resume" | "retry" | "skip" | "force" | "stop" | "run";

/** What a `confirm: true` script waits on. */
export const WAITING_FOR_YOU = "Waiting for you to run it";

const NOT_RUN = "Not run: moved with Done's actions off";
const NOTHING: EntryResult = { waiting: false, started: null };

/**
 * One ordered runner for every step's `before` hooks (FEAT-365): each entry runs its step's list
 * in order, stopping at the first hook that isn't done, and the step's own work (its agent, a deploy
 * check) waits until the list has finished. Done is the same list, after the snapshot of where the
 * work ended up, with built-ins of its own (decision 57). Each task's operations run one after
 * another, and every step re-reads the task's wrap-up after each await: a task that left the step,
 * or started another list, is never written to by an old one.
 */
export class StepHooks {
  private readonly store: Store;
  private readonly tracks: TrackSource<PromptedTrack>;
  readonly runs: CommandRuns;
  readonly sessions: SessionLauncher;
  /** Each task's operations, chained. A task is in here while one runs. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Tasks whose workspace an archive here is archiving right now: Paseo's echo isn't an archive by hand. */
  private readonly archiving = new Set<string>();
  /** The head GitHub confirmed for each task's merged PR, keyed `task#number`: a merged PR's head never moves, so rechecks don't ask again. */
  private readonly mergedHeads = new Map<string, string>();
  private readonly work: StepWork;

  constructor(store: Store, tracks: TrackSource<PromptedTrack>, runs: CommandRuns, sessions: SessionLauncher, work: StepWork) {
    this.store = store;
    this.tracks = tracks;
    this.runs = runs;
    this.sessions = sessions;
    this.work = work;
  }

  /**
   * The task just entered its step. With `run` off (a move without automation) nothing runs, and
   * nothing offers to later, except on Done (below). A step without hooks does its own work straight
   * away, so a failure throws as it always has; otherwise the work waits with the list.
   */
  async entered(gateway: AgentGateway, taskId: string, { run, work = {} }: { run: boolean; work?: EntryWork }): Promise<EntryResult> {
    const task = this.store.getTask(taskId);
    if (task.stepId === DONE.id) {
      await this.enteredDone(gateway, taskId, run);
      return NOTHING;
    }
    if (!run) return NOTHING;
    const step = this.stepOf(task);
    const actions = step ? hookActions(step) : [];
    if (!actions.length) return { waiting: false, started: await this.work.ownWork(gateway, taskId, work, false) };
    let wrapupId: string | null = null;
    await this.serial(taskId, async () => {
      wrapupId = this.store.beginWrapup(taskId, actions, { state: "running" }, work).id;
      await this.advance(gateway, taskId, wrapupId, { read: null, force: false });
    });
    return this.finish(gateway, taskId, wrapupId!, false);
  }

  /**
   * Hands the entry's own work over once its list has finished, outside the task's chain: the work
   * may route, which enters the next step and its list. `takePending` makes sure it runs once.
   */
  private async finish(gateway: AgentGateway, taskId: string, wrapupId: string | null, deferred = true): Promise<EntryResult> {
    const current = wrapupId ? this.store.currentWrapup(taskId) : null;
    if (!current || current.id !== wrapupId || current.state !== "done") return { waiting: true };
    const work = this.store.takePending(current.id);
    if (!work) return NOTHING;
    if (!deferred) return { waiting: false, started: await this.work.ownWork(gateway, taskId, work, false) };
    try {
      return { waiting: false, started: await this.work.ownWork(gateway, taskId, work, true) };
    } catch {
      // Deferred work leaves its own note: nobody is waiting for the answer.
      return NOTHING;
    }
  }

  /** The current list's id, for `finish` after the chain. */
  private currentId(taskId: string): string | null {
    return this.store.hasTask(taskId) ? (this.store.currentWrapup(taskId)?.id ?? null) : null;
  }

  /**
   * Done: the snapshot, then the track's list. With `run` off the list is recorded as not run, so
   * "Run remaining actions" can run it later. Never throws: the move already happened.
   */
  private enteredDone(gateway: AgentGateway, taskId: string, run: boolean): Promise<void> {
    return this.serial(taskId, async () => {
      try {
        const read = await this.snapshot(gateway, taskId);
        const task = this.store.getTask(taskId);
        if (task.stepId !== DONE.id) return;
        const actions = this.listFor(task);
        if (actions.length === 0) return;
        if (!run) {
          this.store.beginWrapup(taskId, actions, { state: "stopped", detail: NOT_RUN, summary: "Done's actions not run: moved with them off" });
          return;
        }
        const wrapup = this.store.beginWrapup(taskId, actions, { state: "running" });
        await this.advance(gateway, taskId, wrapup.id, { read, force: false });
      } catch (err) {
        this.store.note(taskId, "automation", `Couldn't finish up after Done: ${errorMessage(err)}`);
      }
    });
  }

  /**
   * Before every step change and a delete: the running hook stops, and the rest of the list is
   * dropped (the move clears the task's wrap-up), with the feedback on its way in. Never refuses.
   */
  async leaving(gateway: AgentGateway, taskId: string): Promise<void> {
    const wrapup = this.store.currentWrapup(taskId);
    if (!wrapup) return;
    const step = this.stepName(this.store.getTask(taskId));
    if (wrapup.pending?.rework) this.store.note(taskId, "automation", `Feedback dropped: the task left ${step} before its hooks finished`);
    const action = wrapup.actions[wrapup.position];
    if ((wrapup.state !== "running" && wrapup.state !== "needs_you") || !action) return;
    // A waiting agent you've answered is running again.
    const agent = wrapup.agentId ? this.store.agent(wrapup.agentId) : null;
    if (agent && (agent.state === "working" || agent.state === "permission")) {
      const failure = await gateway.stop(agent.agentId).then(() => null, (err: unknown) => errorMessage(err));
      if (failure) {
        this.store.note(taskId, "wrapup", `Couldn't stop the ${actionName(action)} agent: ${failure}; stop it in its session`);
      } else {
        // Recorded as stopped, so it doesn't hold the next step's ball until its canceled turn arrives.
        this.store.setAgentState(agent.agentId, "canceled");
        this.store.note(taskId, "wrapup", `${actionName(action)} stopped: the task left ${step}`);
      }
    }
    if (wrapup.runId) this.stopRun(wrapup.runId, action, step);
  }

  /** Kills a command action's run because its task left the step. */
  private stopRun(runId: string, action: DoneAction, step: string): void {
    const run = this.store.deployRun(runId);
    if (run?.state !== "running") return;
    const output = this.runs.kill(run);
    const reason = `Stopped: the task left ${step}`;
    this.store.finishDeploy(run.id, { state: "unknown", reason, outputTail: tail(output), summary: `${actionName(action)} stopped: the task left ${step}`, detail: capped(output) });
    this.runs.discard(run);
  }

  /**
   * An agent's turn ended. A hook agent's session carries its list on with `done`, waits on you with
   * anything else, and fails with a failed or stopped turn. Returns whether it was one, so Workflow
   * doesn't route it like a step's agent.
   */
  async agentTurnEnded(gateway: AgentGateway, agent: TaskAgentRecord, ended: TurnOutcome): Promise<boolean> {
    if (agent.role !== "hook") return false;
    // Nothing carries an archived task's list on; its actions wait for unarchive.
    if (this.store.getTask(agent.taskId).archivedAt) return true;
    let wrapupId: string | null = null;
    await this.serial(agent.taskId, async () => {
      // Looked up in turn: the start that records the session on the wrap-up may still be finishing.
      const wrapup = this.store.wrapupForAgent(agent.agentId);
      if (!wrapup) return;
      wrapupId = wrapup.id;
      await this.applyAgent(gateway, wrapup, this.store.agent(agent.agentId) ?? agent, ended);
    });
    await this.finish(gateway, agent.taskId, wrapupId);
    return true;
  }

  /** What the agent action's session says about its action. Only a running or waiting action listens. */
  private async applyAgent(gateway: AgentGateway, wrapup: WrapupRecord, agent: TaskAgentRecord, ended: TurnOutcome): Promise<void> {
    const action = wrapup.actions[wrapup.position];
    if (!action || (wrapup.state !== "running" && wrapup.state !== "needs_you")) return;
    const name = actionName(action);
    if (ended.kind !== "completed") {
      // A waiting action's session failing later changes nothing: it still waits on you.
      if (wrapup.state !== "running") return;
      const detail = ended.kind === "failed" ? `the agent failed: ${ended.error.message}` : "the agent was stopped";
      this.store.updateWrapup(wrapup.id, { state: "failed", detail }, `${name} failed: ${detail}`);
      return;
    }
    if (agent.outcome?.kind === "done") {
      this.store.advanceWrapup(wrapup.id, "done");
      await this.advance(gateway, agent.taskId, wrapup.id, { read: null, force: false });
      return;
    }
    const detail = agent.outcome ? `the agent reported ${agent.outcome.kind}` : "the agent finished without reporting an outcome";
    if (wrapup.state === "needs_you" && wrapup.detail === detail) return;
    this.store.updateWrapup(wrapup.id, { state: "needs_you", detail }, `${name} needs you: ${detail}`);
  }

  /**
   * Records the result of every command action that has finished, stopping those past their time
   * limit. Needs no Paseo: `applyFinishedRuns` carries the lists on.
   */
  collectRuns(): void {
    for (const finished of this.runs.collect(["action", "project"])) {
      const wrapup = this.store.wrapupForRun(finished.run.id);
      const action = wrapup?.actions[wrapup.position];
      this.store.finishDeploy(finished.run.id, { ...commandResult(finished, action ? actionName(action) : "Command"), outputTail: tail(finished.output), detail: capped(finished.output) });
      this.runs.discard(finished.run);
    }
  }

  /** Carries on each list whose running command has a recorded result: exit 0 is done, anything else failed. */
  async applyFinishedRuns(gateway: AgentGateway): Promise<void> {
    for (const taskId of this.store.openWrapupTaskIds()) {
      const wrapup = this.store.currentWrapup(taskId);
      const run = wrapup?.state === "running" && wrapup.runId ? this.store.deployRun(wrapup.runId) : null;
      if (!wrapup || !run || run.state === "running") continue;
      await this.applyRun(gateway, taskId, wrapup, run);
      await this.finish(gateway, taskId, wrapup.id);
    }
    // A finished run frees its project's slot: the scripts waiting for it try again.
    for (const taskId of this.store.openWrapupTaskIds()) {
      const wrapup = this.store.currentWrapup(taskId);
      const action = wrapup?.actions[wrapup.position];
      // A confirm script waits for you, not for the slot: Run checks the slot itself.
      if (wrapup?.state !== "held" || action?.kind !== "command" || !action.inProject || action.confirm || this.store.getTask(taskId).archivedAt) continue;
      await this.serial(taskId, () => this.rerunHeld(gateway, taskId)).catch(() => undefined);
      await this.finish(gateway, taskId, wrapup.id);
    }
  }

  private async applyRun(gateway: AgentGateway, taskId: string, wrapup: WrapupRecord, run: NonNullable<ReturnType<Store["deployRun"]>>): Promise<void> {
    await this.serial(taskId, async () => {
      const current = this.store.currentWrapup(taskId);
      if (current?.id !== wrapup.id || current.runId !== run.id || current.state !== "running") return;
      if (run.state === "succeeded") {
        this.store.advanceWrapup(wrapup.id, "done");
        await this.advance(gateway, taskId, wrapup.id, { read: null, force: false });
      } else {
        this.store.updateWrapup(wrapup.id, { state: "failed", detail: failedBecause(run) });
      }
    }).catch(() => undefined);
  }

  /**
   * The buttons on a task's list: Run remaining actions, Retry, Skip, and on Done Clean up anyway.
   * Retry on a hook agent waiting on you stops its session and starts the hook again.
   */
  async act(gateway: AgentGateway, taskId: string, op: DoneActionOp): Promise<void> {
    this.store.assertNotArchived(taskId);
    const wrapup = this.requireWrapup(taskId);
    const action = wrapup.actions[wrapup.position];
    const done = this.store.getTask(taskId).stepId === DONE.id;
    const allowed: Record<DoneActionOp, boolean> = {
      resume: wrapup.state === "stopped",
      retry: wrapup.state === "failed" || (wrapup.state === "needs_you" && action?.kind === "agent"),
      skip: wrapup.state === "held" || wrapup.state === "failed" || wrapup.state === "needs_you",
      force: done && wrapup.state === "held" && (action?.kind === "archive-workspace" || action?.kind === "archive-sessions"),
      stop: wrapup.state === "running" && action?.kind === "command" && !!action.inProject && !!wrapup.runId,
      run: wrapup.state === "held" && action?.kind === "command" && !!action.confirm,
    };
    if (!allowed[op] || !action) throw new Error(refusal(op, done));
    await this.serial(taskId, async () => {
      const unchanged = () => {
        const current = this.store.currentWrapup(taskId);
        return current?.id === wrapup.id && current.state === wrapup.state && current.position === wrapup.position;
      };
      // Someone else's click got there first.
      if (!unchanged()) return;
      if (op === "stop") {
        const run = wrapup.runId ? this.store.deployRun(wrapup.runId) : null;
        if (run?.state !== "running") return;
        const output = this.runs.kill(run);
        const reason = "Stopped by you";
        this.store.finishDeploy(run.id, { state: "unknown", reason, outputTail: tail(output), summary: `${actionName(action)} stopped by you · result unknown`, detail: capped(output) });
        this.runs.discard(run);
        this.store.updateWrapup(wrapup.id, { state: "failed", detail: failedBecause({ ...run, state: "unknown", exitCode: null, reason }) });
        return;
      }
      if (op === "skip") {
        const stopFailed = await this.stopSkippedAgent(gateway, wrapup.agentId, action);
        // The task left Done during the stop (leaving() doesn't wait for it): the list is no longer its own.
        if (!unchanged()) return;
        if (stopFailed) this.store.note(taskId, "wrapup", `Couldn't stop the ${actionName(action)} agent: its session may still be waiting`);
        this.store.advanceWrapup(wrapup.id, "skipped", `Skipped: ${actionName(action)}`);
      } else if (op === "retry" && wrapup.state === "needs_you") {
        const stopFailed = await this.stopSkippedAgent(gateway, wrapup.agentId, action, { evenIdle: true });
        if (!unchanged()) return;
        if (stopFailed) this.store.note(taskId, "wrapup", `Couldn't stop the ${actionName(action)} agent: its session may still be waiting`);
        this.store.updateWrapup(wrapup.id, { state: "running", detail: null, agentId: null });
      } else if (op !== "force") {
        this.store.updateWrapup(wrapup.id, { state: "running", detail: null });
      }
      await this.advance(gateway, taskId, wrapup.id, { read: null, force: op === "force", confirmed: op === "run" });
    });
    await this.finish(gateway, taskId, wrapup.id);
  }

  /**
   * Skip leaves nothing blocked unseen: a waiting or working agent is stopped, and recorded as stopped so it doesn't
   * hold a following cleanup until its canceled turn arrives. Returns whether the stop failed.
   */
  private async stopSkippedAgent(gateway: AgentGateway, agentId: string | null, action: DoneAction, opts: { evenIdle?: boolean } = {}): Promise<boolean> {
    const agent = agentId ? this.store.agent(agentId) : null;
    if (!agent) return false;
    // Retry replaces a session that waits on you: one that's finished is recorded as stopped, so its report no longer counts.
    if (agent.state !== "working" && agent.state !== "permission") {
      if (opts.evenIdle && agent.state === "finished") this.store.setAgentState(agent.agentId, "canceled", { summary: `Stopped the ${actionName(action)} agent` });
      return false;
    }
    const stopped = await gateway.stop(agent.agentId).then(() => true, () => false);
    if (stopped) this.store.setAgentState(agent.agentId, "canceled", { summary: `Stopped the ${actionName(action)} agent` });
    return !stopped;
  }

  /**
   * "Clean up now" on a Done task that still has its workspace: the archive on its own, with the
   * same checks. A task without a snapshot (it reached Done before snapshots existed) gets one
   * first, so reopening it can find its branch.
   */
  async cleanUpNow(gateway: AgentGateway, taskId: string): Promise<void> {
    this.store.assertNotArchived(taskId);
    if (this.store.getTask(taskId).stepId !== DONE.id) throw new Error("Only Done tasks are cleaned up.");
    // A new list would drop the current one's session or process without stopping it.
    if (this.followsSession(this.store.currentWrapup(taskId))) throw new Error("A Done action is still running, so clean up once it's finished.");
    await this.serial(taskId, async () => {
      const task = this.store.getTask(taskId);
      if (task.stepId !== DONE.id || !task.workspaceId || this.followsSession(this.store.currentWrapup(taskId))) return;
      const read = this.store.latestSnapshot(taskId) ? null : await this.snapshot(gateway, taskId);
      const archive: DoneAction = { kind: this.inWorktree(this.store.getTask(taskId)) ? "archive-workspace" : "archive-sessions" };
      const wrapup = this.store.beginWrapup(taskId, [archive], { state: "running" });
      await this.advance(gateway, taskId, wrapup.id, { read, force: false });
    });
  }

  /** Whether the list is running, or waiting on you, at an agent or command action. */
  private followsSession(wrapup: WrapupRecord | null): boolean {
    const kind = wrapup?.actions[wrapup.position]?.kind;
    return (wrapup?.state === "running" || wrapup?.state === "needs_you") && (kind === "agent" || kind === "command");
  }

  /** A session ended a turn or was archived: a held archive may go ahead now. A no-op otherwise. Never throws. */
  async recheck(gateway: AgentGateway, taskId: string): Promise<void> {
    try {
      if (!this.store.hasTask(taskId) || this.store.currentWrapup(taskId)?.state !== "held" || this.store.getTask(taskId).archivedAt) return;
      await this.serial(taskId, () => this.rerunHeld(gateway, taskId));
    } catch {
      // The hold stays; the next recheck tries again.
    }
  }

  /**
   * The reconciler: held archives are checked again (a commit or push made by hand), a built-in a
   * restart cut short runs again, which is safe because built-ins are idempotent, and a command that
   * finished while nothing was watching carries its list on. Never throws.
   */
  async reconcile(gateway: AgentGateway): Promise<void> {
    await this.applyFinishedRuns(gateway);
    // A list that finished just before a restart, whose step's own work never ran.
    for (const taskId of this.store.pendingWorkTaskIds()) {
      if (!this.chains.has(taskId)) await this.finish(gateway, taskId, this.currentId(taskId));
    }
    for (const taskId of this.store.openWrapupTaskIds()) {
      // An operation in flight here owns the task's list.
      if (this.chains.has(taskId)) continue;
      try {
        const wrapup = this.store.currentWrapup(taskId);
        const action = wrapup?.actions[wrapup.position];
        if (!wrapup || !action) continue;
        if (wrapup.state === "held") await this.serial(taskId, () => this.rerunHeld(gateway, taskId));
        else if (wrapup.state === "running" && BUILTIN_ACTION_KINDS.includes(action.kind)) {
          await this.serial(taskId, () => this.advance(gateway, taskId, wrapup.id, { read: null, force: false }));
        } else if (action.kind === "agent" && wrapup.agentId) {
          await this.serial(taskId, () => this.reconcileAgent(gateway, taskId, wrapup.id));
        } else if ((action.kind === "agent" || (action.kind === "command" && !wrapup.runId)) && wrapup.state === "running") {
          // A restart cut its start short before the session or the run was recorded, so no turn end
          // or finished run can find it: the list stops, and "Run remaining actions" starts the action again.
          const what = action.kind === "agent" ? "session" : "command";
          await this.serial(taskId, async () => {
            const current = this.store.currentWrapup(taskId);
            if (current?.id !== wrapup.id || current.state !== "running" || current.agentId || current.runId || current.position !== wrapup.position) return;
            this.store.updateWrapup(wrapup.id, { state: "stopped", detail: `The ${actionName(action)} ${what} never started` }, `${actionName(action)} stopped: its ${what} never started`);
          });
        }
        await this.finish(gateway, taskId, wrapup.id);
      } catch {
        // The next reconcile tries again.
      }
    }
  }

  /**
   * An agent action whose turn end nobody saw (the tracker was down): once its session is idle its
   * report applies, as at a turn end. A session that's gone (archived, or unknown) stops the list:
   * "Run remaining actions" starts the action again.
   */
  private async reconcileAgent(gateway: AgentGateway, taskId: string, wrapupId: string): Promise<void> {
    const wrapup = this.store.currentWrapup(taskId);
    const action = wrapup?.actions[wrapup.position];
    if (wrapup?.id !== wrapupId || !wrapup.agentId || action?.kind !== "agent") return;
    const agent = this.store.agent(wrapup.agentId);
    if (!agent || agent.state === "archived") {
      if (wrapup.state === "running" || wrapup.state === "needs_you") this.store.updateWrapup(wrapup.id, { state: "stopped", detail: `The ${actionName(action)} session is gone` }, `${actionName(action)} stopped: its session is gone`);
      return;
    }
    const ended = endedTurn(agent.state, agent.lastMessage);
    if (ended) await this.applyAgent(gateway, wrapup, agent, ended);
  }

  /** Paseo archived a workspace. One archived by hand (not by an archive running here) is forgotten by its task. */
  workspaceArchived(workspaceId: string): void {
    const taskId = this.store.taskIdForWorkspace(workspaceId);
    if (!taskId || this.archiving.has(taskId)) return;
    this.store.forgetWorkspace(taskId, WORKSPACE_ARCHIVED_IN_PASEO);
  }

  private async rerunHeld(gateway: AgentGateway, taskId: string): Promise<void> {
    const wrapup = this.store.currentWrapup(taskId);
    if (wrapup?.state === "held") await this.advance(gateway, taskId, wrapup.id, { read: null, force: false });
  }

  /**
   * Runs the list from its current position until an action isn't done. The only code that moves
   * the position on; it stops without writing as soon as the wrap-up isn't the task's current one.
   */
  private async advance(gateway: AgentGateway, taskId: string, wrapupId: string, pass: Pass): Promise<void> {
    for (;;) {
      const wrapup = this.store.currentWrapup(taskId);
      if (wrapup?.id !== wrapupId) return;
      const action = wrapup.actions[wrapup.position];
      if (!action) {
        if (wrapup.state !== "done") this.store.updateWrapup(wrapup.id, { state: "done", detail: null });
        return;
      }
      const result = await this.start(gateway, taskId, wrapupId, action, pass);
      // Only the first action may reuse the snapshot's read, a forced archive or your confirmation.
      pass = { read: null, force: false };
      if (this.store.currentWrapup(taskId)?.id !== wrapupId) return;
      if (result.kind === "done" || result.kind === "skipped") {
        this.store.advanceWrapup(wrapupId, result.kind);
        continue;
      }
      if (result.kind === "running") {
        this.store.updateWrapup(wrapupId, { state: "running", detail: null, agentId: result.agentId ?? null, runId: result.runId ?? null });
        return;
      }
      // A recheck that finds the same reasons isn't news.
      const unchanged = wrapup.state === result.kind && wrapup.detail === result.detail;
      this.store.updateWrapup(wrapupId, { state: result.kind, detail: result.detail }, unchanged ? undefined : result.summary);
      return;
    }
  }

  private async start(gateway: AgentGateway, taskId: string, wrapupId: string, action: DoneAction, pass: Pass): Promise<ActionResult> {
    switch (action.kind) {
      case "archive-workspace":
      case "archive-sessions":
        return this.archive(gateway, taskId, wrapupId, action.kind, pass);
      case "delete-branch":
        await this.deleteBranch(gateway, taskId, action);
        return { kind: "done" };
      case "command":
      case "agent": {
        // A hook needing a project value the project lacks fails, or with `optional` is skipped (FEAT-365);
        // a project file that doesn't read always fails it.
        const template = action.kind === "agent" ? action.prompt : action.command;
        const needed = await this.work.values(this.store.getTask(taskId), template, action.kind === "command" && !!action.inProject);
        if (needed.problem) {
          const why = needed.problem;
          if (!action.optional || needed.broken) return { kind: "failed", detail: why, summary: `${actionName(action)} failed: ${why}` };
          this.store.note(taskId, "wrapup", `${actionName(action)} skipped: ${why}`);
          return { kind: "skipped" };
        }
        // Before asking: the confirmation shows the directory and variables the script runs with.
        if (action.kind === "command" && !action.inProject) {
          const stop = await this.ensureWorkspace(gateway, taskId, wrapupId, action);
          if (stop) return stop;
        }
        // A confirmed script never runs unconfirmed: a Retry, a recheck or a restart asks you again.
        if (action.kind === "command" && action.confirm && !pass.confirmed) {
          return { kind: "held", detail: WAITING_FOR_YOU, summary: `${actionName(action)}: waiting for you to run it` };
        }
        return action.kind === "command" ? this.command(gateway, taskId, wrapupId, action, needed.commands) : this.agent(gateway, taskId, wrapupId, action);
      }
    }
  }

  /**
   * Archive the workspace: unless that would lose work (then held, with its reasons), Paseo archives
   * it, its sessions and its worktree. On a main checkout, shared with your other work, only the
   * task's sessions are archived and the task lets go of the workspace. Archive the sessions keeps
   * a worktree: only a running session holds it back. Nothing to archive is done, quietly.
   */
  private async archive(gateway: AgentGateway, taskId: string, wrapupId: string, kind: "archive-workspace" | "archive-sessions", pass: Pass): Promise<ActionResult> {
    const task = this.store.getTask(taskId);
    if (!task.workspaceId) return { kind: "done" };
    const worktree = this.inWorktree(task);
    const keepsWorktree = worktree && kind === "archive-sessions";
    const reasons = pass.force ? [] : await this.holds(gateway, task, worktree && !keepsWorktree ? pass.read : null, keepsWorktree);
    if (reasons.length > 0) {
      const detail = heldBecause(reasons);
      return { kind: "held", detail, summary: `Cleanup held: ${detail}` };
    }
    // The task left Done during the read (leaving() doesn't wait for it): its workspace may be in use again.
    if (this.store.currentWrapup(taskId)?.id !== wrapupId) return { kind: "done" };
    this.archiving.add(taskId);
    try {
      if (!worktree) return await this.archiveSessions(gateway, taskId, { forget: true });
      if (keepsWorktree) return await this.archiveSessions(gateway, taskId, { forget: false });
      return await this.archiveWorkspace(gateway, taskId, task.workspaceId, pass.force);
    } finally {
      this.archiving.delete(taskId);
    }
  }

  /**
   * Starts a fresh session in the task's workspace, never a continued one, with the action's prompt
   * rendered like a step's and its own agent settings over the session defaults, as an automatic
   * step start. It isn't a step: no step run, and its outcome stays out of the outcome
   * history. Done never creates a worktree to wrap up, so a task without a workspace skips it, with a note.
   */
  private async agent(gateway: AgentGateway, taskId: string, wrapupId: string, action: Extract<DoneAction, { kind: "agent" }>): Promise<ActionResult> {
    const name = actionName(action);
    const task = this.store.getTask(taskId);
    const wrapup = this.store.currentWrapup(taskId);
    const step = this.stepOf(task);
    const next = step && wrapup ? hookNext(step, wrapup.actions, wrapup.position) : "";
    if (task.stepId !== DONE.id) {
      if (!step) return { kind: "failed", detail: "the task's step didn't load", summary: `${name} failed: the task's step didn't load` };
      let agentId: string;
      try {
        ({ agentId } = await this.work.startHook(gateway, taskId, step, action, next));
      } catch (err) {
        const message = errorMessage(err);
        return { kind: "failed", detail: `couldn't start the agent: ${message}`, summary: `${name} failed: couldn't start the agent: ${message}` };
      }
      if (this.store.currentWrapup(taskId)?.id !== wrapupId) await gateway.stop(agentId).catch((err) => this.store.note(taskId, "wrapup", `Couldn't stop the ${name} agent: ${errorMessage(err)}; stop it in its session`));
      return { kind: "running", agentId };
    }
    if (!task.workspaceId) {
      this.store.note(taskId, "wrapup", `${name} skipped: the task has no workspace`);
      return { kind: "skipped" };
    }
    const track = this.tracks.find(task.trackId);
    if (!track) return { kind: "failed", detail: "the task's track didn't load", summary: `${name} failed: the task's track didn't load` };
    let agentId: string;
    try {
      ({ agentId } = await this.sessions.launch(gateway, {
        task,
        track,
        step: DONE,
        hook: name,
        title: `${task.key} · ${task.title} · ${DONE.name} · ${name}`,
        prompt: await this.work.promptFor(task, track, DONE, { name, prompt: action.prompt }, next),
        agent: agentLevels({ models: this.store.taskModels(task.id), step: DONE, hook: { agentSettings: action.agentSettings } }),
      }));
    } catch (err) {
      const message = errorMessage(err);
      return { kind: "failed", detail: `couldn't start the agent: ${message}`, summary: `${name} failed: couldn't start the agent: ${message}` };
    }
    // The task left Done while the session started: nothing is left for it to do.
    if (this.store.currentWrapup(taskId)?.id !== wrapupId) await gateway.stop(agentId).catch((err) => this.store.note(taskId, "wrapup", `Couldn't stop the ${name} agent: ${errorMessage(err)}; stop it in its session`));
    return { kind: "running", agentId };
  }

  /**
   * Starts the command in the task's worktree (a main checkout: the project's checkout) through the
   * deploy runner, with the deploy's variables and no deploy slot. Its result comes through
   * `collectRuns`. `start` has made the workspace (`ensureWorkspace`) before any confirmation.
   */
  private async command(gateway: AgentGateway, taskId: string, wrapupId: string, action: Extract<DoneAction, { kind: "command" }>, commands: Commands): Promise<ActionResult> {
    const name = actionName(action);
    const command = renderScript(action.command, commands);
    if (action.inProject) return this.projectCommand(gateway, taskId, wrapupId, action, command);
    const task = this.store.getTask(taskId);
    const directory = this.store.workspaceDir(taskId);
    const cwd = directory ?? (task.workspaceId ? task.projectPath : null);
    if (!cwd) {
      this.store.note(taskId, "wrapup", `${name} skipped: the task has no workspace`);
      return { kind: "skipped" };
    }
    // Inside the try: a throw before the run is recorded would leave the action running with no process.
    try {
      const branch = directory ? await gateway.currentBranch(directory) : null;
      const env = deployEnv(this.store, task, { branch, pr: task.pr });
      const runId = this.runs.begin(
        { taskId, kind: "action", command, cwd, env, timeoutMinutes: action.timeoutMinutes, summary: `${name} started: ${command}` },
        (message) => ({ state: "failed", summary: `${name} couldn't start: ${message}` }),
      );
      // The task left Done while the branch was read: leaving() had no run to stop.
      if (this.store.currentWrapup(taskId)?.id !== wrapupId) this.stopRun(runId, action, this.stepName(task));
      return { kind: "running", runId };
    } catch (err) {
      const message = errorMessage(err);
      return { kind: "failed", detail: `couldn't start: ${message}`, summary: `${name} couldn't start: ${message}` };
    }
  }

  /**
   * A step's script needs somewhere to run: it makes the task's workspace, as the step's agent
   * would. Done never makes one: there a task without a workspace skips the script. Null to go on.
   */
  private async ensureWorkspace(gateway: AgentGateway, taskId: string, wrapupId: string, action: Extract<DoneAction, { kind: "command" }>): Promise<ActionResult | null> {
    const name = actionName(action);
    if (this.store.getTask(taskId).workspaceId) return null;
    if (this.store.getTask(taskId).stepId === DONE.id) {
      this.store.note(taskId, "wrapup", `${name} skipped: the task has no workspace`);
      return { kind: "skipped" };
    }
    try {
      await this.work.createWorkspace(gateway, taskId);
    } catch (err) {
      const message = errorMessage(err);
      return { kind: "failed", detail: `couldn't create the workspace: ${message}`, summary: `${name} failed: couldn't create the workspace: ${message}` };
    }
    // The task left the step meanwhile: the list is no longer its own.
    return this.store.currentWrapup(taskId)?.id === wrapupId ? null : { kind: "done" };
  }

  /**
   * An `in: project` script: in the project's main checkout, with no workspace needed, taking the
   * project's slot. While another task's holds it, the hook is held, naming that task, and runs once
   * that run has finished (`applyFinishedRuns`).
   */
  private async projectCommand(gateway: AgentGateway, taskId: string, wrapupId: string, action: Extract<DoneAction, { kind: "command" }>, command: string): Promise<ActionResult> {
    const name = actionName(action);
    const task = this.store.getTask(taskId);
    try {
      const directory = this.store.workspaceDir(taskId);
      const branch = directory ? await gateway.currentBranch(directory) : null;
      const env = deployEnv(this.store, task, { branch, pr: task.pr });
      const runId = this.runs.begin(
        { taskId, kind: "project", command, cwd: task.projectPath, env, timeoutMinutes: action.timeoutMinutes, summary: `${name} started in ${task.projectName}: ${command}` },
        (message) => ({ state: "failed", summary: `${name} couldn't start: ${message}` }),
      );
      if (this.store.currentWrapup(taskId)?.id !== wrapupId) this.stopRun(runId, action, this.stepName(task));
      return { kind: "running", runId };
    } catch (err) {
      // A confirmed script never runs unconfirmed, so it waits for your click again rather than for the slot.
      if (err instanceof ProjectSlotTakenError && action.confirm) return { kind: "held", detail: WAITING_FOR_YOU, summary: `${name} ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)}` };
      if (err instanceof ProjectSlotTakenError) return { kind: "held", detail: err.message, summary: `${name} ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)}` };
      const message = errorMessage(err);
      return { kind: "failed", detail: `couldn't start: ${message}`, summary: `${name} couldn't start: ${message}` };
    }
  }

  /**
   * Deletes the task's branch, read from its newest snapshot, once its PR has merged: the PR is
   * looked up again from the project checkout (the worktree is gone by now), and each side goes
   * only while it's still at the merged PR's head. Whatever happens is a timeline note: a skip or a
   * failure never stops the list, and unmerged work is never deleted.
   */
  private async deleteBranch(gateway: AgentGateway, taskId: string, action: Extract<DoneAction, { kind: "delete-branch" }>): Promise<void> {
    const name = actionName(action);
    const skip = (why: string) => this.store.note(taskId, "branch", `${name} skipped: ${why}`);
    const task = this.store.getTask(taskId);
    const snapshot = this.store.latestSnapshot(taskId);
    const branch = snapshot?.branch;
    if (!branch) return skip("no branch was recorded for the task");
    const known = knownPr(task, snapshot);
    if (!known) return skip("the task has no PR");
    let pr: Awaited<ReturnType<AgentGateway["pullRequestByNumber"]>>;
    try {
      pr = await gateway.pullRequestByNumber(task.projectPath, known.number);
    } catch (err) {
      return skip(`couldn't check PR #${known.number} (${errorMessage(err)})`);
    }
    if (!pr) return skip(`GitHub has no PR #${known.number}`);
    this.store.recordPullRequest(taskId, { number: known.number, url: known.url, state: pr.state });
    if (pr.state !== "merged") return skip(pr.state === "open" ? `PR #${known.number} is open` : `PR #${known.number} was closed without merging`);
    for (const side of ["local", "remote"] as const) {
      if (action[side]) await deleteBranchWithNote(this.store, gateway, taskId, task.projectPath, branch, side, pr.headSha, pr.baseBranch);
    }
  }

  /**
   * `read`: the worktree as the snapshot just read it, so Done doesn't run git and `gh` twice.
   * Otherwise (a recheck) only git is read: the hold reasons don't need the PR. `sessionsOnly`: the
   * worktree stays, so only running sessions count.
   */
  private async holds(gateway: AgentGateway, task: TaskView, read: WorktreeState | null, sessionsOnly: boolean): Promise<string[]> {
    const runningSessions = this.store.agentsForTask(task.id).filter((a) => a.state === "working" || a.state === "permission").length;
    const directory = this.store.workspaceDir(task.id);
    const mainCheckout = sessionsOnly || !this.inWorktree(task);
    let worktree = mainCheckout || !directory ? null : (read ?? (await this.readGit(gateway, task.id, directory)));
    if (directory && worktree?.unpushed) worktree = (await this.readPastMergedPr(gateway, task, directory)) ?? worktree;
    return holdReasons({ worktree, runningSessions, mainCheckout });
  }

  /**
   * Once the task's PR has merged, its branch may be gone from origin (Merge PR or GitHub deleted
   * it), so plain git counts the merged commits as unpushed: this reads git again with the PR's
   * head counted as pushed. Null, so the plain count stands, unless GitHub confirms the merge.
   */
  private async readPastMergedPr(gateway: AgentGateway, task: TaskView, directory: string): Promise<Omit<WorktreeState, "pr"> | null> {
    // Either record may lag the other, so a merge either one saw is worth asking GitHub about.
    const known = [task.pr, this.store.latestSnapshot(task.id)?.pr].find((pr) => pr?.state === "merged" && pr.number != null);
    if (!known?.number) return null;
    const key = `${task.id}#${known.number}`;
    try {
      let head = this.mergedHeads.get(key);
      if (!head) {
        const pr = await gateway.pullRequestByNumber(task.projectPath, known.number);
        if (pr?.state !== "merged") return null;
        this.mergedHeads.set(key, (head = pr.headSha));
      }
      return await gateway.readWorktree(directory, this.store.baseBranch(task.id), head);
    } catch {
      return null;
    }
  }

  /** A failed archive is shown on the card, with Retry and Skip: the workspace stays. */
  private async archiveWorkspace(gateway: AgentGateway, taskId: string, workspaceId: string, force: boolean): Promise<ActionResult> {
    let error: string | null;
    try {
      ({ error } = await gateway.archiveWorkspace(workspaceId, { force }));
    } catch (err) {
      error = errorMessage(err);
    }
    if (error) return { kind: "failed", detail: error, summary: `Cleanup failed: ${error}` };
    this.store.forgetWorkspace(taskId);
    return { kind: "done" };
  }

  /**
   * Archives the task's own sessions (step and ad-hoc). `forget`: a main checkout's task then lets
   * go of the workspace, and its next session starts on the main checkout again. Otherwise the
   * worktree stays bound: a kept workspace.
   */
  private async archiveSessions(gateway: AgentGateway, taskId: string, { forget }: { forget: boolean }): Promise<ActionResult> {
    const live = this.store.agentsForTask(taskId).filter((a) => a.state !== "archived");
    const results = await Promise.allSettled(live.map((a) => gateway.archiveAgent(a.agentId)));
    const failure = results.find((r) => r.status === "rejected");
    if (failure) {
      const error = errorMessage(failure.reason);
      return { kind: "failed", detail: error, summary: `Cleanup failed: ${error}` };
    }
    if (forget) this.store.forgetWorkspace(taskId, "Sessions archived");
    else this.store.archiveSessions(taskId, "Sessions archived; workspace kept");
    return { kind: "done" };
  }

  /** The list for a task entering Done now: its track's, or the default for its own workspace. */
  private listFor(task: TaskView): DoneAction[] {
    const track = this.tracks.find(task.trackId) ?? { workspace: "worktree" as const };
    return doneActionsOf(track, this.store.workspaceKind(task.id));
  }

  private requireWrapup(taskId: string): WrapupRecord {
    const task = this.store.getTask(taskId);
    const wrapup = this.store.currentWrapup(taskId);
    if (!wrapup) throw new Error(task.stepId === DONE.id ? "This task has no Done actions to run." : `${this.stepName(task)} has no hooks to run.`);
    return wrapup;
  }

  /** The task's step as its track has it now. */
  private stepOf(task: TaskView): PromptedStep | undefined {
    const track = this.tracks.find(task.trackId);
    return track && findStep(track, task.stepId);
  }

  private stepName(task: TaskView): string {
    return stepLabel(this.tracks.find(task.trackId), task.stepId);
  }

  /**
   * Whether the task's own workspace is a worktree. That's decided when the workspace is bound, not
   * by the track it's on now: a task moved to another track keeps its workspace (decision 45).
   */
  private inWorktree(task: TaskView): boolean {
    return (this.store.workspaceKind(task.id) ?? this.tracks.find(task.trackId)?.workspace) === "worktree";
  }

  /** Runs `fn` after the task's earlier operations, so two of them never interleave. */
  private serial(taskId: string, fn: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(taskId) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.catch(() => undefined);
    this.chains.set(taskId, settled);
    void settled.then(() => {
      if (this.chains.get(taskId) === settled) this.chains.delete(taskId);
    });
    return run;
  }

  /** A thrown inspection reads as a worktree whose work is unknown, which holds an archive. */
  private async inspect(gateway: AgentGateway, taskId: string, directory: string, workspaceId: string): Promise<WorktreeState> {
    try {
      return await gateway.inspectWorktree(directory, this.store.baseBranch(taskId), workspaceId);
    } catch (err) {
      return unreadable(`Worktree: couldn't read it (${errorMessage(err)})`);
    }
  }

  /** Git only, no PR lookup. A thrown read reads as a worktree whose work is unknown. */
  private async readGit(gateway: AgentGateway, taskId: string, directory: string): Promise<Pick<WorktreeState, "readable" | "uncommitted" | "unpushed">> {
    try {
      return await gateway.readWorktree(directory, this.store.baseBranch(taskId));
    } catch (err) {
      return unreadable(`Worktree: couldn't read it (${errorMessage(err)})`);
    }
  }

  /** Worktree tasks only: a main checkout has no branch, commit or PR of its own. Returns what it read. */
  private async snapshot(gateway: AgentGateway, taskId: string): Promise<WorktreeState | null> {
    const task = this.store.getTask(taskId);
    const directory = this.store.workspaceDir(taskId);
    if (!this.inWorktree(task) || !task.workspaceId || !directory) return null;
    const base = this.store.baseBranch(taskId);
    const state = await this.inspect(gateway, taskId, directory, task.workspaceId);
    const notes = [...state.notes];
    if (state.pr === "unknown") notes.push("PR: couldn't check");
    this.store.addSnapshot(taskId, {
      branch: state.branch,
      head: state.head,
      base,
      pr: state.pr === "unknown" ? null : state.pr,
      diff: state.diff,
      notes,
    });
    return state;
  }
}

/**
 * Deletes one side of the task's merged branch, only while it's at `expectedHead`, and says what
 * happened in the timeline. Never throws: a git failure is a note too. Done's "Delete the branch"
 * and Merge PR both delete through it.
 *
 * GitHub closes every open PR based on a branch deleted with a plain push, so on origin the PRs
 * stacked on it are first moved onto `mergedBase` (the merged PR's base), as GitHub's own
 * auto-delete does: only once origin's head is still `expectedHead`, since a branch pushed to after
 * the merge is kept and its PRs must stay on it. While one can't be moved, or they can't be listed,
 * the branch is kept.
 */
export async function deleteBranchWithNote(
  store: Store,
  gateway: AgentGateway,
  taskId: string,
  directory: string,
  branch: string,
  side: "local" | "remote",
  expectedHead: string,
  mergedBase: string,
): Promise<void> {
  try {
    const done = await gateway.deleteBranch(directory, branch, side, expectedHead, () => retargetStacked(store, gateway, taskId, directory, branch, mergedBase));
    if (done.result === "skipped") store.note(taskId, "branch", `Kept the ${side} branch ${branch}: ${done.reason}`);
    else store.note(taskId, "branch", done.result === "deleted" ? `Deleted the ${side} branch ${branch}` : `The ${side} branch ${branch} was already gone`);
  } catch (err) {
    store.note(taskId, "branch", `Couldn't delete the ${side} branch ${branch}: ${errorMessage(err).split("\n")[0]}`);
  }
}

/** Moves the open PRs based on `branch` onto `base`, noting each. The reason to keep the branch when any is still based on it. */
async function retargetStacked(store: Store, gateway: AgentGateway, taskId: string, directory: string, branch: string, base: string): Promise<string | null> {
  let stacked: number[];
  try {
    stacked = await gateway.pullRequestsOnBase(directory, branch);
  } catch (err) {
    return `couldn't check for PRs based on it (${errorMessage(err).split("\n")[0]})`;
  }
  const failed: { number: number; error: string }[] = [];
  for (const number of stacked) {
    try {
      await gateway.retargetPullRequest(directory, number, base);
      store.note(taskId, "branch", `Retargeted PR #${number} onto ${base} before deleting ${branch}`);
    } catch (err) {
      failed.push({ number, error: errorMessage(err).split("\n")[0]! });
    }
  }
  if (!failed.length) return null;
  const prs = failed.map((f) => `#${f.number}`).join(", ");
  return `PR${failed.length > 1 ? "s" : ""} ${prs} ${failed.length > 1 ? "are" : "is"} still based on it (couldn't move ${failed.length > 1 ? "them" : "it"} onto ${base}: ${failed[0]!.error})`;
}

/** The task's PR: its own, else the one its newest snapshot saw. */
function knownPr(task: TaskView, snapshot: Snapshot | null): PullRequest | null {
  return task.pr ?? (snapshot?.pr?.number != null ? { number: snapshot.pr.number, url: snapshot.pr.url, state: snapshot.pr.state } : null);
}

/** How a finished command action is recorded: exit 0 succeeded; any other exit, a timeout or a lost process failed. */
function commandResult(finished: FinishedRun, name: string): { state: "succeeded" | "failed" | "unknown"; exitCode?: number; reason?: string; summary: string } {
  if (finished.kind === "exited") {
    const ok = finished.code === 0;
    return { state: ok ? "succeeded" : "failed", exitCode: finished.code, summary: ok ? `${name} finished (exit 0)` : `${name} failed (exit ${finished.code})` };
  }
  if (finished.kind === "timeout") {
    const limit = `${finished.run.timeoutMinutes} min`;
    return { state: "unknown", reason: `Timed out after ${limit}`, summary: `${name} timed out after ${limit}` };
  }
  return { state: "unknown", reason: "The command's process is gone (the machine restarted, or it was killed)", summary: `${name} failed: its process is gone` };
}

/** Why a finished run failed its hook. A run whose result is unknown may have done part of its work. */
function failedBecause(run: Pick<DeployRecord, "state" | "exitCode" | "reason">): string {
  if (run.exitCode !== null) return `exit ${run.exitCode}`;
  const reason = run.reason ?? "the command failed";
  return run.state === "unknown" ? `${reason}: result unknown, it may be half done` : reason;
}

function refusal(op: DoneActionOp, done: boolean): string {
  switch (op) {
    case "resume":
      return done ? "Done's actions aren't stopped, so there's nothing to resume." : "The hooks aren't stopped, so there's nothing to resume.";
    case "retry":
      return done ? "No Done action failed, so there's nothing to retry." : "No hook failed, so there's nothing to retry.";
    case "skip":
      return done ? "No Done action is waiting, so there's nothing to skip." : "No hook is waiting, so there's nothing to skip.";
    case "force":
      return "No cleanup is held, so there's nothing to force.";
    case "stop":
      return "Nothing is running in the project's main checkout, so there's nothing to stop.";
    case "run":
      return "No script is waiting for you to run it.";
  }
}

/**
 * Why archiving now would lose work. Paseo force-removes the worktree, so uncommitted files and
 * commits no remote has would be gone; a running session would be stopped. An unreadable worktree
 * is gone already (git's reader marks one that's still there readable, its work unknown). On a main checkout only running sessions count: its other
 * work isn't the task's, and cleanup never touches the checkout.
 */
export function holdReasons({
  worktree,
  runningSessions,
  mainCheckout,
}: {
  worktree: Pick<WorktreeState, "readable" | "uncommitted" | "unpushed"> | null;
  runningSessions: number;
  mainCheckout: boolean;
}): string[] {
  const reasons: string[] = [];
  if (worktree?.readable && !mainCheckout && worktree.uncommitted === null && worktree.unpushed === null) {
    reasons.push("the worktree couldn't be checked");
  } else if (worktree?.readable && !mainCheckout) {
    if (worktree.uncommitted === null) reasons.push("uncommitted changes couldn't be checked");
    else if (worktree.uncommitted > 0) reasons.push(plural(worktree.uncommitted, "uncommitted file"));
    if (worktree.unpushed === null) reasons.push("unpushed commits couldn't be checked");
    else if (worktree.unpushed > 0) reasons.push(plural(worktree.unpushed, "unpushed commit"));
  }
  if (runningSessions === 1) reasons.push("a session is still running");
  else if (runningSessions > 1) reasons.push(`${runningSessions} sessions are still running`);
  return reasons;
}

/** "3 uncommitted files, 2 unpushed commits and a session is still running" */
export function heldBecause(reasons: readonly string[]): string {
  return reasons.length > 1 ? `${reasons.slice(0, -1).join(", ")} and ${reasons.at(-1)}` : (reasons[0] ?? "");
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// Readable, with its work unknown: a read that threw says nothing about whether the worktree is gone.
function unreadable(note: string): WorktreeState {
  return { readable: true, branch: null, head: null, uncommitted: null, unpushed: null, diff: null, pr: null, notes: [note] };
}
