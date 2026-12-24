import { newestLiveAgent, type AgentState, type Outcome, type OutcomeKind } from "../shared/ball.ts";
import { changeRequestPrompt, conflictResolutionPrompt, conflictVerdict } from "../shared/change-request-prompt.ts";
import { outcomeInstructions, parseOutcomeMarker } from "../shared/outcome.ts";
import { humanStep } from "../shared/human-step.ts";
import type { ConfirmedScript, DeployConfirmation, EnvVar, HookConfirmation, MergeConfirmation, MergeMethod, MergeStart, TaskView } from "../shared/rpc.ts";
import { BACKLOG, DONE, MAX_ROUTED_VISITS, attachmentsBlock, stepLabel, detourStep, findStep, firstStep, hasOwnWork, isAgentStep, isHumanStep, isMergeStep, isScriptStep, mergeAuthors, renderPrompt, requestDetour, routeSummary, routeTarget, sendBackTarget, type AttachedFile, type Step, type PromptValues, type PromptedStep, type PromptedHookSession, type PromptedTrack, type Track, type TrackSource } from "../shared/tracks.ts";
import { missingCommand, type Commands } from "../shared/qa.ts";
import type { PrState } from "../shared/snapshot.ts";
import type { BranchDeletion } from "./git.ts";
import { StepHooks, WAITING_FOR_YOU, deleteBranchWithNote, type EntryResult, type OwnWorkResult } from "./step-hooks.ts";
import { actionName, hookActions, hookNext, hooksRunning, type DoneAction } from "../shared/done-actions.ts";
import { hooksFound } from "../shared/hook-rows.ts";
import { sendBackPrompt } from "./prompts/send-back.ts";
import { recipeSource, type RecipeSource } from "./deploy-recipes.ts";
import { Deploys, deployEnv } from "./deploys.ts";
import { renderScript } from "../shared/prompt-placeholders.ts";
import { CommandRuns } from "./command-runs.ts";
import { ScriptSteps } from "./script-steps.ts";
import type { DeployRunner } from "./deploy-runner.ts";
import { PromptLibrary, SHIPPED_LIBRARY } from "./prompt-library.ts";
import { expandPrompts } from "../shared/library.ts";
import { NO_VALUES, NOTHING_NEEDED, namesValues, neededValues, type NeededValues, type ProjectLookup } from "./project-values.ts";
import { SessionLauncher } from "./session-launcher.ts";
import { PrPollClock } from "./pr-poll-clock.ts";
import { autoMergeRefusal, execFileAsync, mergeConfirmation, mergePullRequest, prepareMerge, readMergeView, type Exec, type MergeView, type PrLookup } from "./github.ts";
import { DeployRunningError, ProjectRunError, ProjectSlotTakenError, TaskNotFoundError, type EntryWork, type RunRequest, type Store, type SuggestionCheck, type TaskAgentRecord } from "./store.ts";
import { errorMessage } from "../shared/errors.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { freePort } from "./qa.ts";
import { createServer } from "node:net";
import { refsToPaths } from "../shared/attachment-refs.ts";
import { requestLine } from "../shared/request-text.ts";
import type { Question } from "../shared/questions.ts";
import { answerText, promptAnswers, replyMessage, type Answer } from "../shared/reply.ts";
import type { AgentSettings } from "../shared/agent-settings.ts";
import { agentLevels, type AgentLevel } from "./agent-choice.ts";
import { bareProvider } from "../shared/settings.ts";

/** How every built-in prompt checks the work (decision 74): the shipped `project-checks` prompt, which your library or the project can override. The rework prompts get it rendered. */
const CHECKS_PROMPT = "{prompts.project-checks}";

/** What git and Paseo say about a task's worktree. Whatever couldn't be read is null, and `notes` says why. */
export interface WorktreeState {
  /** False when git can't read the directory at all (e.g. the worktree is gone). */
  readable: boolean;
  branch: string | null;
  head: string | null;
  /** Changed or untracked files, the `.pr-review/` and `.qa/` scratch folders aside. */
  uncommitted: number | null;
  /** Commits on HEAD that no remote has. */
  unpushed: number | null;
  /** Against the base branch. */
  diff: { files: number; additions: number; deletions: number } | null;
  /** Null: the branch has no PR. "unknown": neither Paseo nor `gh` could say. */
  pr: { url: string; number: number | null; state: PrState } | null | "unknown";
  notes: string[];
}

/** What the workflow needs from Paseo. The real one wraps PaseoApi; tests use a fake. */
export interface AgentGateway {
  createAgent(input: {
    task: TaskView;
    track: Track;
    step: Step;
    /**
     * The agent settings above the session defaults, highest first (`agentLevels`). The gateway adds
     * the session defaults and Paseo's own and chooses per field (`chooseAgent`).
     */
    agent: AgentLevel[];
    title: string;
    prompt: string;
    /** The branch the new worktree branches off. Undefined: Paseo picks. */
    base?: string;
    /** Instead of branching off: the new worktree checks out this existing branch (a reopened task's). */
    checkoutBranch?: string;
  }): Promise<{
    agentId: string;
    workspaceId: string;
    directory: string | null;
    /** The `provider/model` the agent started on, for display only. */
    provider: string;
    /** Something the developer should see on the card, e.g. why the default mode wasn't applied. */
    note?: string;
  }>;
  /**
   * Creates the task's workspace without an agent, as `createAgent` would (FEAT-365: a script hook on a
   * task that has none): its worktree branched off `base`, or checking out a reopened task's branch, or on
   * a main-checkout track the project's checkout.
   */
  createWorkspace(task: TaskView, track: Track, plan: { base: string | null; checkoutBranch?: string }): Promise<{ workspaceId: string; directory: string | null }>;
  /** Fetches origin's `branch` into the project checkout, so a worktree can check out a branch only origin has (an adopted PR's). */
  fetchBranch(projectPath: string, branch: string): Promise<void>;
  send(agentId: string, text: string): Promise<void>;
  /**
   * Answers the agent's interactive question prompt `requestId` the way Paseo's app does, one answer per
   * question header. False when the agent no longer waits on that prompt (e.g. it was answered in the session).
   */
  answerPrompt(agentId: string, requestId: string, answers: Record<string, string>): Promise<boolean>;
  /**
   * Answers the agent's plan approval or permission request `requestId`. False when the agent no longer waits on
   * that request (e.g. it was answered in the session).
   */
  respondToPermission(agentId: string, requestId: string, response: PermissionResponse): Promise<boolean>;
  /** The branch checked out in `directory`. Null for a detached HEAD or when git fails. */
  currentBranch(directory: string): Promise<string | null>;
  stop(agentId: string): Promise<void>;
  /** Looks up the task's PR for the branch checked out in `directory` (the task's worktree). */
  /** With `number`, that PR of the branch's (a task created for a PR keeps it); without, the newest. */
  findPullRequest(directory: string, number?: number): Promise<PrLookup>;
  /** Reads the task's worktree: branch, head, uncommitted and unpushed work, diff against `base`, and its PR. */
  inspectWorktree(directory: string, base: string | null, workspaceId: string): Promise<WorktreeState>;
  /**
   * `inspectWorktree` without the PR lookup: git only, for rechecking a held cleanup. `pushedHead`:
   * a merged PR's head, whose commits count as pushed even once its branch is gone from origin.
   */
  readWorktree(directory: string, base: string | null, pushedHead?: string): Promise<Omit<WorktreeState, "pr">>;
  /**
   * Paseo's "Archive workspace": stops it, archives its sessions, removes a worktree Paseo created.
   * Paseo 0.22 refuses one it has warnings about unless forced; `force` is only for your Clean up anyway.
   */
  archiveWorkspace(workspaceId: string, options: { force: boolean }): Promise<{ error: string | null }>;
  /** Archives one session (it stays in Paseo's history). */
  archiveAgent(agentId: string): Promise<void>;
  /** Whether `branch` exists locally or on origin, as seen from `directory`. */
  branchExists(directory: string, branch: string): Promise<boolean>;
  /** PR `number` on GitHub, asked from the project checkout: its state, head and base. Null when there's no such PR. */
  pullRequestByNumber(projectPath: string, number: number): Promise<{ state: "open" | "closed" | "merged"; headSha: string; baseBranch: string } | null>;
  /** The numbers of the open PRs whose base is `branch`, i.e. stacked on it. */
  pullRequestsOnBase(projectPath: string, branch: string): Promise<number[]>;
  /** Moves open PR `number` onto `base`. */
  retargetPullRequest(projectPath: string, number: number, base: string): Promise<void>;
  /**
   * Deletes the task's merged branch on one side of the project checkout, only while it's at `expectedHead`.
   * On origin, `beforeRemoteDelete` runs after that check and before the delete; a reason it returns keeps the branch.
   */
  deleteBranch(projectPath: string, branch: string, side: "local" | "remote", expectedHead: string, beforeRemoteDelete?: () => Promise<string | null>): Promise<BranchDeletion>;
}

const STALE_QUESTIONS = "The agent isn't waiting on these questions anymore.";
const STALE_REQUEST = "This request was already answered or withdrawn.";
const TIMELINE_LABEL_MAX = 120;

/** Paseo's response to a permission request, as far as the tracker sends one. */
export type PermissionResponse = { behavior: "allow"; selectedActionId?: string } | { behavior: "deny"; selectedActionId?: string; message?: string };

/** The developer's answer to a request: the default pair, or one of the provider's own actions. */
export type RequestChoice = "allow" | "deny" | { actionId: string };

export type TurnOutcome = { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled" };

/** A turn end nobody saw, read back from Paseo: how it ended, its id and its last message when Paseo has them. */
export interface MissedTurn {
  turnId: string | null;
  /** The agent's `Store.stateSeq` from before Paseo was read. */
  stateSeq: number | null;
  outcome: TurnOutcome;
  lastText: string | null;
  /** Paseo read the agent with shells it started still running. */
  backgroundWork?: boolean;
}

/** How long a session handed new work may wait for Paseo to start its turn. */
const NEW_TURN_GRACE_MS = 60_000;

/** How a turn ended, going by the state its session ended in; null while it hasn't. */
export function endedTurn(state: AgentState, error: string | null): TurnOutcome | null {
  if (state === "finished") return { kind: "completed" };
  if (state === "failed") return { kind: "failed", error: { message: error ?? "unknown error" } };
  if (state === "canceled") return { kind: "canceled" };
  return null;
}

/** A bot's close of a research task: who (the bot's name and the chat it called from), and the outcome it gives. */
export interface ResearchClose {
  by: { name: string; agentId: string };
  outcome: string;
  /** The bot says the developer handed it this card; nothing in code can check that. */
  handedOver: boolean;
}

/**
 * Moves tasks through their track: starts step agents, reads their reported outcomes,
 * holds approval gates, and advances on `done`.
 */
/** Create and start couldn't start the task, and changed nothing: the message says why. */
export class StartRefusedError extends Error {
  override name = "StartRefusedError";
}

/** A report_outcome call the tracker can't record, and didn't: the message says what to send. */
export class ReportRefusedError extends Error {
  override name = "ReportRefusedError";
}

/** All a PR lookup needs. Polling has no Paseo client after a reload, and git and gh don't need one. */
type PrFinder = Pick<AgentGateway, "findPullRequest">;

export class Workflow {
  private readonly store: Store;
  private readonly tracks: TrackSource<PromptedTrack>;
  /** The task's attached files with absolute paths, for prompts. */
  private readonly files: (taskId: string) => AttachedFile[];
  /** The project's commands (`{port}` filled in with `port`, else a free one) and prompts, for `{commands.<name>}` and `{prompts.<name>}`. Asked once per session prompt. */
  private readonly project: (worktree: string | null, projectPath: string, port?: number) => Promise<ProjectLookup>;
  /** The library prompts under the project's, for `{prompts.<name>}`: your library over the shipped one. */
  private readonly library: PromptLibrary;
  /** The port each task's confirm script showed: the lookups before and during Run must render the command you confirmed. */
  private readonly confirmPorts = new Map<string, number>();
  /** The tasks whose confirmed script Run is starting, so the run's lookup reuses the shown port. */
  private readonly confirmRuns = new Set<string>();
  /** The "Delete the branch after merging" setting: whether Merge PR deletes the PR's remote branch. */
  private readonly deletesBranchAfterMerge: () => Promise<boolean>;
  /** Starts tracked sessions: step agents and hook agents, Done's included. */
  readonly sessions: SessionLauncher;
  /** When each task's PR is next due a poll. Every lookup feeds it. */
  private readonly prClock: PrPollClock;
  /** PR lookups in flight, per task. */
  private readonly refreshing = new Map<string, Promise<{ task: TaskView; error: string | null }>>();
  /**
   * The one lookup queued behind the running one, per task. A refresh during a lookup may follow a push
   * or a new PR the running lookup can't see, so it gets a lookup of its own; refreshes after it join it.
   */
  private readonly queuedRefresh = new Map<string, Promise<{ task: TaskView; error: string | null }>>();
  /** How many reports each agent has made: a commit read for an older one mustn't land on a newer report. */
  private readonly reports = new Map<string, number>();
  /** The deploy reconcile running now, if any. */
  private reconciling: Promise<void> = Promise.resolve();
  /** What happens once a task reaches Done: the snapshot and the track's Done actions. */
  readonly hooks: StepHooks;
  /** Deploy steps: recipes, runs and their results. Without one, every project deploys by hand. */
  readonly deploys: Deploys;
  /** Script steps' own runs (FEAT-390), in the same runner as deploys and script hooks. */
  readonly scripts: ScriptSteps;
  /** Runs gh for Merge PR; tests pass a fake. */
  private readonly gh: Exec;
  private readonly pause: (ms: number) => Promise<void>;
  /** Tasks whose PR is merging right now: a second click mustn't merge, or move the task, twice. */
  private readonly merging = new Set<string>();
  /** Tasks whose reply to pending questions is on its way: the questions still show until it's sent. */
  private readonly answering = new Set<string>();

  constructor(
    store: Store,
    tracks: TrackSource<PromptedTrack>,
    files: (taskId: string) => AttachedFile[] = () => [],
    options: {
      /** Runs commands (scripts and deploys); `now` is its clock. Without one, every command fails to start. */
      runner?: DeployRunner;
      now?: () => number;
      /** Old deploy recipes, still read by the old Deploy step's code. */
      recipes?: RecipeSource;
      gh?: Exec;
      project?: (worktree: string | null, projectPath: string, port?: number) => Promise<ProjectLookup>;
      /** Without one, the shipped library alone. */
      library?: PromptLibrary;
      deletesBranchAfterMerge?: () => Promise<boolean>;
      /** Waits this long between reads of a PR GitHub hasn't finished with; tests don't wait. */
      pause?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.store = store;
    this.tracks = tracks;
    this.files = files;
    this.project = options.project ?? (async () => NO_VALUES);
    this.library = options.library ?? SHIPPED_LIBRARY;
    this.deletesBranchAfterMerge = options.deletesBranchAfterMerge ?? (async () => true);
    this.sessions = new SessionLauncher(store);
    this.deploys = new Deploys(store, options.recipes ?? recipeSource([]), new CommandRuns(store, options.runner, options.now));
    this.scripts = new ScriptSteps(store, this.deploys.runs, tracks);
    this.hooks = new StepHooks(store, tracks, this.deploys.runs, this.sessions, {
      promptFor: (task, track, step, session, next) => this.promptFor(task, track, step, session, next),
      startHook: (gateway, taskId, step, action, next) => this.startHook(gateway, taskId, step, action, next),
      ownWork: (gateway, taskId, work, deferred) => this.ownWork(gateway, taskId, work, deferred),
      values: (task, template, inProject) => this.valuesFor(task, template, inProject, this.confirmRuns.has(task.id) ? this.confirmPorts.get(task.id) : undefined),
      createWorkspace: (gateway, taskId) => this.createWorkspace(gateway, taskId),
    });
    this.gh = options.gh ?? execFileAsync;
    this.pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.prClock = new PrPollClock(() => Date.parse(store.now()));
  }

  /** Whether a new agent in this workspace is one the workflow is creating, rather than an ad-hoc session. */
  isCreatingIn(workspaceId: string): boolean {
    return this.sessions.isCreatingIn(workspaceId);
  }

  /**
   * Starts an agent for the task's current step. From the backlog it enters the first agent step,
   * whose hooks run first: the composer's picks wait with them, and `agentId` is null meanwhile. Refused
   * while the step's hooks haven't finished; once they have, a start by hand runs no hooks.
   */
  async startStepSession(
    gateway: AgentGateway,
    taskId: string,
    /** `request`: the run is part of a request's detour (decision 28), recorded with it. */
    options: StartOptions & { request?: RunRequest } = {},
  ): Promise<{ task: TaskView; agentId: string | null; workspaceId: string | null }> {
    return this.store.whileStarting(taskId, async () => {
      const task = this.store.getTask(taskId);
      const first = task.stepId === BACKLOG.id ? this.track(task).steps.find(hasOwnWork) : undefined;
      if (first) {
        const { request, ...start } = options;
        const { entry } = await this.enter(gateway, task.id, first.id, "you", { runAutomation: true, doneActions: true, work: { start, ...(request ? { request } : {}) } });
        const started = entry.waiting ? null : entry.started;
        return { task: this.store.getTask(task.id), agentId: started?.agentId ?? null, workspaceId: started?.workspaceId ?? null };
      }
      this.assertHooksFinished(task);
      const step = this.step(this.track(task), task.stepId);
      if (isScriptStep(step)) {
        // Run <step> by hand: recorded as requested from the step itself, so the loop cap doesn't count it.
        if (this.scripts.running(task.id)) throw new Error(`${step.name} is already running.`);
        await this.runScript(gateway, task.id, step, options.request ?? { from: step.id, returnTo: null });
        return { task: this.store.getTask(task.id), agentId: null, workspaceId: null };
      }
      const started = await this.startHere(gateway, task.id, options);
      // A session started by hand can report done after Judge risk, or instead of it: the merge waits for you.
      // Set once it has started, so a refused start leaves the task as it was.
      this.store.setHandMoved(task.id, true);
      return { ...started, task: this.store.getTask(task.id) };
    });
  }

  /** Refused while the task's step has a list that hasn't finished (FEAT-365): Retry or Skip comes first. */
  private assertHooksFinished(task: TaskView): void {
    if (task.stepId === DONE.id) return;
    const wrapup = this.store.currentWrapup(task.id);
    if (wrapup && wrapup.state !== "done") throw new Error(`${this.stepName(task)}'s hooks haven't finished: Retry or Skip them first`);
  }

  /** Starts the step's agent in the task's step now, with no hooks: they ran on entry, or aren't run by hand. */
  private async startHere(gateway: AgentGateway, taskId: string, options: StartOptions & { request?: RunRequest }): Promise<{ task: TaskView; agentId: string; workspaceId: string }> {
    {
      const task = this.store.getTask(taskId);
      const track = this.track(task);
      const step = this.step(track, task.stepId);
      const { createsWorktree, base, checkoutBranch, previousBranch } = await this.workspacePlan(gateway, task, track);
      const append = options.append?.trim();
      // Built before the continues branch, so the added text reaches whichever agent gets the prompt.
      const prompt = await this.stepPrompt(task, track, step, base, { override: options.prompt?.trim(), append, strict: true });
      if (prompt === null) throw new Error(`${step.name} has no agent step. Write a prompt to start a session here.`);
      // Picking a provider (model included), mode or effort explicitly asks for a fresh agent: a running agent keeps its own.
      // So does the task's step agent setting for this step (decision 17); the task-wide one doesn't.
      if (step.continues && !options.provider && !options.mode && !options.thinking && !this.stepSet(task, step)) {
        const fromName = stepLabel(track, step.continues);
        const previous = this.store.lastAgentForStep(task.id, step.continues);
        const continued = await this.continueSession(gateway, task, step, previous, fromName, prompt, options.request);
        if (continued) return this.noteAddition(continued, append);
      }
      const started = await this.startFresh(gateway, task, track, step, prompt, { pick: composerPick(options), createsWorktree, base, checkoutBranch, previousBranch, request: options.request });
      return this.noteAddition(started, append);
    }
  }

  /**
   * Create and start (decisions 21 and 66): enters a Backlog task's first step as if you'd started it
   * from Backlog, with the step prompt, workspace and session defaults.
   */
  async startFirstStep(
    gateway: AgentGateway,
    taskId: string,
    options: { append?: string; startedBy?: { title: string; agentId: string } } = {},
  ): Promise<{ task: TaskView; step: Step; session: { agentId: string; workspaceId: string } | null; error: string | null; waiting: string | null }> {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const step = firstStep(track);
    if (task.archivedAt) throw new StartRefusedError(`${task.key} is archived; nothing changed.`);
    if (task.stepId !== BACKLOG.id) throw new StartRefusedError(`${task.key} is in ${stepLabel(track, task.stepId)}, not Backlog; nothing changed.`);
    if (!step) throw new StartRefusedError(`${track.name}'s first step, ${stepLabel(track, track.steps[1]?.id ?? DONE.id)}, has no agent.`);
    const by = options.startedBy;
    if (by) this.store.note(task.id, "human", `Started by “${by.title}” at your request`, null, { kind: "agent", id: by.agentId });
    try {
      const { task: started, agentId, workspaceId } = await this.startStepSession(gateway, task.id, { append: options.append });
      // An optional first step skipped for a missing command: the step the task went on to is the one started.
      const now = started.stepId === DONE.id ? step : this.step(track, started.stepId);
      // No agent yet: the step's hooks run first, unless a hook already failed, stopped or needs you.
      const open = started.stepId === now.id && started.wrapup?.state === "running";
      const script = started.stepId === now.id && started.deploy?.kind === "script" && started.deploy.state === "running" ? `${now.name} running: ${started.deploy.command}` : null;
      if (!agentId || !workspaceId) return { task: started, step: now, session: null, error: null, waiting: open ? hooksRunning(now.name) : script };
      return { task: started, step: now, session: { agentId, workspaceId }, error: null, waiting: null };
    } catch (err) {
      // The task stays where the start left it, as after any start that failed; nothing is rolled back.
      const error = errorMessage(err);
      this.store.note(task.id, "automation", `Couldn't start the ${step.name} agent: ${error}`);
      return { task: this.store.getTask(task.id), step, session: null, error, waiting: null };
    }
  }

  /**
   * File and start (decision 67): files a suggested follow-up, then starts the new task's first step as
   * Create and start does. The task stays filed whatever the start does: a start that failed or was
   * refused (a first step without an agent, a suggestion already filed and started) comes back as `startError`.
   */
  async fileSuggestionAndStart(gateway: AgentGateway, id: number): Promise<{ task: TaskView; startError: string | null; startNote: string | null }> {
    const { task } = this.store.fileSuggestion(id);
    try {
      const result = await this.startFirstStep(gateway, task.id);
      return { task: result.task, startError: result.error, startNote: result.waiting };
    } catch (err) {
      if (err instanceof StartRefusedError) return { task, startError: err.message, startNote: null };
      throw err;
    }
  }

  /**
   * Where a new agent of the task works. Without a workspace it creates the task's worktree: the first
   * one branches off whatever the project checkout has checked out now; a task reopened after cleanup
   * checks out its branch again, base unchanged.
   */
  private async workspacePlan(gateway: AgentGateway, task: TaskView, track: Track) {
    const createsWorktree = !task.workspaceId && track.workspace === "worktree";
    // An adopted PR's task works on the PR's own branch: fetched now, since it may exist only on origin.
    const adopted = createsWorktree ? this.store.adoptedBranch(task.id) : null;
    if (adopted) {
      await gateway.fetchBranch(task.projectPath, adopted);
      return { createsWorktree, base: this.store.baseBranch(task.id), checkoutBranch: adopted, previousBranch: null };
    }
    const storedBase = this.store.baseBranch(task.id);
    const base = createsWorktree && !storedBase ? await gateway.currentBranch(task.projectPath) : storedBase;
    const previousBranch = createsWorktree ? (this.store.latestSnapshot(task.id)?.branch ?? null) : null;
    const checkoutBranch = previousBranch && (await gateway.branchExists(task.projectPath, previousBranch)) ? previousBranch : undefined;
    return { createsWorktree, base, checkoutBranch, previousBranch };
  }

  /**
   * Starts a step hook's agent (decision 49): a session of its own, apart from the step's work,
   * whose report carries the list on or stops it, and never moves the task. A task without a
   * workspace gets one here, as the step's agent would make it.
   */
  private async startHook(gateway: AgentGateway, taskId: string, step: PromptedStep, action: Extract<DoneAction, { kind: "agent" }>, next: string): Promise<{ agentId: string }> {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const plan = await this.workspacePlan(gateway, task, track);
    const name = actionName(action);
    const attachments = this.files(task.id);
    const text = this.renderStepPrompt(task, track, action.prompt, plan.base, attachments, await this.hookValues(task, step, { name, prompt: action.prompt }));
    const prompt = sessionPrompt(text, { attachments, listed: action.prompt.includes("{task.attachments}"), footer: { hook: { next } } });
    return this.startFresh(gateway, task, track, step, prompt, { ...plan, hook: name, own: action.agentSettings });
  }

  /**
   * The task's workspace without an agent, for a script hook (FEAT-365): what the step's agent would
   * have made, bound the same way, so that agent then joins it.
   */
  private async createWorkspace(gateway: AgentGateway, taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (task.workspaceId) return;
    const track = this.track(task);
    const { createsWorktree, base, checkoutBranch, previousBranch } = await this.workspacePlan(gateway, task, track);
    const created = await gateway.createWorkspace(task, track, { base, ...(checkoutBranch ? { checkoutBranch } : {}) });
    const kind = this.workspaceKind(task, track);
    this.store.bindWorkspace(task.id, created.workspaceId, kind === "worktree" ? created.directory : null, createsWorktree ? base : null, kind);
    if (checkoutBranch && previousBranch) this.store.note(task.id, "workspace", `Workspace re-created on ${checkoutBranch}`);
    else if (previousBranch) this.store.note(task.id, "workspace", `Branch ${previousBranch} is gone; started a fresh worktree off ${base ?? "the project's current branch"}`);
  }

  /** A hook prompt's round and feedback count that hook's own sessions. */
  private async hookValues(task: TaskView, step: Step, session: { name: string; prompt: string }): Promise<SessionValues> {
    const { commands, prompts } = await this.valuesFor(task, session.prompt);
    return {
      commands,
      prompts,
      round: this.store.hookRunCount(task.id, step.id, session.name) + 1,
      feedback: this.store.pendingFeedback(task.id, { stepId: step.id, hook: session.name }),
      ...this.hooksValue(task, step),
    };
  }

  /** `{hooks}` for a session in `step` now: the hooks this entry has moved past. Nothing on a step without any. */
  private hooksValue(task: TaskView, step: Pick<Step, "before">): Pick<PromptValues, "hooks"> {
    const wrapup = this.store.currentWrapup(task.id);
    if (!wrapup) return step.before?.length ? { hooks: hooksFound(null) } : {};
    const findings = wrapup.results.slice(0, wrapup.position).map((r, i) => {
      const run = r.runId ? this.store.deployRun(r.runId) : null;
      const agent = r.agentId ? this.store.agent(r.agentId) : null;
      return { name: wrapup.actions[i] ? actionName(wrapup.actions[i]) : `Hook ${i + 1}`, result: r.result, found: run?.outputTail ?? agent?.report?.message ?? agent?.lastMessage ?? null };
    });
    return { hooks: hooksFound(findings) };
  }

  /**
   * The project values a template needs, looked up only when it names one. `inProject`, or once the
   * task's PR has merged: the main checkout's file only, since the merged branch's copy no longer moves
   * and main holds it plus whatever merged since. A lookup that throws reads as a file that doesn't read.
   */
  private async valuesFor(task: TaskView, template: string, inProject = false, port?: number): Promise<NeededValues> {
    if (!namesValues(template)) return NOTHING_NEEDED;
    const mainOnly = inProject || this.prMerged(task);
    const lookup = await this.project(mainOnly ? null : this.store.workspaceDir(task.id), task.projectPath, port).catch(
      (err: unknown): ProjectLookup => ({ state: "error", error: errorMessage(err), file: PROJECT_FILE }),
    );
    return neededValues(template, lookup, this.library.texts());
  }

  /** The task's PR has merged, by either record, as either may lag the other; a newer PR (a follow-up) outranks the snapshot's. */
  private prMerged(task: TaskView): boolean {
    const snapshot = this.store.latestSnapshot(task.id)?.pr;
    return task.pr?.state === "merged" || (snapshot?.state === "merged" && (!task.pr || snapshot.number === task.pr.number));
  }

  /**
   * The prompt `stepId` of `track` (a draft from the track editor, not necessarily saved) would
   * send for the task now, exactly as a start builds it. Reads only: nothing moves or starts.
   */
  async previewPrompt(gateway: AgentGateway, taskId: string, track: PromptedTrack, target: { stepId: string; hook?: number } | { doneAction: number }, mark = false): Promise<string> {
    const task = this.store.getTask(taskId);
    if ("stepId" in target && target.hook !== undefined) {
      const step = this.step(track, target.stepId);
      const hook = step.before?.[target.hook];
      if (hook?.kind !== "agent") throw new Error(`${hook?.name ?? "That hook"} isn't an agent, so it sends no prompt.`);
      return this.promptFor(task, track, step, { name: hook.name, prompt: hook.prompt }, hookNext(step, hookActions(step), target.hook), mark);
    }
    if ("doneAction" in target) {
      const action = track.done?.[target.doneAction];
      if (action?.kind !== "agent") throw new Error(`${action ? actionName(action) : "That action"} isn't an agent, so it sends no prompt.`);
      return this.promptFor(task, track, DONE, { name: actionName(action), prompt: action.prompt }, hookNext(DONE, track.done!, target.doneAction), mark);
    }
    const step = this.step(track, target.stepId);
    if (!step.prompt) throw new Error(`${step.name} has no agent step, so it sends no prompt.`);
    const createsWorktree = !task.workspaceId && track.workspace === "worktree";
    const storedBase = this.store.baseBranch(task.id);
    const base = createsWorktree && !storedBase ? await gateway.currentBranch(task.projectPath) : storedBase;
    return (await this.stepPrompt(task, track, step, base, { mark }))!;
  }

  /** Once a session has the prompt, the timeline shows what you added to it (a failed start leaves no trace). */
  private noteAddition<T extends { task: TaskView }>(started: T, append: string | undefined): T {
    if (!append) return started;
    this.store.note(started.task.id, "human", `Added to the prompt: ${append.split("\n")[0]}`);
    return { ...started, task: this.store.getTask(started.task.id) };
  }

  /** Creates a new agent for the step's work: binds the workspace, attaches the agent and records the run. */
  private async startFresh(
    gateway: AgentGateway,
    task: TaskView,
    track: Track,
    step: PromptedStep,
    prompt: string,
    options: {
      /** The composer's pick, for this session only. */
      pick?: AgentSettings;
      /** A hook agent's own agent settings. The step's own work always gets the step's. */
      own?: AgentSettings;
      createsWorktree: boolean;
      base: string | null;
      /** Reopening after cleanup: the branch to check out again, or the one that's gone. */
      checkoutBranch?: string;
      previousBranch?: string | null;
      request?: RunRequest;
      /** A hook session's name: the agent is the hook's, not a run of the step. */
      hook?: string;
    },
  ): Promise<{ task: TaskView; agentId: string; workspaceId: string }> {
    const { createsWorktree, base, checkoutBranch, previousBranch, hook } = options;
    const title = `${task.key} · ${task.title} · ${hook ?? step.name}`;
    const created = await this.sessions.launch(
      gateway,
      { task, track, step, hook, title, prompt, agent: agentLevels({ pick: options.pick, models: this.store.taskModels(task.id), step, ...(hook ? { hook: { agentSettings: options.own } } : {}) }), checkoutBranch, ...(createsWorktree && base ? { base } : {}) },
      (created) => {
        // A task moved from another track keeps the kind of workspace it has (decision 45): a main
        // checkout's directory must never be recorded as the task's worktree.
        const kind = this.workspaceKind(task, track);
        this.store.bindWorkspace(task.id, created.workspaceId, kind === "worktree" ? created.directory : null, createsWorktree ? base : null, kind);
      },
    );
    if (!hook) this.store.recordRun(task.id, step.id, created.agentId, options.request);
    if (checkoutBranch && previousBranch) this.store.note(task.id, "workspace", `Workspace re-created on ${checkoutBranch}`);
    else if (previousBranch) this.store.note(task.id, "workspace", `Branch ${previousBranch} is gone; started a fresh worktree off ${base ?? "the project's current branch"}`);
    if (created.note) this.store.note(task.id, "automation", created.note);
    if (task.gate) this.store.setGate(task.id, null);
    return { task: this.store.getTask(task.id), agentId: created.agentId, workspaceId: created.workspaceId };
  }

  /**
   * The prompt a session in `step` gets, exactly as sent: the step's rendered prompt (or
   * `override`), `append`, the attachments unless the template placed them, and the outcome
   * instructions. Null when there's neither a prompt nor added text. `strict`: throws when the step's
   * prompt needs a command the project doesn't define, so the agent doesn't start.
   */
  private async stepPrompt(
    task: TaskView,
    track: PromptedTrack,
    step: PromptedStep,
    base: string | null,
    /** `feedback`: the Request changes feedback starting this run, recorded only once the session exists. */
    options: { override?: string; append?: string; doneTo?: Step; strict?: boolean; feedback?: string; /** A preview's: marks the filled values. */ mark?: boolean },
  ): Promise<string | null> {
    const { override, append, doneTo } = options;
    const attachments = this.files(task.id);
    let text: string | undefined = override;
    let listed = false;
    if (!text && step.prompt) {
      const { commands, prompts, problem } = await this.valuesFor(task, step.prompt);
      if (options.strict && problem) throw new Error(problem);
      const round = this.store.stepRunCount(task.id, step.id) + 1;
      text = this.renderStepPrompt(task, track, step.prompt, base, attachments, { commands, prompts, round, feedback: options.feedback ?? this.store.pendingFeedback(task.id, { stepId: step.id }), ...this.hooksValue(task, step), mark: options.mark });
      // List the attachments unless the step's template, or a prompt it places, already placed them.
      listed = expandPrompts(step.prompt, prompts).text.includes("{task.attachments}");
    }
    if (!text && !append) return null;
    return sessionPrompt(text || "", { extra: append, attachments, listed, footer: { routes: routeSummary(track, step, { doneTo }) } });
  }

  /**
   * The prompt of a Done `before` hook's agent (decision 57), rendered for the task exactly as a hook
   * prompt is: placeholders, the attachments unless placed, the outcome instructions.
   */
  async promptFor(task: TaskView, track: Track, step: Step, session: { name: string; prompt: string }, next: string, mark = false): Promise<string> {
    const attachments = this.files(task.id);
    const body = this.renderStepPrompt(task, track, session.prompt, this.store.baseBranch(task.id), attachments, { ...(await this.hookValues(task, step, session)), mark });
    return sessionPrompt(body, { attachments, listed: session.prompt.includes("{task.attachments}"), footer: { hook: { next } } });
  }

  private renderStepPrompt(task: TaskView, track: Track, template: string, base: string | null, attachments: readonly AttachedFile[], values: SessionValues): string {
    return renderPrompt(template, track, {
      ...task,
      prevOutcome: this.store.previousOutcome(task.id),
      base,
      outcomes: this.store.doneOutcomes(task.id),
      attachments,
      // A preview shows the template's values; the version is for the agent editing the card.
      ...(values.mark ? {} : { definitionVersion: this.store.definitionVersion(task.id).number }),
      ...values,
    });
  }

  /**
   * Sends `prompt` to `previous`, the session that last ran the `fromName` step, which then works `step`.
   * Null (with a note on the timeline) when there's none to continue.
   */
  private async continueSession(
    gateway: AgentGateway,
    task: TaskView,
    step: Step,
    previous: TaskAgentRecord | null,
    fromName: string,
    prompt: string,
    request?: RunRequest,
  ) {
    if (!previous || !task.workspaceId) {
      this.store.note(task.id, "automation", `No ${fromName} session to continue; starting a new ${step.name} agent.`);
      return null;
    }
    if (previous.state === "working" || previous.state === "permission") {
      this.store.note(task.id, "automation", `The ${fromName} session is still busy; starting a new ${step.name} agent.`);
      return null;
    }
    const summary = previous.stepId === step.id ? `${fromName} session continues` : `${fromName} session continues as ${step.name}`;
    this.store.continueAgent(previous.agentId, step.id, summary);
    try {
      await gateway.send(previous.agentId, prompt);
    } catch (err) {
      this.store.setAgentState(previous.agentId, "failed", { lastMessage: errorMessage(err) });
      this.store.note(task.id, "automation", `Couldn't continue the ${fromName} session; starting a new ${step.name} agent.`);
      return null;
    }
    this.store.recordRun(task.id, step.id, previous.agentId, request);
    if (task.gate) this.store.setGate(task.id, null);
    return { task: this.store.getTask(task.id), agentId: previous.agentId, workspaceId: task.workspaceId };
  }

  /** An agent called report_outcome. Acted on when its turn ends. */
  reportOutcome(agentId: string, outcome: Outcome): SuggestionCheck | null {
    if (!this.store.isTracked(agentId)) throw new Error("This session isn't linked to a tracked task.");
    const asks = outcome.kind === "question" && !!outcome.questions?.length;
    if (!outcome.message.trim() && !asks) {
      // A re-send that only confirms a held suggestion: the next step reads the message, so a blank one mustn't replace it.
      const current = this.store.agent(agentId)?.outcome;
      if (current?.kind !== outcome.kind) {
        throw new ReportRefusedError(`Pass a message. Without one, report_outcome only adds suggestions to a ${outcome.kind} report you made earlier in this turn, and there's none.`);
      }
      this.reports.set(agentId, (this.reports.get(agentId) ?? 0) + 1);
      return this.store.setOutcome(agentId, { ...current, ...(outcome.suggestions ? { suggestions: outcome.suggestions } : {}) });
    }
    this.reports.set(agentId, (this.reports.get(agentId) ?? 0) + 1);
    return this.store.setOutcome(agentId, outcome);
  }

  /**
   * Records the commit a step agent's `done` was reported at, right after report_outcome: the turn end can be
   * routed much later (a missed one the reconciler applies), when the worktree may have moved past what it judged.
   */
  async recordReportedHead(gateway: AgentGateway, agentId: string): Promise<void> {
    const agent = this.store.agent(agentId);
    if (agent?.role !== "step" || agent.outcome?.kind !== "done") return;
    const report = this.reports.get(agentId);
    const head = await this.worktreeHead(gateway, agent.taskId);
    // A newer report reset the head while this read ran; its own read records its commit.
    if (this.reports.get(agentId) === report) this.store.setOutcomeHead(agentId, head);
  }

  /** report_outcome as the MCP tool runs it. Without Paseo (no gateway), the turn end reads the commit instead. */
  async reportOutcomeAndRecordHead(gateway: (() => Promise<AgentGateway>) | null, agentId: string, outcome: Outcome): Promise<SuggestionCheck | null> {
    const check = this.reportOutcome(agentId, outcome);
    if (gateway) await gateway().then((g) => this.recordReportedHead(g, agentId)).catch(() => undefined);
    return check;
  }

  onTurnStarted(agentId: string, turnId: string | null): void {
    // Paseo's turn ids restart with its daemon: a start for an id whose end is recorded is a new run of that id, not a repeat.
    // So is one in a session that isn't busy: the restart can kill a run before its end is recorded.
    const endKey = turnKey(agentId, turnId, "end");
    const state = this.store.agent(agentId)?.state;
    if (endKey && (this.store.hasEvent(endKey) || (state !== "working" && state !== "permission"))) {
      this.store.releaseDedupeKeys([endKey, turnKey(agentId, turnId, "start")!]);
    }
    const applied = this.store.setAgentState(agentId, "working", { summary: "Agent started working", dedupeKey: turnKey(agentId, turnId, "start") });
    // The previous turn's report stays to read, but only a report made in this turn routes when it ends.
    if (applied) {
      this.store.staleOutcome(agentId);
      this.store.setReconciledTurn(agentId, null);
    }
  }

  async onTurnEnded(gateway: AgentGateway, agentId: string, turnId: string | null, outcome: TurnOutcome, lastText: string | null, backgroundWork = false): Promise<void> {
    // The reconciler already applied this turn's end. Without a turn id on both sides it can't tell
    // which turn this is, and takes it as the same one.
    const reconciled = this.store.reconciledTurn(agentId);
    if (reconciled !== null && (reconciled === "" || turnId === null || reconciled === turnId)) return;
    await this.endTurn(gateway, agentId, turnId, outcome, lastText, backgroundWork);
  }

  /**
   * The reconciler found a busy session's turn over, with no turn_ended (the tracker was down):
   * applied as that event would be, once (decision 59).
   */
  async onMissedTurnEnd(gateway: AgentGateway, agentId: string, turn: MissedTurn): Promise<void> {
    const agent = this.store.agent(agentId);
    // The turn_ended event got here first.
    if (agent?.state !== "working" && agent?.state !== "permission") return;
    // The tracker changed the agent's state since Paseo was read (e.g. its next turn started): the read is stale.
    if (this.store.stateSeq(agentId) !== turn.stateSeq) return;
    // That turn's end was applied already: the session was handed new work whose turn hasn't started yet.
    // A new turn starts within seconds, so a session still "working" past the grace period isn't waiting for one:
    // a stale read put it back (BUG-183). It's finished again, with nothing routed twice.
    const endKey = turnKey(agentId, turn.turnId, "end");
    if (endKey && this.store.hasEvent(endKey)) {
      // Unless it's waiting on shells it started: Paseo wakes it when they end.
      if (agent.state === "working" && !turn.backgroundWork && Date.parse(this.store.now()) - Date.parse(agent.stateAt) > NEW_TURN_GRACE_MS) this.store.setAgentState(agentId, "finished");
      return;
    }
    // Recorded before the first await, so a turn_ended arriving meanwhile sees it.
    this.store.setReconciledTurn(agentId, turn.turnId ?? "");
    await this.endTurn(gateway, agentId, turn.turnId, turn.outcome, turn.lastText);
  }

  private async endTurn(gateway: AgentGateway, agentId: string, turnId: string | null, outcome: TurnOutcome, lastText: string | null, backgroundWork = false): Promise<void> {
    const agent = this.store.agent(agentId);
    if (!agent) return;
    // An agent that ends its turn with shells still running and nothing reported is waiting on them: Paseo wakes
    // it when they end. Its turn end isn't recorded, so the reconciler still applies it once if they end quietly.
    if (backgroundWork && outcome.kind === "completed" && !(agent.outcome ?? parseOutcomeMarker(lastText))) {
      this.store.setAgentState(agentId, "working", { summary: "Waiting on background work", lastMessage: lastText, dedupeKey: turnKey(agentId, turnId, "held") });
      return;
    }
    await this.routeTurnEnd(gateway, agent, turnId, outcome, lastText);
    // A Done hook's agent carries Done's list on instead (decision 57).
    const ended = this.store.agent(agentId);
    if (ended) await this.hooks.agentTurnEnded(gateway, ended, outcome);
    // Whatever the turn did (opened the PR, marked it ready, or nothing), the board looks again.
    // Routing has already happened, and a failed lookup never breaks it.
    if (agent.role === "step") await this.refreshPullRequest(gateway, agent.taskId).catch(() => undefined);
    // A session that stopped may have been all that held the task's cleanup.
    await this.hooks.recheck(gateway, agent.taskId);
  }

  private async routeTurnEnd(gateway: AgentGateway, agent: TaskAgentRecord, turnId: string | null, outcome: TurnOutcome, lastText: string | null): Promise<void> {
    const { agentId } = agent;
    const dedupeKey = turnKey(agentId, turnId, "end");

    if (outcome.kind === "failed") {
      this.store.setAgentState(agentId, "failed", { summary: `Agent failed: ${outcome.error.message}`, lastMessage: outcome.error.message, dedupeKey });
      return;
    }
    if (outcome.kind === "canceled") {
      // A hook agent the workflow stopped is already recorded as stopped.
      if (agent.state === "canceled") return;
      this.store.setAgentState(agentId, "canceled", { summary: "Agent was stopped", dedupeKey });
      return;
    }

    const reported = agent.outcome ?? parseOutcomeMarker(lastText);
    if (!this.store.setAgentState(agentId, "finished", { summary: "Agent finished", lastMessage: lastText, dedupeKey })) return;
    if (!agent.outcome && reported) this.store.setOutcome(agentId, reported);
    // Every agent step's `done` records the commit it was at: a merge step merges only the judged commit.
    // One reported with report_outcome already has it, unless it couldn't be read then.
    if (agent.role === "step" && reported?.kind === "done") this.store.setOutcomeHead(agentId, await this.worktreeHead(gateway, agent.taskId));

    // Only the step's own agent moves the task; ad-hoc sessions never do.
    if (agent.role !== "step" || !reported) return;
    const task = this.store.getTask(agent.taskId);
    // Archiving waits for turns to end, but a session can still be prompted in Paseo afterwards.
    if (task.archivedAt) {
      this.store.note(task.id, "automation", "Not routed: the task is archived");
      return;
    }
    if (task.stepId !== agent.stepId) {
      // Only a note: a track that's gone can't refuse it, the step ids stand in for the names.
      const track = this.tracks.find(task.trackId);
      const name = (stepId: string | null) => (stepId ? stepLabel(track, stepId) : "Another step");
      this.store.note(task.id, "automation", `Not routed: ${name(agent.stepId)}'s session reported ${reported.kind}, but the task is in ${name(task.stepId)}`);
      return;
    }
    const track = this.track(task);
    const step = findStep(track, task.stepId);
    // The track changed under a running agent (its step was removed): the task stays where it is,
    // under "Unknown step" on the board, until you move it.
    if (!step) {
      this.store.note(task.id, "automation", `${task.stepId} isn't a step of ${track.name} any more; not routed`);
      return;
    }

    if (reported.kind === "done") {
      if (step.exit === "approve") this.store.setGate(task.id, "approval", `${step.name} ready for approval`);
      else if (step.exit === "auto") await this.advance(gateway, task.id, "done", agentId);
    } else if (step.routes?.[reported.kind]) {
      await this.advance(gateway, task.id, reported.kind, agentId, reported.message);
    }
  }

  /** The task's worktree's HEAD, or null when there's none or git can't tell. */
  private async worktreeHead(gateway: AgentGateway, taskId: string): Promise<string | null> {
    const directory = this.store.workspaceDir(taskId);
    if (!directory) return null;
    return (await gateway.readWorktree(directory, this.store.baseBranch(taskId)).catch(() => null))?.head ?? null;
  }

  /**
   * Looks up the task's PR in its worktree and records what changed. Tasks without their own
   * worktree have no PR. `error` says why a lookup didn't reach GitHub; the task keeps its last known PR.
   */
  refreshPullRequest(gateway: PrFinder, taskId: string): Promise<{ task: TaskView; error: string | null }> {
    const queued = this.queuedRefresh.get(taskId);
    if (queued) return queued;
    const running = this.refreshing.get(taskId);
    if (!running) return this.startLookup(gateway, taskId);
    const next = running
      .catch(() => undefined)
      .then(() => {
        this.queuedRefresh.delete(taskId);
        return this.startLookup(gateway, taskId);
      });
    this.queuedRefresh.set(taskId, next);
    return next;
  }

  private startLookup(gateway: PrFinder, taskId: string): Promise<{ task: TaskView; error: string | null }> {
    const lookup = this.lookUpPullRequest(gateway, taskId).finally(() => this.refreshing.delete(taskId));
    this.refreshing.set(taskId, lookup);
    return lookup;
  }

  private async lookUpPullRequest(gateway: PrFinder, taskId: string): Promise<{ task: TaskView; error: string | null }> {
    const directory = this.store.workspaceDir(taskId);
    if (!directory) return { task: this.store.getTask(taskId), error: null };
    // A task created for a PR keeps it for good: a newer PR on its branch isn't the one it was judged for.
    const lookup = this.store.adoptedBranch(taskId) !== null ? await gateway.findPullRequest(directory, this.store.getTask(taskId).pr?.number) : await gateway.findPullRequest(directory);
    if (lookup.kind === "unavailable") {
      this.store.setPrNotice(lookup.reason);
      this.prClock.looked(taskId, "unavailable");
      return { task: this.store.getTask(taskId), error: lookup.reason };
    }
    if (lookup.kind === "failed") {
      this.prClock.looked(taskId, "failed");
      return { task: this.store.getTask(taskId), error: lookup.error };
    }
    // A PR never disappears from its branch on GitHub, so finding none never clears a known one.
    // Nor is a merged PR ever unmerged: a lookup that says so started before Merge PR recorded the merge.
    const known = this.store.getTask(taskId).pr;
    const stale = lookup.kind === "found" && known?.number === lookup.pr.number && known.state === "merged" && lookup.pr.state !== "merged";
    const changed = lookup.kind === "found" && !stale && this.store.recordLookup(taskId, lookup);
    this.store.setPrNotice(null);
    this.prClock.looked(taskId, changed ? "changed" : "unchanged");
    return { task: this.store.getTask(taskId), error: null };
  }

  /**
   * One sweep of the PRs the board keeps fresh, whose timing `PrPollClock` decides. One lookup at a time, each
   * through `refreshPullRequest`. A task already being looked up is skipped: that lookup counts as this one.
   */
  async pollPullRequests(finder: PrFinder): Promise<void> {
    for (const { id, pending } of this.store.polledPrTasks()) {
      if (this.prClock.held()) return;
      if (this.refreshing.has(id) || !this.prClock.due(id, pending)) continue;
      // Quiet by design (the last known values stay), and a task deleted mid-sweep mustn't end it.
      await this.refreshPullRequest(finder, id).catch(() => undefined);
    }
  }

  /**
   * On a track that merges on its own, a task whose PR closed without merging is over (FEAT-430): its running
   * agents stop and it goes to Done, whose actions run. Reads only what lookups recorded, so a sweep after a restart
   * still ends it. A merge in flight decides for itself; a task a project run holds waits for the next sweep.
   */
  async endClosedPrTasks(gateway: AgentGateway): Promise<void> {
    let failure: unknown;
    for (const id of this.store.closedPrTasks()) {
      const task = this.store.getTask(id);
      if (!this.tracks.find(task.trackId)?.merges || this.merging.has(id)) continue;
      try {
        this.store.assertNoProjectRun(id);
        await this.stopRunningAgents(gateway, id);
        await this.enterStep(gateway, id, DONE.id, "workflow", { runAutomation: true, doneActions: true });
      } catch (err) {
        // Held (a project run) or gone mid-sweep: the next sweep tries again. Anything else reaches the caller's log,
        // once the other tasks have had their turn.
        if (!(err instanceof ProjectRunError || err instanceof DeployRunningError || err instanceof TaskNotFoundError)) failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  async approve(gateway: AgentGateway, taskId: string): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    const task = this.requireGate(taskId);
    this.store.setGate(task.id, null, `Approved ${this.stepName(task)}`);
    await this.advance(gateway, task.id, "done");
    return this.store.getTask(task.id);
  }

  /**
   * At an approval gate: sends feedback to the step's agent, which keeps working in the same step.
   * In a human step with a changes step (Tests & QA → Build): sends it to the agent that wrote the code,
   * and the task goes back to that step. With `skipReview` (the default) its `done` returns straight here.
   * With `resolveConflicts` it's a conflict resolution instead: its verdict decides whether `done` returns here.
   */
  async requestChanges(
    gateway: AgentGateway,
    taskId: string,
    feedback: string,
    /** `prBase`: the PR's current base branch, which a conflict resolution rebases onto over the stored one. */
    options: { skipReview?: boolean; resolveConflicts?: boolean; prBase?: string } = {},
  ): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    const task = this.store.getTask(taskId);
    if (task.gate === "approval") {
      const agent = this.stepAgent(task);
      if (!agent) throw new Error("No agent in this step to send feedback to.");
      await gateway.send(agent.agentId, feedback);
      this.store.setGate(task.id, null, `Changes requested: ${feedback.trim().split("\n")[0]}`);
      return this.store.getTask(task.id);
    }
    return this.requestChangesFromHumanStep(gateway, task, feedback, options.skipReview ?? true, options.resolveConflicts ?? false, options.prBase);
  }

  /**
   * Replies to the pending questions the task's ball shows, as `seen` by the developer. Refused when the
   * agent no longer waits on exactly those. The agent counts as working at once, so the questions can't be
   * answered twice before its turn starts.
   */
  async answerQuestions(gateway: AgentGateway, taskId: string, seen: readonly Question[], answers: readonly Answer[]): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    if (this.answering.has(taskId)) throw new Error(STALE_QUESTIONS);
    this.answering.add(taskId);
    try {
      return await this.sendAnswers(gateway, taskId, seen, answers);
    } finally {
      this.answering.delete(taskId);
    }
  }

  private async sendAnswers(gateway: AgentGateway, taskId: string, seen: readonly Question[], answers: readonly Answer[]): Promise<TaskView> {
    const pending = this.store.pendingQuestions(taskId);
    if (!pending?.replyTo || JSON.stringify(pending.questions) !== JSON.stringify(seen)) throw new Error(STALE_QUESTIONS);
    if (pending.replyTo === "prompt") {
      const { requestId, headers } = pending.prompt!;
      const read = promptAnswers(headers, answers);
      if ("error" in read) throw new Error(read.error);
      if (!(await gateway.answerPrompt(pending.agentId, requestId, read.answers))) throw new Error(STALE_QUESTIONS);
      // Paseo took a moment: the agent may have asked again or ended its turn, and that newer state stands.
      const agent = this.store.agent(pending.agentId);
      if (agent?.state === "permission" && agent.wait?.prompt?.requestId === requestId) this.store.setAgentState(pending.agentId, "working");
      this.store.note(taskId, "reply", "Answered the question prompt");
      return this.store.getTask(taskId);
    }
    const text = replyMessage(answers);
    if (!text) throw new Error("Answer at least one question.");
    const stateSeq = this.store.stateSeq(pending.agentId);
    await gateway.send(pending.agentId, text);
    // Paseo took a moment: the agent may have asked again, ended its turn or started one, and that newer state stands.
    if (this.store.stateSeq(pending.agentId) === stateSeq) {
      this.store.staleOutcome(pending.agentId);
      this.store.setAgentState(pending.agentId, "working");
    }
    const count = answers.filter((a) => answerText(a)).length;
    this.store.note(taskId, "reply", `Answered ${count} ${count === 1 ? "question" : "questions"}`, text);
    return this.store.getTask(taskId);
  }

  /**
   * Answers the task's plan approval or permission request `requestId`, as the developer saw it. The response is
   * built here from the request the tracker recorded, never from the client's word. One answer per task at a time.
   */
  async respondPermission(gateway: AgentGateway, taskId: string, requestId: string, choice: RequestChoice, note?: string): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    if (this.answering.has(taskId)) throw new Error(STALE_REQUEST);
    this.answering.add(taskId);
    try {
      const pending = this.store.pendingRequest(taskId);
      if (pending?.request.requestId !== requestId) throw new Error(STALE_REQUEST);
      const { request } = pending;
      const plan = request.kind === "plan";
      // With the provider's own choices only one of them answers; without, only the default pair does.
      if (typeof choice === "string" && request.actions.length) throw new Error("Pick one of the agent's choices.");
      const action = typeof choice === "string" ? null : request.actions.find((a) => a.id === choice.actionId);
      if (action === undefined) throw new Error(STALE_REQUEST);
      const behavior = action?.behavior ?? (choice === "allow" ? "allow" : "deny");
      if (request.cut && behavior === "allow") throw new Error("This request is too long to allow here. Answer it in the session.");
      const selected = action ? { selectedActionId: action.id } : {};
      // Only a plan's refusal carries a note: a denied tool use is refused plainly, and the agent carries on.
      const message = plan ? note?.trim() || undefined : undefined;
      const response: PermissionResponse = behavior === "allow" ? { behavior, ...selected } : { behavior, ...selected, ...(message ? { message } : {}) };
      if (!(await gateway.respondToPermission(pending.agentId, requestId, response))) throw new Error(STALE_REQUEST);
      // Paseo took a moment: the agent may have asked again or ended its turn, and that newer state stands.
      const agent = this.store.agent(pending.agentId);
      if (agent?.state === "permission" && agent.wait?.request?.requestId === requestId) this.store.setAgentState(pending.agentId, "working");
      // The timeline keeps a short line: the task's Your move had the whole request.
      const line = [request.tool, request.summary && requestLine(request.summary)].filter(Boolean).join(" · ");
      const label = line.length > TIMELINE_LABEL_MAX ? `${line.slice(0, TIMELINE_LABEL_MAX - 1)}…` : line;
      const allowed = behavior === "allow";
      const summary = plan ? (allowed ? "Approved the plan" : "Asked to keep planning") : `${allowed ? "Allowed" : "Denied"}: ${label}`;
      this.store.note(taskId, "reply", action ? `${summary} (${action.label})` : summary, (!allowed && message) || null);
      return this.store.getTask(taskId);
    } finally {
      this.answering.delete(taskId);
    }
  }

  private async requestChangesFromHumanStep(
    gateway: AgentGateway,
    task: TaskView,
    feedback: string,
    skipReview: boolean,
    resolveConflicts: boolean,
    prBase: string | undefined,
  ): Promise<TaskView> {
    this.store.assertNoProjectRun(task.id);
    const track = this.track(task);
    const human = this.step(track, task.stepId);
    const changes = !isAgentStep(human) && human.changes ? findStep(track, human.changes) : undefined;
    if (!changes?.prompt) throw new Error(`${human.name} has no Request changes.`);
    // Skip Review skips only Review: the run's done goes on through any script step (Run tests) and
    // Review's own done target (QA, then back here), not straight back (decision 28).
    const detour = requestDetour(track, human);
    const returnTo = detour?.returnTo.id ?? null;
    const firstLine = feedback.trim().split("\n")[0];
    if (resolveConflicts) {
      this.store.note(task.id, "human", `Conflict resolution requested in ${human.name}: ${firstLine}${detour ? ` · ${detour.skipped.name} if needed` : ""}`);
    } else {
      const via = detour ? (skipReview ? ` · ${detour.skipped.name} skipped` : ` · through ${detour.skipped.name}`) : "";
      this.store.note(task.id, "human", `Changes requested in ${human.name}: ${firstLine}${via}`);
    }
    // A conflict resolution keeps the detour, but `advance` only takes it once the verdict says trivial.
    const request: RunRequest = resolveConflicts
      ? { from: human.id, returnTo, feedback, resolution: "pending" }
      : { from: human.id, returnTo: skipReview ? returnTo : null, feedback };
    // Entering the changes step stops whatever this step's hooks still run (a recording would race the
    // changes), and the feedback waits for the changes step's own hooks.
    const rework = { via: resolveConflicts ? ("conflict" as const) : ("request-changes" as const), from: human.id, text: feedback, ...(prBase ? { prBase } : {}) };
    return (await this.enter(gateway, task.id, changes.id, "you", { runAutomation: true, doneActions: true, work: { rework, request } })).task;
  }

  /**
   * Delivers the feedback an entry brought in, once the step's hooks have finished: to the session
   * that wrote the code, else a fresh agent. A Request changes or a conflict resolution nobody received
   * sends the task back to the human step it came from, and throws, so a form still open keeps your text.
   */
  private async deliverRework(gateway: AgentGateway, taskId: string, step: PromptedStep, rework: NonNullable<EntryWork["rework"]>, request: RunRequest | undefined): Promise<void> {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const from = findStep(track, rework.from);
    const fromName = from?.name ?? rework.from;
    const plan = await this.workspacePlan(gateway, task, track);
    const { base } = plan;
    const workspace = this.workspaceKind(task, track);
    // Only the checks are rendered: the block around them carries your feedback, which stays as written.
    const values = await this.valuesFor(task, CHECKS_PROMPT);
    // The rework still goes out, with the fallback checks; the timeline says why they're unset.
    if (values.broken) this.store.note(task.id, "automation", `${values.problem}; the ${step.name} agent finds the project's checks itself.`);
    const checks = renderPrompt(CHECKS_PROMPT, track, { ...task, prevOutcome: null, base, outcomes: {}, ...values });
    if (rework.via === "send-back") {
      const definition = `# ${task.key} ${task.title}\n\n${refsToPaths(task.description, this.files(task.id))}\n\n(Definition version ${this.store.definitionVersion(task.id).number}.)`;
      const block = (card: string | null) => sendBackPrompt({ from: fromName, reason: rework.text, pr: task.pr, base, definition: card, workspace, checks });
      try {
        // A continued session's copy of the card may be stale; a fresh agent reads it in its step prompt.
        await this.rework(gateway, task, track, step, block(definition), { ...plan, freshBlock: block(null) });
      } catch (err) {
        this.store.note(task.id, "automation", `Couldn't start the ${step.name} agent: ${errorMessage(err)}`);
      }
      return;
    }
    const block =
      rework.via === "conflict"
        ? conflictResolutionPrompt({ humanStepName: fromName, feedback: rework.text, base: rework.prBase ?? base, checks })
        : changeRequestPrompt({ humanStepName: fromName, feedback: rework.text, pr: task.pr, base, followUp: task.pr?.state === "merged", workspace, checks });
    try {
      await this.rework(gateway, task, track, step, block, { ...(request ? { request } : {}), ...plan });
    } catch (err) {
      // Nobody has the feedback: the task goes back to you, and the error keeps your text in the form to send again.
      const message = `Couldn't start the ${step.name} agent: ${errorMessage(err)}`;
      this.store.note(task.id, "automation", `${message}. Back to ${fromName}; your feedback wasn't sent.`);
      if (this.store.getTask(task.id).stepId === step.id) this.store.moveTask(task.id, rework.from, "workflow");
      throw new Error(message);
    }
  }

  /**
   * Hands `block` to the agent that wrote the code, for `step` to rework: the session that last ran
   * `step`, else the one that ran the step it continues. A fresh agent doesn't know the code, so it
   * gets the step's own prompt with the block appended. Throws when that fresh start fails.
   */
  private async rework(
    gateway: AgentGateway,
    task: TaskView,
    track: PromptedTrack,
    step: PromptedStep,
    block: string,
    /** `freshBlock`: what a fresh agent gets appended instead of `block`. */
    options: { request?: RunRequest; base: string | null; createsWorktree: boolean; checkoutBranch?: string; previousBranch?: string | null; freshBlock?: string },
  ): Promise<TaskView> {
    const { request, base, createsWorktree, checkoutBranch, previousBranch } = options;
    const own = this.store.lastAgentForStep(task.id, step.id);
    const source = !own && step.continues && !this.stepSet(task, step) ? this.store.lastAgentForStep(task.id, step.continues) : null;
    const fromName = source ? stepLabel(track, step.continues!) : step.name;
    // A conflict resolution takes its detour only once its verdict says trivial, so its footer keeps the usual route.
    const returnTo = request?.returnTo && request.resolution !== "pending" ? findStep(track, request.returnTo) : undefined;
    const doneTo = returnTo && detourStep(track, step, returnTo);
    const footer = outcomeInstructions({ routes: routeSummary(track, step, { doneTo }) });
    const continued = await this.continueSession(gateway, task, step, own ?? source, fromName, block + footer, request);
    if (continued) return continued.task;

    const prompt = (await this.stepPrompt(task, track, step, base, { append: options.freshBlock ?? block, doneTo, strict: true, feedback: request?.feedback }))!;
    await this.startFresh(gateway, task, track, step, prompt, { createsWorktree, base, checkoutBranch, previousBranch, request });
    return this.store.getTask(task.id);
  }

  /**
   * `close_research` (decision 18): a bot finishes a Research or Spike task's Decide, as Done with Decide does.
   * Throws, changing nothing, unless that takes the task straight to Done with nothing running or open on it.
   */
  async closeResearch(gateway: AgentGateway, taskId: string, close: ResearchClose): Promise<TaskView> {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const refuse = (why: string): never => {
      throw new Error(`${task.key} ${why}; nothing changed.`);
    };
    if (task.archivedAt) refuse("is archived");
    if (track.id !== "research" && track.id !== "spike") refuse(`is on ${track.name}: only Research and Spike tasks can be closed this way`);
    if (task.stepId !== "decide") refuse(`is in ${this.stepName(task)}, not Decide`);
    if (routeTarget(track, this.step(track, task.stepId), "done")?.id !== DONE.id) refuse("doesn't go from Decide to Done on its track");
    if (task.pr?.state === "open" || task.pr?.state === "draft") refuse(`has an open PR (#${task.pr.number})`);
    if (task.parked && !close.handedOver) refuse("is parked by the developer");
    const busy = this.store.busyWith(task);
    if (busy) refuse(busy);
    // A second close arriving meanwhile finds the task starting work, and is refused.
    return this.store.whileStarting(taskId, () => this.completeHumanStep(gateway, taskId, close));
  }

  /** You finished a human step (Tests & QA, Decide), or a bot did (`close`): the task follows the step's `done` route. */
  async completeHumanStep(gateway: AgentGateway, taskId: string, close?: ResearchClose): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    const task = this.store.getTask(taskId);
    const step = this.step(this.track(task), task.stepId);
    if (!isHumanStep(step)) throw new Error(`${step.name} isn't a step you complete yourself.`);
    this.store.assertNoProjectRun(task.id);
    this.assertHooksFinished(task);
    if (close) this.store.note(task.id, "closed", `Closed by ${close.by.name}${close.handedOver ? " (handed over by you)" : ""}: ${close.outcome}`, null, { kind: "agent", id: close.by.agentId });
    else this.store.note(task.id, "human", `You finished ${step.name}`);
    await this.advance(gateway, task.id, "done");
    return this.store.getTask(task.id);
  }

  /**
   * What Merge PR's "Are you sure?" shows: the task's PR and its repository, looked up on GitHub now. In a merge step
   * that didn't run (Run Merge), the judged commit and the merge step's own refusal, by the same checks.
   */
  async prepareMerge(gateway: AgentGateway, taskId: string): Promise<MergeConfirmation> {
    if (this.inMergeStep(taskId)) {
      const check = await this.mergeCheck(gateway, taskId, false);
      if (!check.view) throw new Error(`Can't merge: ${check.refused}`);
      const confirmation = mergeConfirmation(check.view);
      return { ...confirmation, headSha: check.refused === null ? check.sha : confirmation.headSha, blockedReason: check.refused ?? confirmation.blockedReason, deletesBranch: await this.deletesBranchAfterMerge(), mergeStep: true };
    }
    const { task, prNumber } = this.requireMergeStep(taskId);
    return { ...(await prepareMerge(this.ghDirectory(task), prNumber, this.gh)), deletesBranch: await this.deletesBranchAfterMerge(), mergeStep: false };
  }

  /** Whether the task is in a merge step, on a track that merges on its own. */
  private inMergeStep(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    const track = this.tracks.find(task.trackId);
    const step = track && findStep(track, task.stepId);
    return !!track?.merges && !!step && isMergeStep(step);
  }

  /**
   * Merges the task's PR at `confirmed.headSha`, the head you confirmed, then finishes the step as Done
   * with does (decision 44). A refused merge leaves the task where it is, with a timeline note.
   */
  startMerge(gateway: AgentGateway, taskId: string, confirmed: MergeStart): Promise<TaskView> {
    // Archiving waits for the merge, so its Done move doesn't fail on a task archived meanwhile.
    return this.store.whileStarting(taskId, () => this.merge(gateway, taskId, confirmed));
  }

  private async merge(gateway: AgentGateway, taskId: string, confirmed: MergeStart): Promise<TaskView> {
    if (this.merging.has(taskId)) throw new Error("This task's PR is already merging.");
    this.merging.add(taskId);
    try {
      if (this.inMergeStep(taskId)) return await this.runMerge(gateway, taskId, confirmed);
      const { task, prNumber } = this.requireMergeStep(taskId);
      const directory = this.ghDirectory(task);
      const fresh = await prepareMerge(directory, prNumber, this.gh);
      // gh takes seconds: the task may have left the step meanwhile, and a merge you can no longer
      // see on the card would surprise you.
      if (this.requireMergeStep(taskId).prNumber !== prNumber) throw new Error("The task's PR changed since you confirmed. Confirm again.");
      // GitHub checks the head (--match-head-commit), not the base or the method: those are checked here.
      if (fresh.baseBranch !== confirmed.baseBranch || fresh.method !== confirmed.method) throw new Error("Changed since you confirmed. Confirm again.");
      const method = fresh.method;
      if (!method) throw new Error("The repository allows no merge method.");
      try {
        await this.mergeAndRecord(gateway, taskId, { prNumber, method, headSha: confirmed.headSha, headBranch: fresh.headBranch, baseBranch: fresh.baseBranch }, `Merged PR #${prNumber} (${method})`);
      } catch (err) {
        this.store.note(taskId, "pr", `Merge failed: ${errorMessage(err).split("\n")[0]}`);
        throw err;
      }
      // Merged, but a task moved during the merge stays where you put it.
      if (this.store.getTask(taskId).stepId !== task.stepId) return this.store.getTask(taskId);
      return await this.completeHumanStep(gateway, taskId);
    } finally {
      this.merging.delete(taskId);
    }
  }

  /**
   * Run Merge: a merge step that didn't run merges once you confirm, by the checks it would have run on its own,
   * then routes `done`. A refusal throws, leaving the task where it is with a timeline note.
   */
  private async runMerge(gateway: AgentGateway, taskId: string, confirmed: MergeStart): Promise<TaskView> {
    const { trackId, stepId } = this.store.getTask(taskId);
    const refuse = (reason: string): never => {
      this.store.note(taskId, "pr", `Not merged: ${reason}`);
      throw new Error(reason);
    };
    const check = await this.mergeCheck(gateway, taskId, false);
    if (check.refused !== null) return refuse(check.refused);
    // GitHub checks the head (--match-head-commit), not the base or the method: those are checked here.
    if (check.sha !== confirmed.headSha || check.view.pr.baseRefName !== confirmed.baseBranch || check.view.method !== confirmed.method) return refuse("Changed since you confirmed. Confirm again.");
    // The lookups take seconds: a task moved off the step meanwhile mustn't merge.
    const now = this.store.getTask(taskId);
    if (now.trackId !== trackId || now.stepId !== stepId) throw new Error("The task left the merge step.");
    const { view, sha } = check;
    const method = view.method!;
    try {
      await this.mergeAndRecord(gateway, taskId, { prNumber: view.pr.number, method, headSha: sha, headBranch: view.pr.headRefName, baseBranch: view.pr.baseRefName }, `Merged PR #${view.pr.number} (${method})`);
    } catch (err) {
      this.store.note(taskId, "pr", `Merge failed: ${errorMessage(err).split("\n")[0]}`);
      throw err;
    }
    // Merged, but a task moved during the merge stays where you put it.
    const after = this.store.getTask(taskId);
    if (after.trackId !== trackId || after.stepId !== stepId) return after;
    this.store.recordMergeOutcome(taskId, stepId, { kind: "done", message: `Merged PR #${view.pr.number}` });
    await this.advance(gateway, taskId, "done");
    return this.store.getTask(taskId);
  }

  /**
   * Merges the PR at `headSha` (GitHub refuses a moved head), records it as merged with one timeline event worded
   * `line`, then deletes its remote branch when the setting says so. A refused merge throws and records nothing.
   */
  private async mergeAndRecord(gateway: AgentGateway, taskId: string, m: { prNumber: number; method: MergeMethod; headSha: string; headBranch: string; baseBranch: string }, line: string): Promise<void> {
    await mergePullRequest(this.ghDirectory(this.store.getTask(taskId)), m.prNumber, m.method, m.headSha, this.gh);
    // Recorded straight away rather than looked up: GitHub just said so, and a lookup can fail.
    const pr = this.store.getTask(taskId).pr;
    if (pr?.number === m.prNumber) this.store.recordPullRequest(taskId, { ...pr, state: "merged" }, line);
    else this.store.note(taskId, "pr", line);
    // The PR merged whatever happened to the task meanwhile, so its branch has served its purpose. The directory is
    // looked up again: a task moved to Done during the merge may have lost its worktree.
    if (await this.deletesBranchAfterMerge()) await deleteBranchWithNote(this.store, gateway, taskId, this.ghDirectory(this.store.getTask(taskId)), m.headBranch, "remote", m.headSha, m.baseBranch);
  }

  /**
   * A merge step's own work (FEAT-430): merges the task's PR the way Merge PR does, only when `autoMergeRefusal`
   * finds nothing against it, at the worktree's HEAD. That's the commit Judge risk judged: it brought the worktree
   * to the PR's head, and nothing between it and the merge step moves the worktree. Then `done`; otherwise a note
   * and `issues` with the reason.
   */
  private async mergeOnItsOwn(gateway: AgentGateway, taskId: string): Promise<void> {
    if (this.merging.has(taskId)) return;
    this.merging.add(taskId);
    let refused: string | null;
    const { trackId, stepId } = this.store.getTask(taskId);
    try {
      refused = await this.mergeIfAllowed(gateway, taskId);
    } catch (err) {
      refused = errorMessage(err).split("\n")[0]!;
    } finally {
      this.merging.delete(taskId);
    }
    // A task moved during the merge stays where it was put, also on another track's step of the same id.
    const now = this.store.getTask(taskId);
    if (now.trackId !== trackId || now.stepId !== stepId) return;
    this.store.recordMergeOutcome(taskId, stepId, refused === null ? { kind: "done", message: `Merged PR #${now.pr?.number} on its own` } : { kind: "issues", message: refused });
    if (refused === null) {
      await this.advance(gateway, taskId, "done");
      return;
    }
    this.store.note(taskId, "pr", `Not merged on its own: ${refused}`);
    await this.advance(gateway, taskId, "issues", undefined, refused);
  }

  /** Merges the task's PR when nothing is against it: null once merged, else why not. Throws gh's refusal of the merge. */
  private async mergeIfAllowed(gateway: AgentGateway, taskId: string): Promise<string | null> {
    const task = this.store.getTask(taskId);
    const check = await this.mergeCheck(gateway, taskId);
    if (check.refused !== null) return check.refused;
    const { view, sha } = check;
    const method = view.method!;
    // The lookups take seconds: a task moved off the step meanwhile was pulled back, and mustn't merge.
    const now = this.store.getTask(taskId);
    const track = this.tracks.find(now.trackId);
    const step = track && findStep(track, now.stepId);
    if (now.trackId !== task.trackId || now.stepId !== task.stepId || !track?.merges || !step || !isMergeStep(step)) return "the task left the merge step";
    await this.mergeAndRecord(gateway, taskId, { prNumber: view.pr.number, method, headSha: sha, headBranch: view.pr.headRefName, baseBranch: view.pr.baseRefName }, `Merged PR #${view.pr.number} on its own (${method})`);
    return null;
  }

  /**
   * Every rule a merge step merges by (`autoMergeRefusal`), checked against GitHub and the worktree now:
   * the refusal, or the PR as GitHub has it and the commit that may merge.
   */
  private async mergeCheck(gateway: AgentGateway, taskId: string, patient = true): Promise<{ refused: string; view?: MergeView } | { refused: null; view: MergeView; sha: string }> {
    const pr = this.store.getTask(taskId).pr;
    if (!pr) return { refused: "the task has no PR" };
    const directory = this.store.workspaceDir(taskId);
    const head = directory ? (await gateway.readWorktree(directory, this.store.baseBranch(taskId))).head : null;
    let view = await readMergeView(this.ghDirectory(this.store.getTask(taskId)), pr.number, this.gh);
    // GitHub recomputes every open PR's mergeability when the base moves, so a PR reads UNKNOWN for some
    // seconds after another one merged: several Dependabot tasks reaching Merge together is exactly that.
    // Run Merge doesn't wait: you can confirm again.
    for (let tries = 0; patient && view.pr.mergeable === "UNKNOWN" && tries < 6; tries++) {
      await this.pause(5_000);
      view = await readMergeView(this.ghDirectory(this.store.getTask(taskId)), pr.number, this.gh);
    }
    const judged = this.store.judgedCommit(taskId);
    const track = this.track(this.store.getTask(taskId));
    const refused =
      autoMergeRefusal(view, { createdForPr: this.store.adoptedBranch(taskId) !== null, prNumber: pr.number, base: this.store.baseBranch(taskId), authors: mergeAuthors(track), trackName: track.name, worktreeHead: head, judged }) ??
      (directory ? null : "the task has no worktree, so there's no judged commit");
    if (refused) return { refused, view };
    // `autoMergeRefusal` refuses without a judged commit, so there's one here.
    return { refused: null, view, sha: (judged as { sha: string }).sha };
  }

  /** The task, when its current step offers Merge PR (the rule is `humanStep`'s), and the PR's number. */
  private requireMergeStep(taskId: string): { task: TaskView; prNumber: number } {
    const task = this.store.getTask(taskId);
    this.assertHooksFinished(task);
    const track = this.track(task);
    const step = this.step(track, task.stepId);
    const merge = humanStep(track, task)?.merge;
    if (merge) return { task, prNumber: merge.prNumber };
    if (!isHumanStep(step) || step.deploy) throw new Error(`${step.name} has no Merge PR.`);
    throw new Error("The task has no open PR to merge.");
  }

  /** gh finds the repository from the directory: the task's worktree, else the project's checkout. */
  private ghDirectory(task: TaskView): string {
    return this.store.workspaceDir(task.id) ?? task.projectPath;
  }

  /**
   * What a `confirm: true` script's "Run…" shows: its command rendered as it would run now (from the
   * main checkout's project file for an `in: project` one), with the PR looked up again and the branch
   * read from the worktree. Null once no confirm script of the task waits: that's no failure.
   */
  async prepareHook(gateway: AgentGateway, taskId: string): Promise<HookConfirmation | null> {
    if (!this.confirmWaiting(taskId)) return null;
    const { task } = await this.refreshPullRequest(gateway, taskId).catch(() => ({ task: this.store.getTask(taskId) }));
    const directory = this.store.workspaceDir(taskId);
    const branch = directory ? await gateway.currentBranch(directory) : null;
    // The lookups take seconds: the task may have moved on meanwhile.
    const action = this.confirmWaiting(taskId);
    if (!action) return null;
    // A port remembered from a confirmation you canceled may have been taken since: the command would fail on it.
    const kept = this.confirmPorts.get(taskId);
    if (kept === undefined || !(await portFree(kept))) {
      const fresh = await freePort();
      // Another ask for the task may have picked one meanwhile: the first wins, so both show the same command.
      const now = this.confirmPorts.get(taskId);
      this.confirmPorts.set(taskId, now !== undefined && now !== kept ? now : fresh);
    }
    const port = this.confirmPorts.get(taskId)!;
    const needed = await this.valuesFor(task, action.command, !!action.inProject, port);
    if (needed.problem) throw new Error(needed.problem);
    const holder = action.inProject ? this.store.projectSlotHolder(task.projectPath) : null;
    return {
      name: actionName(action),
      command: renderScript(action.command, needed.commands),
      cwd: action.inProject ? task.projectPath : (directory ?? task.projectPath),
      timeoutMinutes: action.timeoutMinutes,
      env: deployEnv(this.store, task, { branch, pr: task.pr }),
      warnings: task.pr ? [] : ["No PR found for this task"],
      waitingFor: holder && holder.taskId !== taskId ? { taskId: holder.taskId, key: holder.key, title: holder.title } : null,
    };
  }

  /** Runs the confirm script the task waits on, as you confirmed it: refused when anything you were shown has changed, or the project's slot is taken. */
  runHook(gateway: AgentGateway, taskId: string, confirmed: ConfirmedScript): Promise<TaskView> {
    return this.store.whileStarting(taskId, async () => {
      this.store.assertNotArchived(taskId);
      const current = await this.prepareHook(gateway, taskId);
      if (!current) throw new Error("No script is waiting for you to run it.");
      const shown = (c: ConfirmedScript) => JSON.stringify([c.command, c.cwd, c.timeoutMinutes, c.env]);
      if (shown(current) !== shown(confirmed)) throw new Error("Changed since you confirmed. Confirm again.");
      const holder = current.waitingFor && this.store.projectSlotHolder(this.store.getTask(taskId).projectPath);
      if (holder) throw new ProjectSlotTakenError(holder);
      this.confirmRuns.add(taskId);
      try {
        await this.hooks.act(gateway, taskId, "run");
      } finally {
        this.confirmRuns.delete(taskId);
      }
      // A Retry asks again, with a port that's free then.
      this.confirmPorts.delete(taskId);
      return this.store.getTask(taskId);
    });
  }

  /** The confirm script the task's hooks wait on for your click, if any. */
  private confirmWaiting(taskId: string): Extract<DoneAction, { kind: "command" }> | null {
    const wrapup = this.store.currentWrapup(taskId);
    const action = wrapup?.actions[wrapup.position];
    return wrapup?.state === "held" && wrapup.detail === WAITING_FOR_YOU && action?.kind === "command" && action.confirm ? action : null;
  }

  /**
   * What Deploy's "Are you sure?" shows, with the PR looked up again and the branch read from the worktree.
   * Nothing once the task has left Deploy: the refresh after a move still asks, and that's no failure.
   */
  async prepareDeploy(gateway: AgentGateway, taskId: string): Promise<DeployConfirmation | null> {
    const before = this.deployStepTask(taskId);
    if (!before) return null;
    const { task, facts } = await this.lookUpDeployFacts(gateway, before);
    return this.deployStepTask(taskId) ? this.deploys.prepare(task, facts) : null;
  }

  /** Runs the project's deploy recipe for the task, as you confirmed it (Deploy, or Retry). */
  async startDeploy(gateway: AgentGateway, taskId: string, confirmed: { command: string; timeoutMinutes: number; env: EnvVar[] }): Promise<TaskView> {
    return this.store.whileStarting(taskId, async () => {
      this.assertHooksFinished(this.store.getTask(taskId));
      const { task, facts } = await this.deployFacts(gateway, taskId);
      this.deploys.start(task, facts, confirmed);
      return this.store.getTask(taskId);
    });
  }

  /**
   * Before every step change and a delete: the step's running hook stops, and so does its running
   * script, a failed run. Refused while the task runs something in its project's main checkout: stopping
   * that would leave it half done.
   */
  async leaving(gateway: AgentGateway, taskId: string): Promise<void> {
    this.store.assertNoProjectRun(taskId);
    await this.hooks.leaving(gateway, taskId);
    if (!this.scripts.running(taskId)) return;
    // Read without `track()`, which throws: a task whose track is gone can still be moved or deleted.
    const task = this.store.getTask(taskId);
    this.scripts.stop(taskId, { left: stepLabel(this.tracks.find(task.trackId), task.stepId) });
  }

  /** Stop deploy: the result is unknown, and the task and the project's slot are free again. A script step's run stops as a failed run. */
  stopDeploy(taskId: string): TaskView {
    if (this.store.currentDeploy(taskId)?.kind === "script") this.scripts.stop(taskId, "you");
    else this.deploys.stop(taskId);
    return this.store.getTask(taskId);
  }

  /**
   * Records the results of finished deploys, checks and Done's command actions. A check that found
   * nothing to deploy moves its task on to Done, and a finished command carries its list on, which
   * need Paseo: without a gateway (at startup) that waits for the next call.
   */
  reconcileDeploys(gateway: AgentGateway | null): Promise<void> {
    // One at a time: the ticker, the board and startup may all ask, and a skip moves its task once.
    const next = this.reconciling.then(async () => {
      const skips = this.deploys.collect();
      // Done's command actions share the runner: their results are recorded now, applied once Paseo is reachable.
      this.hooks.collectRuns();
      this.scripts.collect();
      if (!gateway) return;
      await this.hooks.applyFinishedRuns(gateway);
      for (const result of this.scripts.unrouted()) {
        await this.routeScript(gateway, result).catch((err: unknown) => {
          // Retried on every tick until it routes: the same failure is noted once.
          const note = `Couldn't route ${stepLabel(this.tracks.find(this.store.getTask(result.taskId).trackId), result.stepId)}'s result: ${errorMessage(err)}`;
          if (this.store.events(result.taskId)[0]?.summary !== note) this.store.note(result.taskId, "automation", note);
        });
      }
      for (const { taskId, skip } of skips) {
        // A move that failed leaves the skip pending for the next call, with its note already written.
        const note = `Deploy skipped: ${skip}`;
        if (this.store.events(taskId)[0]?.summary !== note) this.store.note(taskId, "deploy", note);
        await this.advance(gateway, taskId, "done");
      }
    });
    this.reconciling = next.catch(() => undefined);
    return next;
  }

  /** The task's PR looked up again and its branch read from the worktree: what a deploy's environment holds. */
  private async deployFacts(gateway: AgentGateway, taskId: string) {
    const result = await this.lookUpDeployFacts(gateway, this.requireDeployStep(taskId));
    // The lookups take seconds: the task may have left Deploy meanwhile, and a deploy or check started
    // outside it would hold the task there or move it on from the wrong step.
    this.requireDeployStep(taskId);
    return result;
  }

  private async lookUpDeployFacts(gateway: AgentGateway, before: TaskView) {
    const { task } = await this.refreshPullRequest(gateway, before.id).catch(() => ({ task: before }));
    const directory = this.store.workspaceDir(before.id);
    const branch = directory ? await gateway.currentBranch(directory) : null;
    return { task, facts: { branch, pr: task.pr } };
  }

  private deployStepTask(taskId: string): TaskView | null {
    const task = this.store.getTask(taskId);
    return this.step(this.track(task), task.stepId).deploy ? task : null;
  }

  private requireDeployStep(taskId: string): TaskView {
    const task = this.deployStepTask(taskId);
    if (task) return task;
    throw new Error(`${this.stepName(this.store.getTask(taskId))} isn't a Deploy step.`);
  }

  /** Discards the step's work: the task goes back to the backlog. */
  async reject(gateway: AgentGateway, taskId: string): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    const task = this.requireGate(taskId);
    this.store.setGate(task.id, null, `Rejected ${this.stepName(task)}`);
    return this.enterStep(gateway, task.id, BACKLOG.id, "you", { runAutomation: false, doneActions: true });
  }

  /**
   * A manual move. Entering a step with agent work starts its agent unless `runAutomation` is off.
   * Entering Done runs its actions after the snapshot unless `doneActions` is off: then they're
   * recorded as not run. With `trackId` the task changes track too, keeping its workspace, sessions
   * and outcomes (decision 45).
   */
  async move(
    gateway: AgentGateway,
    taskId: string,
    stepId: string,
    options: { stopRunning: boolean; runAutomation: boolean; doneActions?: boolean; trackId?: string },
  ): Promise<TaskView> {
    this.store.assertNotArchived(taskId);
    const before = this.store.getTask(taskId);
    const trackId = options.trackId ?? before.trackId;
    if (trackId === before.trackId && before.stepId === stepId) return before;
    // Check the target before stopping anything, so a bad move leaves the task as it was.
    const target = this.tracks.find(trackId);
    if (!target) throw new Error(`Unknown track: ${trackId}`);
    if (!findStep(target, stepId)) throw new Error(`Step ${stepId} is not in track ${trackId}`);
    // As at creation: a merge step merges only the PR its task was created for on that track.
    if (trackId !== before.trackId && target.merges) throw new Error(`${target.name} merges PRs on its own, so its tasks come only from PRs it adopts`);
    // Checked before stopping agents: a refused move changes nothing.
    this.store.assertNoProjectRun(taskId);
    if (before.stepId === DONE.id) await this.lookUpClosedPr(gateway, before);
    if (options.stopRunning) await this.stopRunningAgents(gateway, taskId);
    return this.enterStep(gateway, taskId, stepId, "you", {
      runAutomation: options.runAutomation,
      doneActions: options.doneActions ?? true,
      trackId,
      byHand: true,
    });
  }

  /**
   * A task leaving Done whose PR closed, on a track that merges on its own, has its PR looked up again: polling stopped
   * when it closed, so a PR reopened since would still read closed and the next sweep would end the task again.
   */
  private async lookUpClosedPr(gateway: AgentGateway, task: TaskView): Promise<void> {
    const pr = task.pr;
    if (pr?.state !== "closed" || !this.tracks.find(task.trackId)?.merges) return;
    try {
      const found = await gateway.pullRequestByNumber(task.projectPath, pr.number);
      if (found && found.state !== "closed") this.store.recordPullRequest(task.id, { ...pr, state: found.state });
    } catch (err) {
      this.store.note(task.id, "pr", `Couldn't look up PR #${pr.number}: ${errorMessage(err)}. If it reads closed, the next sweep sends the task back to Done.`);
    }
  }

  /** Stops the agents at work in the task's step. A failed stop doesn't refuse anything, but the timeline says the agent may still be at work. */
  private async stopRunningAgents(gateway: AgentGateway, taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    const running = this.store.agentsForTask(taskId).filter((a) => a.stepId === task.stepId && (a.state === "working" || a.state === "permission"));
    const step = stepLabel(this.tracks.find(task.trackId), task.stepId);
    await Promise.all(running.map((a) => gateway.stop(a.agentId).catch((err) => this.store.note(taskId, "automation", `Couldn't stop the ${step} agent: ${errorMessage(err)}; stop it in its session`))));
  }

  /**
   * Follows the step's route for this outcome (`done` defaults to the next step). A run you
   * requested with Skip Review returns its `done` to the human step it came from instead, once; a
   * conflict resolution does only when its verdict is trivial.
   * `agentId` is the agent whose turn ended: its own run decides, even if another agent ran the step since.
   */
  private async advance(gateway: AgentGateway, taskId: string, kind: OutcomeKind, agentId?: string, reason = "", work?: EntryWork): Promise<EntryResult | undefined> {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const from = this.step(track, task.stepId);
    const run = kind === "done" ? this.store.lastRun(task.id, from.id, agentId) : null;
    // An optional script step skipped on the way has no run of its own: the detour comes with the entry.
    let returnTo = run?.returnTo ?? work?.request?.returnTo;
    if (run?.resolution === "pending") {
      // Read from the stored report, so an approval gate's later `done` (no message passed) reads it too.
      const { trivial, summary } = conflictVerdict(this.store.agent(run.agentId)?.report?.message ?? null);
      this.store.settleResolution(task.id, from.id, run.agentId, trivial ? "trivial" : "review");
      const first = summary.split("\n").find((l) => l.trim()) ?? "";
      const verdict = trivial ? "Conflicts resolved (trivial)" : "Conflicts resolved: needs re-review";
      this.store.note(task.id, "automation", first ? `${verdict}: ${first.trim()}` : verdict);
      if (!trivial) returnTo = null;
    }
    const target = returnTo ? findStep(track, returnTo) : undefined;
    const detour = target && detourStep(track, from, target);
    const routed = detour ? detour.id : from.routes?.[kind];
    const next = detour ?? routeTarget(track, from, kind);
    if (!next) return;
    // A request's detour is yours, not a loop: it never counts toward the cap.
    if (routed && !detour && hasOwnWork(next) && this.store.stepVisits(task.id, next.id) >= MAX_ROUTED_VISITS) {
      this.store.note(task.id, "automation", `Stopped looping: ${next.name} has already run ${MAX_ROUTED_VISITS} times. Over to you.`);
      return;
    }
    const back = sendBackTarget(track, from, kind);
    if (back) {
      await this.sendBack(gateway, task, from, this.step(track, back.id), reason);
      return;
    }
    // A step the detour passes through (Run tests, QA after a skipped Review) runs as part of the request;
    // a script step on the way keeps the detour's target for its own done.
    const requestedFrom = run?.requestedFrom ?? work?.request?.from ?? from.id;
    const request: RunRequest | undefined = detour ? { from: requestedFrom, returnTo: detour === target ? null : target.id, resolution: "detour" } : undefined;
    return (await this.enter(gateway, task.id, next.id, "workflow", { runAutomation: true, doneActions: true, work: { ...work, ...(request ? { request } : {}), routed: true } })).entry;
  }

  /**
   * Review (or any step with a backward route) hands the task back to the step that wrote the
   * code (decision 47). Like Request changes, the session that knows the code reworks it, but the
   * run is routed, so it counts toward the visit cap. A failed start leaves the task there for you.
   */
  private async sendBack(gateway: AgentGateway, task: TaskView, from: Step, to: PromptedStep, reason: string): Promise<void> {
    await this.enterStep(gateway, task.id, to.id, "workflow", {
      runAutomation: true,
      doneActions: true,
      entering: () => this.store.note(task.id, "automation", `Sent back from ${from.name}: ${reason.trim().split("\n")[0]}`),
      work: { rework: { via: "send-back", from: from.id, text: reason } },
    });
  }

  /** The only way into a step: moves the task, then runs what entering that step does. */
  private async enterStep(
    gateway: AgentGateway,
    taskId: string,
    stepId: string,
    by: "you" | "workflow",
    options: EntryOptions,
  ): Promise<TaskView> {
    return (await this.enter(gateway, taskId, stepId, by, options)).task;
  }

  /**
   * Moves the task, then runs the step's hooks, in order, and once they've finished its own work
   * (`ownWork`). An optional step skipped for a missing command runs no hooks. Without automation
   * nothing runs, except Done's list, which is recorded as not run.
   */
  private async enter(
    gateway: AgentGateway,
    taskId: string,
    stepId: string,
    by: "you" | "workflow",
    options: EntryOptions,
  ): Promise<{ task: TaskView; entry: EntryResult }> {
    // Before anything stops: a script running in the main checkout holds the task where it is.
    this.store.assertNoProjectRun(taskId);
    // Leaving a step, or entering another track's Done: whatever its list or its script is running stops.
    await this.leaving(gateway, taskId);
    const before = this.store.getTask(taskId);
    const from = this.tracks.find(before.trackId);
    const leftStep = from && findStep(from, before.stepId);
    const leftMerge = !!leftStep && isMergeStep(leftStep);
    const task = this.store.moveTask(taskId, stepId, by, options.trackId);
    // A routed pass merges only if you didn't touch it: a move by hand can land after Judge risk, or re-arm the judged
    // commit with another step's done. Leaving a merge step, or a fresh start in the step a start from Backlog enters, ends that.
    if (options.byHand) this.store.setHandMoved(task.id, true);
    else if (leftMerge || stepId === this.track(task).steps.find(hasOwnWork)?.id) this.store.setHandMoved(task.id, false);
    options.entering?.();
    if (stepId === DONE.id) {
      const entry = await this.hooks.entered(gateway, task.id, { run: options.doneActions });
      return { task: this.store.getTask(task.id), entry };
    }
    const step = this.step(this.track(task), stepId);
    // An optional step the project gives nothing to do passes straight on: QA without a qa command, Deploy without a deploy prompt or command.
    const skip = options.runAutomation ? await this.optionalSkip(task, step) : undefined;
    if (skip) {
      this.store.note(task.id, "automation", `${step.name} skipped: ${skip}`);
      // The composer's picks and the request go on with the task, to the step that runs instead.
      const entry = await this.advance(gateway, task.id, "done", undefined, "", options.work);
      return { task: this.store.getTask(task.id), entry: entry ?? { waiting: false, started: null } };
    }
    const entry = await this.hooks.entered(gateway, task.id, { run: options.runAutomation, work: options.work ?? {} });
    return { task: this.store.getTask(task.id), entry };
  }

  /**
   * What entering the step does once its hooks have finished, read from the step as it is now:
   * Deploy's check, the rework on its way in, or the step's agent. A human step waits for you.
   * `deferred`: nobody waits for the answer, so a start that fails only leaves a note.
   */
  private async ownWork(gateway: AgentGateway, taskId: string, work: EntryWork, deferred: boolean): Promise<OwnWorkResult> {
    const task = this.store.getTask(taskId);
    const step = this.step(this.track(task), task.stepId);
    if (step.deploy) {
      await this.deployCheck(gateway, task);
      return null;
    }
    if (isScriptStep(step)) {
      await this.runScript(gateway, taskId, step, work.request).catch((err: unknown) => this.store.note(taskId, "automation", `Couldn't run ${step.name}: ${errorMessage(err)}`));
      return null;
    }
    if (isMergeStep(step)) {
      // Only the track's routing merges: a move by hand waits for Run Merge, which you confirm.
      if (!work.routed) return null;
      if (this.store.handMoved(taskId)) {
        this.store.note(taskId, "automation", `${step.name} didn't merge on its own: you moved this task or started its session by hand. Run Merge to merge.`);
        return null;
      }
      // Inside `whileStarting`: archiving waits for the merge, and the ball reads it as merging meanwhile.
      await this.store.whileStarting(taskId, () => this.mergeOnItsOwn(gateway, taskId)).catch((err: unknown) => this.store.note(taskId, "automation", `Couldn't run ${step.name}: ${errorMessage(err)}`));
      return null;
    }
    if (!isAgentStep(step)) return null;
    if (work.rework) {
      await this.deliverRework(gateway, taskId, step, work.rework, work.request);
      return null;
    }
    if (work.start) {
      try {
        const { agentId, workspaceId } = await this.store.whileStarting(taskId, () => this.startHere(gateway, taskId, { ...work.start!, ...(work.request ? { request: work.request } : {}) }));
        return { agentId, workspaceId };
      } catch (err) {
        if (!deferred) throw err;
        this.store.note(taskId, "automation", `Couldn't start the ${step.name} agent: ${errorMessage(err)}`);
        return null;
      }
    }
    return this.startOrNote(gateway, taskId, step, work.request);
  }

  /** Deploy's check, once its hooks have finished: a task with nothing to deploy goes straight on. */
  private async deployCheck(gateway: AgentGateway, task: TaskView): Promise<void> {
    const entered = await this.deploys
      .entered(task, async () => (await this.deployFacts(gateway, task.id)).facts)
      .catch((err: unknown) => {
        // A task that left Deploy during the lookups has nothing to check.
        if (this.store.getTask(task.id).stepId !== task.stepId) return null;
        this.store.note(task.id, "deploy", `Couldn't run the deploy check: ${errorMessage(err)}. Deploy as usual.`);
        return null;
      });
    if (entered) {
      this.store.note(task.id, "deploy", `Deploy skipped: ${entered.skip}`);
      await this.advance(gateway, task.id, "done");
    }
  }

  /**
   * A script step's own work (FEAT-390): its command, in the task's workspace (created when it has
   * none) with the variables and placeholders a script hook gets. A command the project doesn't define
   * is recorded as a run that never started, so the task waits there with Run.
   */
  private async runScript(gateway: AgentGateway, taskId: string, step: PromptedStep, request?: RunRequest): Promise<void> {
    const template = step.script!.command;
    const needed = await this.valuesFor(this.store.getTask(taskId), template);
    if (needed.problem) return this.scripts.refuse(this.store.getTask(taskId), step, template, needed.problem);
    if (!this.store.getTask(taskId).workspaceId) {
      try {
        await this.createWorkspace(gateway, taskId);
      } catch (err) {
        return this.scripts.refuse(this.store.getTask(taskId), step, template, `couldn't create the workspace: ${errorMessage(err)}`);
      }
    }
    const directory = this.store.workspaceDir(taskId);
    const branch = directory ? await gateway.currentBranch(directory) : null;
    const task = this.store.getTask(taskId);
    // The task left the step during the lookups: nothing is left for this run to do.
    if (task.stepId !== step.id) return;
    const command = renderScript(template, needed.commands);
    this.scripts.begin(task, step, { command, cwd: directory ?? task.projectPath, env: deployEnv(this.store, task, { branch, pr: task.pr }), ...(request ? { request } : {}) });
  }

  /**
   * Routes a script step run's result once: recorded as the step's outcome, then `done` follows the
   * step's done route and `issues` its issues route, as an agent's report would. A failure routed into
   * a human step stays its ball.
   */
  private async routeScript(gateway: AgentGateway, result: { taskId: string; runId: string; stepId: string; outcome: { kind: "done" | "issues"; message: string } }): Promise<void> {
    const { taskId, runId, stepId, outcome } = result;
    // Recorded before the move, since the next step's prompt reads it; taken back if the move throws.
    this.store.recordScriptOutcome(taskId, stepId, runId, outcome);
    try {
      await this.applyScriptOutcome(gateway, result);
    } catch (err) {
      // Once the task has left the step the run is no longer its step run, so there's nothing to retry, and later prompts still read the outcome.
      if (this.store.getTask(taskId).stepId === stepId) this.store.forgetScriptOutcome(runId);
      throw err;
    }
  }

  private async applyScriptOutcome(gateway: AgentGateway, result: { taskId: string; runId: string; stepId: string; outcome: { kind: "done" | "issues"; message: string } }): Promise<void> {
    const { taskId, runId, stepId, outcome } = result;
    const task = this.store.getTask(taskId);
    if (task.archivedAt) return this.store.note(taskId, "automation", "Not routed: the task is archived");
    const step = findStep(this.track(task), stepId);
    if (!step) return;
    if (outcome.kind === "done") {
      await this.advance(gateway, taskId, "done", runId);
      return;
    }
    if (!step.routes?.issues) return;
    await this.advance(gateway, taskId, "issues", runId, outcome.message);
    const now = this.store.getTask(taskId);
    const target = findStep(this.track(now), now.stepId);
    if (now.stepId !== stepId && target && isHumanStep(target) && !target.deploy && !now.deploy) this.store.carryStepRun(taskId, runId);
  }

  /** Automation failures land on the card's timeline instead of failing the triggering action. */
  private async startOrNote(gateway: AgentGateway, taskId: string, step: Step, request?: RunRequest): Promise<OwnWorkResult> {
    try {
      const { agentId, workspaceId } = await this.store.whileStarting(taskId, () => this.startHere(gateway, taskId, request ? { request } : {}));
      return { agentId, workspaceId };
    } catch (err) {
      this.store.note(taskId, "automation", `Couldn't start the ${step.name} agent: ${errorMessage(err)}`);
      return null;
    }
  }

  /**
   * Why an optional step passes straight on: an agent step, a value its prompt needs that the
   * project doesn't define; a step you finish yourself, that every one of its hooks is optional and
   * needs a value the project doesn't define, so none would run. A file that doesn't read never skips one.
   */
  private async optionalSkip(task: TaskView, step: PromptedStep): Promise<string | undefined> {
    if (!step.optional) return undefined;
    const own = step.prompt ?? step.script?.command;
    if (own) {
      // Only a missing value skips: a loop or a reference too deep is a mistake the failed start reports.
      const { problem, broken, missing } = await this.valuesFor(task, own);
      return broken || !missing ? undefined : (problem ?? undefined);
    }
    const hooks = step.before ?? [];
    if (!isHumanStep(step) || !hooks.length || hooks.some((h) => !h.optional)) return undefined;
    const missing: string[] = [];
    for (const hook of hooks) {
      const needed = await this.valuesFor(task, hook.kind === "agent" ? hook.prompt : hook.command, hook.kind === "script" && !!hook.inProject);
      if (needed.broken || !needed.missing) return undefined;
      missing.push(`${needed.missing.name} ${needed.missing.kind}`);
    }
    return `${task.projectName} defines no ${[...new Set(missing)].join(" or ")}`;
  }

  private requireGate(taskId: string): TaskView {
    const task = this.store.getTask(taskId);
    if (task.gate !== "approval") throw new Error("This task isn't waiting for approval.");
    return task;
  }

  private stepAgent(task: TaskView) {
    return newestLiveAgent(this.store.agentsForTask(task.id).filter((a) => a.role === "step" && a.stepId === task.stepId));
  }

  /** Whether the task has step agent settings for `step`: a `continues` step then starts a fresh agent. */
  private stepSet(task: TaskView, step: Step): boolean {
    return !!this.store.taskModels(task.id)?.steps?.[step.id];
  }

  /** Each agent step of the task's track, in track order, with the levels its own agent would start with. */
  stepLevels(taskId: string): Record<string, AgentLevel[]> {
    const task = this.store.getTask(taskId);
    const models = this.store.taskModels(taskId);
    return Object.fromEntries(this.track(task).steps.filter(isAgentStep).map((step) => [step.id, agentLevels({ models, step })]));
  }

  /** The levels the start-session composer's defaults come from: the task's next or current step's own agent. */
  composerLevels(taskId: string, pick?: AgentSettings): AgentLevel[] {
    const task = this.store.getTask(taskId);
    const track = this.track(task);
    const step = task.stepId === BACKLOG.id ? track.steps.find(hasOwnWork) : findStep(track, task.stepId);
    return agentLevels({ pick, models: this.store.taskModels(task.id), step: step ?? { id: task.stepId, name: "" } });
  }

  /** A task moved from another track keeps the kind of workspace it has (decision 45). */
  private workspaceKind(task: TaskView, track: Track): "worktree" | "main" {
    return (task.workspaceId ? this.store.workspaceKind(task.id) : null) ?? track.workspace;
  }

  private track(task: TaskView): PromptedTrack {
    const track = this.tracks.find(task.trackId);
    if (!track) throw new Error(`Unknown track: ${task.trackId}`);
    return track;
  }

  private step(track: PromptedTrack, stepId: string): PromptedStep {
    const step = findStep(track, stepId);
    if (!step) throw new Error(`Unknown step: ${stepId}`);
    return step;
  }

  private stepName(task: TaskView): string {
    return stepLabel(this.track(task), task.stepId);
  }
}

/** A session prompt: the body and any added block (either may be empty), the attachments unless the template placed them, then the outcome instructions. */
function sessionPrompt(body: string, options: { extra?: string; attachments: readonly AttachedFile[]; listed: boolean; footer: Parameters<typeof outcomeInstructions>[0] }): string {
  const { extra, attachments, listed, footer } = options;
  return [body, extra].filter(Boolean).join("\n\n") + (listed ? "" : attachmentsBlock(attachments)) + outcomeInstructions(footer);
}

/** How a task enters a step. `entering`: a timeline note right after the move, before anything runs. */
interface EntryOptions {
  runAutomation: boolean;
  doneActions: boolean;
  trackId?: string;
  work?: EntryWork;
  entering?: () => void;
  /** A move by hand: the next arrival at a merge step waits for Run Merge. */
  byHand?: boolean;
}

/** What the composer picks for a start. */
type StartOptions = NonNullable<EntryWork["start"]>;

/** What a session's prompt fills in on top of the task's own values. */
type SessionValues = Pick<PromptValues, "commands" | "prompts" | "round" | "feedback" | "hooks" | "mark">;

/** The composer's choices as a pick: its provider is `provider` or `provider/model`. */
function composerPick({ provider, mode, thinking }: { provider?: string; mode?: string; thinking?: string }): AgentSettings | undefined {
  if (!provider && !mode && !thinking) return undefined;
  const bare = provider && bareProvider(provider);
  const model = provider && bare && provider.length > bare.length ? provider.slice(bare.length + 1) : undefined;
  return { ...(bare ? { provider: bare } : {}), ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(thinking ? { effort: thinking } : {}) };
}

function turnKey(agentId: string, turnId: string | null, suffix: string): string | undefined {
  return turnId ? `${agentId}:${turnId}:${suffix}` : undefined;
}

/** Whether nothing listens on the port now. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}
