import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { isParked, needsYouNow, taskBall, waitsOnYou, type AgentState, type AgentWait, type Outcome, type OutcomeKind, type Park, type ReplyTo, type WaitKind, type WaitPrompt, type WaitRequest, type BallRequest } from "../shared/ball.ts";
import { refUrl, rewriteRefs } from "../shared/attachment-refs.ts";
import { conflictVerdict } from "../shared/change-request-prompt.ts";
import { TASK_NOT_FOUND } from "../shared/errors.ts";
import { prKeptFresh, prTransition, type FoundPullRequest, type PrCheck, type PrSize, type PrState, type PullRequest } from "../shared/pull-request.ts";
import type { Question } from "../shared/questions.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import { snapshotSummary } from "../shared/snapshot.ts";
import { checkSuggestion, type SuggestedFollowUp, type SuggestionView } from "../shared/suggestions.ts";
import type { AttachmentView, CardView, SettledGroup, SettledQuery, DeployKind, DeployRunView, DeployState, EnvVar, LiveSessionView, TaskAgentView, TaskEventView, TaskView, VersionKind, VersionView, WrapupState, WrapupView } from "../shared/rpc.ts";
import { actionName, scriptKeys, type DoneAction } from "../shared/done-actions.ts";
import { taskHooks, type HookRow, type WrapupResult } from "../shared/hook-rows.ts";
import { keyPrefix, parseTaskRef, taskKey } from "../shared/task-key.ts";
import { taskMatcher } from "../shared/task-search.ts";
import { DONE, stepLabel, defaultTrack, findStep, isAgentStep, isMergeStep, mergeAuthors, type Track, type TrackSource } from "../shared/tracks.ts";
import { authorListed } from "./github.ts";
import { agentSettingsProblems, isEmptySettings, settingsLabel, type AgentSettings, type TaskModels } from "../shared/agent-settings.ts";
import { migrate, type Migration } from "./schema.ts";
import { findTemplate } from "./templates.ts";

interface TaskRow {
  id: string;
  title: string;
  description: string;
  track_id: string;
  column_id: string;
  project_path: string;
  project_name: string;
  workspace_id: string | null;
  workspace_dir: string | null;
  /** The kind of workspace the task was bound to. Null when unbound, or bound before the kind was kept. */
  workspace_kind: "worktree" | "main" | null;
  /** The task's Models section (`TaskModels`) as JSON; null when nothing is set. */
  models: string | null;
  gate: "approval" | null;
  origin_agent_id: string | null;
  origin_task_id: string | null;
  origin_title: string | null;
  base_branch: string | null;
  /** An adopted PR's head branch, which the task's worktree checks out. Null for every other task. */
  adopted_branch: string | null;
  wrapup_id: string | null;
  version_id: number | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_state: PrState | null;
  /** PR size and checks as JSON. Null until a lookup found them. */
  pr_size: string | null;
  pr_checks: string | null;
  pr_conflicts: string | null;
  /** 1 once you moved the task or started a step's session by hand, until it leaves a merge step or starts afresh. */
  hand_moved: number;
  number: number | null;
  deploy_id: string | null;
  /** When the task was archived: off the board, kept whole (decision 64). */
  archived_at: string | null;
  /** The ball a park was made for (a parked item); the task is parked only while it is still its ball. */
  park_state: Park["state"] | null;
  park_reason: string | null;
  park_since: string | null;
  created_at: string;
  updated_at: string;
}

interface DeployRow {
  id: string;
  task_id: string;
  project_path: string;
  kind: DeployKind;
  state: DeployState;
  command: string;
  env: string;
  pid: number | null;
  boot_time: number | null;
  run_dir: string | null;
  started_at: string;
  deadline: number;
  timeout_minutes: number;
  skip_exit: number | null;
  finished_at: string | null;
  exit_code: number | null;
  reason: string | null;
  output_tail: string | null;
}

/** A deploy or deploy check run, with what a later tracker needs to find its process again. */
export interface DeployRecord extends DeployRunView {
  taskId: string;
  projectPath: string;
  env: EnvVar[];
  /** Null until the process has started. */
  process: { pid: number; bootTime: number; dir: string } | null;
  /** When the run is stopped (ms since the epoch, on the deploy clock), and the time limit that set it. */
  deadline: number;
  timeoutMinutes: number;
  /** A check's exit code meaning "nothing to deploy for this task". Null for deploys. */
  skipExit: number | null;
}

interface WrapupRow {
  id: string;
  task_id: string;
  actions: string;
  position: number;
  state: WrapupState;
  detail: string | null;
  agent_id: string | null;
  run_id: string | null;
  results: string | null;
  pending: string | null;
  started_at: string;
  updated_at: string;
}

/**
 * A Done task's list of actions since it entered Done (its wrap-up). `actions` is the list as it was
 * when it started, so editing the track meanwhile can't shift positions. `position` indexes it,
 * the snapshot not counted; it equals the list's length once every action is done.
 */
export interface WrapupRecord {
  id: string;
  taskId: string;
  actions: DoneAction[];
  position: number;
  state: WrapupState;
  detail: string | null;
  agentId: string | null;
  runId: string | null;
  /** How each action before `position` ended. Wrap-ups from before results were recorded have fewer. */
  results: WrapupResult[];
  /** The step's own work for this entry, waiting for the list: null once taken, and always on Done. */
  pending: EntryWork | null;
}

interface SnapshotRow {
  at: string;
  branch: string | null;
  head: string | null;
  base: string | null;
  pr_url: string | null;
  pr_number: number | null;
  pr_state: "merged" | "open" | "closed" | null;
  files: number | null;
  additions: number | null;
  deletions: number | null;
  notes: string;
}

interface VersionRow {
  id: number;
  task_id: string;
  at: string;
  author: string;
  title: string;
  description: string;
  kind: VersionKind;
}

interface AgentRow {
  agent_id: string;
  task_id: string;
  column_id: string | null;
  role: "column" | "adhoc" | "hook";
  hook: string | null;
  title: string | null;
  provider: string | null;
  state: AgentState;
  state_at: string;
  started_at: string;
  last_message: string | null;
  outcome_kind: OutcomeKind | null;
  outcome_message: string | null;
  wait_kind: WaitKind | null;
  wait_message: string | null;
  /** JSON lists of pending questions; null when there are none. */
  outcome_questions: string | null;
  wait_questions: string | null;
  /** JSON `WaitPrompt`: what answering the interactive question needs; null when it can't be answered. */
  wait_prompt: string | null;
  /** JSON `WaitRequest`: what answering a plan approval or permission request needs; null when it can't be answered. */
  wait_request: string | null;
  reconciled_turn: string | null;
  state_seq: number | null;
  /** 1 once a later turn started: the report is still shown, but it isn't this turn's. */
  outcome_stale: number | null;
  /** When the agent made its report: later turns move `state_at`, not this. */
  outcome_at: string | null;
}

/** `wait` stays server-side: the ball is derived here, and the session chip only needs the state. */
export type TaskAgentRecord = TaskAgentView & { taskId: string; provider: string | null; wait: AgentWait | null };

/**
 * Where a task came from: an agent's `create_task` (the agent, and its task if it had one), a suggested
 * follow-up you filed (the task and the agent that suggested it), or a follow-up you created (the task only).
 * `via` only decides the first version's author and the timeline wording at creation.
 */
export interface TaskOrigin {
  via: "agent" | "suggestion" | "you";
  agentId: string | null;
  taskId: string | null;
  title: string;
}

export type EventLink = { kind: "task" | "agent" | "url"; id: string };

/** A run you requested from a human step: where the request came from, and where `done` returns (a one-off detour). */
/**
 * What entering a step does once its hooks have finished (FEAT-365), kept with the list so a
 * restart doesn't lose it. The inputs, not a rendered prompt: a hook may create the workspace.
 */
export interface EntryWork {
  /** Start session, New session… or Create and start from Backlog: the composer's picks. */
  start?: { provider?: string; prompt?: string; append?: string; mode?: string; thinking?: string };
  /** Feedback on its way in, rendered on delivery. `from` is the step it came from. */
  rework?: { via: "request-changes" | "conflict" | "send-back"; from: string; text: string; prBase?: string };
  /** The run's request: a Skip Review detour, a conflict resolution, a detour passing through. */
  request?: RunRequest;
  /** The track's own routing brought the task here (`advance`): only then does a merge step merge on its own. */
  routed?: true;
}

export interface RunRequest {
  from: string;
  returnTo: string | null;
  /** What you asked for, in full: the step's hook agent gets it when the task comes back (`{feedback}`). */
  feedback?: string;
  /**
   * "pending": a conflict resolution whose verdict hasn't been read yet, whose `done` returns only if it's trivial.
   * "detour": a step the run's detour passes through on its way back (QA after a skipped Review).
   */
  resolution?: "pending" | "detour";
}

/** A merge step's results go into the outcome history under run ids with this prefix. */
const MERGE_RUN_PREFIX = "mrg_";

/** The judged commit, or why there's none a merge step may merge. */
export type JudgedCommit = { sha: string } | { refused: string };

export class TaskNotFoundError extends Error {
  constructor(id: string) {
    super(`${TASK_NOT_FOUND}: ${id}`);
  }
}

/** Refused while the task's deploy runs: nothing may move it out from under the command (decision 43). */
export class DeployRunningError extends Error {
  constructor() {
    super("Deploy running. Wait for its result, or stop the deploy.");
  }
}

/** Refused while the task's `in: project` script runs: nothing may move it out from under the command (decision 43). */
export class ProjectRunError extends Error {
  constructor(name: string, projectName: string) {
    super(`${name} is running in ${projectName}. Wait for its result, or stop it.`);
  }
}

/** Who holds a project's slot: the task whose deploy or `in: project` script runs in its main checkout. */
export interface SlotHolder {
  taskId: string;
  key: string;
  title: string;
  /** The running hook's name, or the task's step for a run without one. */
  name: string;
  projectName: string;
}

/** Another task's script runs in the project's main checkout: one at a time (decision 43). */
export class ProjectSlotTakenError extends Error {
  readonly holder: SlotHolder;
  constructor(holder: SlotHolder) {
    super(`Waiting: ${holder.key} ${holder.title} is running ${holder.name} in ${holder.projectName}`);
    this.holder = holder;
  }
}

/** Archiving waits for work in flight on the task: it would carry on out of sight (decision 64). */
export class ArchiveRefusedError extends Error {}

/** The card changed since the version an edit started from. `current` is what's there now. */
export class DefinitionConflictError extends Error {
  readonly current: VersionView;
  constructor(current: VersionView) {
    super(`The task was updated by ${current.author} since you started editing.`);
    this.current = current;
  }
}

export interface UpdateOptions {
  /** The version the edit started from. A different current version is a conflict, unless `force`. */
  baseVersionId?: number;
  force?: boolean;
  kind?: VersionKind;
  /** The session that made the edit; its timeline events link to it. */
  link?: EventLink;
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly tracks: TrackSource;
  /** The clock every timestamp the store writes comes from. */
  readonly now: () => string;
  /** Tasks with a start in flight (an agent being created, a merge, a deploy's lookups), by count. */
  private readonly starting = new Map<string, number>();

  /** Called after each committed write, never inside a transaction (the daily backup, decision 65). */
  private onWrite: () => void = () => {};

  constructor(db: DatabaseSync, tracks: TrackSource, now: () => string = () => new Date().toISOString(), opts: { onWrite?: () => void; migrations?: readonly Migration[] } = {}) {
    this.db = db;
    this.tracks = tracks;
    this.now = now;
    db.exec("pragma journal_mode = wal; pragma foreign_keys = on;");
    migrate(db, { now, migrations: opts.migrations });
    // Armed only now: the migration's writes must not back up a half-opened store.
    if (opts.onWrite) this.onWrite = opts.onWrite;
  }

  // --- tasks ---

  /** The projects tasks have been filed in. */
  projects(): { path: string; name: string }[] {
    return this.all<{ path: string; name: string }>("select project_path as path, max(project_name) as name from tasks group by project_path order by name");
  }

  /**
   * Follow-ups and tasks filed by an agent record their `origin`. It's a provenance link only: the
   * origin task gets an event, and nothing else depends on it.
   */
  createTask(input: { title: string; description: string; trackId: string; projectPath: string; projectName: string; origin?: TaskOrigin; adopt?: { pr: PullRequest; branch: string; base: string; author: string }; /** The task-wide agent settings. */ models?: AgentSettings; /** Step agent settings, by agent step of the track. */ stepModels?: Record<string, AgentSettings> }): TaskView {
    const track = this.tracks.find(input.trackId);
    if (!track) throw new Error(`Unknown track: ${input.trackId}`);
    const problems = agentSettingsProblems(input.models);
    if (problems.length) throw new Error(`Models: ${problems.join(", ")}`);
    const models = isEmptySettings(input.models) ? null : input.models!;
    const steps = Object.entries(input.stepModels ?? {}).filter(([, s]) => !isEmptySettings(s));
    for (const [step, settings] of steps) {
      if (!isAgentStepOf(track, step)) throw new Error(`${step} isn't an agent step of ${track.name}`);
      const wrong = agentSettingsProblems(settings);
      if (wrong.length) throw new Error(`Models: ${wrong.join(", ")}`);
    }
    const { adopt } = input;
    // A merge step merges only the PR its task was created for, so a task without one would loop to the visit cap.
    if (track.merges && !adopt) throw new Error(`${track.name} merges PRs on its own, so its tasks come only from PRs it adopts`);
    // Checked again when it merges: the list may change meanwhile.
    const authors = mergeAuthors(track);
    if (adopt && authors && !authorListed(authors, adopt.author)) throw new Error(`PR #${adopt.pr.number} is by ${adopt.author}, and ${track.name} merges only PRs by ${authors.join(", ")}`);
    const holder = adopt && this.taskHoldingPr(input.projectPath, adopt.pr.number);
    if (holder) throw new Error(`${holder.key} already holds PR #${adopt.pr.number}`);
    const id = "tsk_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const at = this.now();
    const { origin } = input;
    this.tx(() => {
      const number = this.get<{ n: number }>(LAST_NUMBER)!.n + 1;
      this.run(
        `insert into tasks (id, number, title, description, track_id, column_id, project_path, project_name, origin_agent_id, origin_task_id, origin_title, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, number, input.title, input.description, track.id, track.steps[0]!.id, input.projectPath, input.projectName,
        origin?.agentId ?? null, origin?.taskId ?? null, origin?.title ?? null, at, at,
      );
      this.setMeta(LAST_NUMBER_KEY, String(number));
      this.addVersion(id, origin?.via === "agent" ? "agent" : "you", input.title, input.description, "created");
      if (adopt) {
        this.run(
          "update tasks set pr_number = ?, pr_url = ?, pr_state = ?, base_branch = ?, adopted_branch = ? where id = ?",
          adopt.pr.number, adopt.pr.url, adopt.pr.state, adopt.base, adopt.branch, id,
        );
        this.addEvent(id, "pr", `Adopted PR #${adopt.pr.number}`, undefined, { kind: "url", id: adopt.pr.url });
      }
      if (models || steps.length) {
        const value: TaskModels = { ...(models ? { all: models } : {}), ...(steps.length ? { steps: Object.fromEntries(steps) } : {}) };
        this.run("update tasks set models = ? where id = ?", JSON.stringify(value), id);
        if (models) this.addEvent(id, "models", `All steps: ${settingsLabel(models)}`);
        for (const [step, settings] of steps) this.addEvent(id, "models", `${stepLabel(track, step)}: ${settingsLabel(settings)}`);
      }
      if (!origin) {
        this.addEvent(id, "created", `Created in ${track.name} · ${track.steps[0]!.name}`);
        return;
      }
      const from = origin.taskId ? this.get<TaskRow>("select * from tasks where id = ?", origin.taskId) : undefined;
      const link: EventLink | undefined = origin.taskId ? { kind: "task", id: origin.taskId } : origin.agentId ? { kind: "agent", id: origin.agentId } : undefined;
      this.addEvent(id, "created", `Created from ${from ? rowKey(from, this.tracks.find(from.track_id)) : `“${origin.title}”`}`, undefined, link);
      if (!from) return;
      const key = rowKey({ id, number, track_id: track.id }, track);
      const summary = { agent: `Spun off: “${input.title}”`, suggestion: `Filed ${key} from a suggestion`, you: `Follow-up: ${key}` }[origin.via];
      this.addEvent(from.id, "spun_off", summary, undefined, { kind: "task", id });
    });
    return this.getTask(id);
  }

  /**
   * Edits the card. Every edit is stored as a new version attributed to `author`. With
   * `baseVersionId`, an edit made on top of an older version throws `DefinitionConflictError`
   * unless `force`. An agent's description edit passes the version it was written on, so it never
   * overwrites an edit it hasn't read (history keeps everything).
   */
  updateTask(id: string, patch: { title?: string; description?: string }, author = "you", opts: UpdateOptions = {}): TaskView {
    const row = this.row(id);
    if (opts.baseVersionId !== undefined && !opts.force && row.version_id !== null && opts.baseVersionId !== row.version_id) {
      throw new DefinitionConflictError(this.version(id, row.version_id)!);
    }
    const title = patch.title ?? row.title;
    const description = patch.description ?? row.description;
    if (title === row.title && description === row.description) return this.views([row])[0]!;
    const kind = opts.kind ?? (opts.force && opts.baseVersionId !== undefined && opts.baseVersionId !== row.version_id ? "kept_mine" : "edit");
    this.tx(() => {
      this.addVersion(id, author, title, description, kind);
      const by = author === "you" ? "" : ` by ${author}`;
      if (title !== row.title) this.addEvent(id, "renamed", `Renamed${by} to “${title}”`, undefined, opts.link);
      if (description === row.description || kind === "restore" || kind === "attachment_rename") return;
      const summary =
        kind === "checkbox" ? `Checklist updated${by}` : kind === "kept_mine" ? `Definition updated${by}, kept over a newer edit` : `Definition updated${by}`;
      this.addEvent(id, "described", summary, undefined, opts.link);
    });
    return this.getTask(id);
  }

  /**
   * The card's current version as History numbers it (`number`, 1 for the first) and its row id. Agents name it
   * when they edit the description; a task with no versions yet is `{ number: 0, id: null }`.
   */
  definitionVersion(taskId: string): { number: number; id: number | null } {
    const row = this.row(taskId);
    const { n } = this.get<{ n: number }>("select count(*) as n from task_versions where task_id = ?", taskId)!;
    return { number: n, id: row.version_id };
  }

  /** Every version of the card, newest first. */
  versions(taskId: string): VersionView[] {
    this.row(taskId);
    return this.all<VersionRow>("select * from task_versions where task_id = ? order by id desc", taskId).map(toVersionView);
  }

  version(taskId: string, versionId: number): VersionView | null {
    const row = this.get<VersionRow>("select * from task_versions where task_id = ? and id = ?", taskId, versionId);
    return row ? toVersionView(row) : null;
  }

  /** Saves an earlier version's title and definition as a new version. */
  restoreVersion(taskId: string, versionId: number): TaskView {
    const target = this.version(taskId, versionId);
    if (!target) throw new Error(`Version ${versionId} isn't part of task ${taskId}`);
    const number = this.get<{ n: number }>("select count(*) as n from task_versions where task_id = ? and id <= ?", taskId, versionId)!.n;
    const before = this.row(taskId).version_id;
    this.tx(() => {
      const task = this.updateTask(taskId, { title: target.title, description: target.description }, "you", { kind: "restore", force: true });
      if (task.versionId === before) return;
      this.addEvent(taskId, "restored", `Restored version ${number} (${target.author}, ${target.at.slice(0, 16).replace("T", " ")} UTC)`);
    });
    return this.getTask(taskId);
  }

  private addVersion(taskId: string, author: string, title: string, description: string, kind: VersionKind): void {
    const at = this.now();
    const { lastInsertRowid } = this.run(
      "insert into task_versions (task_id, at, author, title, description, kind) values (?, ?, ?, ?, ?, ?)",
      taskId, at, author, title, description, kind,
    );
    this.run("update tasks set title = ?, description = ?, version_id = ?, updated_at = ? where id = ?", title, description, Number(lastInsertRowid), at, taskId);
  }

  // --- attachments (rows only; server/attachments.ts owns the files) ---

  attachments(taskId: string): AttachmentView[] {
    return this.all<{ name: string; size: number; mime: string; created_at: string }>(
      "select name, size, mime, created_at from task_attachments where task_id = ? order by created_at, name",
      taskId,
    ).map((a) => ({ name: a.name, size: a.size, mime: a.mime, createdAt: a.created_at }));
  }

  /** `by`: the agent that attached it (attach_file); otherwise it's yours. */
  addAttachment(taskId: string, file: { name: string; size: number; mime: string }, by?: { label: string; agentId: string }): AttachmentView {
    this.row(taskId);
    const createdAt = this.now();
    this.tx(() => {
      this.run("insert into task_attachments (task_id, name, size, mime, created_at) values (?, ?, ?, ?, ?)", taskId, file.name, file.size, file.mime, createdAt);
      if (by) this.addEvent(taskId, "attachment", `${by.label} attached ${file.name}`, undefined, { kind: "agent", id: by.agentId });
      else this.addEvent(taskId, "attachment", `Attached ${file.name}`);
    });
    return { ...file, createdAt };
  }

  /** Renames the row and points the definition's references at the new name. */
  renameAttachment(taskId: string, from: string, to: string): void {
    const row = this.row(taskId);
    this.tx(() => {
      const { changes } = this.run("update task_attachments set name = ? where task_id = ? and name = ?", to, taskId, from);
      if (Number(changes) === 0) throw new Error(`No attachment named ${from}`);
      const description = rewriteRefs(row.description, (name) => (name === from ? refUrl(to) : null));
      if (description !== row.description) this.updateTask(taskId, { description }, "you", { kind: "attachment_rename", force: true });
      this.addEvent(taskId, "attachment", `Renamed attachment ${from} → ${to}`);
    });
  }

  /** Inline references stay; they render as missing. */
  removeAttachment(taskId: string, name: string): void {
    this.row(taskId);
    this.tx(() => {
      const { changes } = this.run("delete from task_attachments where task_id = ? and name = ?", taskId, name);
      if (Number(changes) === 0) throw new Error(`No attachment named ${name}`);
      this.addEvent(taskId, "attachment", `Removed attachment ${name}`);
    });
  }

  hasTask(id: string): boolean {
    return this.get("select 1 as found from tasks where id = ?", id) !== undefined;
  }

  /** How many of the track's tasks sit in each step; steps without tasks are left out. */
  stepCounts(trackId: string): Record<string, number> {
    const rows = this.all<{ column_id: string; n: number }>("select column_id, count(*) as n from tasks where track_id = ? group by column_id", trackId);
    return Object.fromEntries(rows.map((r) => [r.column_id, r.n]));
  }

  /** The ids of the track's tasks, in any step. */
  taskIdsOn(trackId: string): string[] {
    return this.all<{ id: string }>("select id from tasks where track_id = ? order by created_at", trackId).map((r) => r.id);
  }

  /** The agents still running (working, or waiting on you) for the track's tasks. */
  runningAgentIds(trackId: string): string[] {
    return this.all<{ agent_id: string }>(
      "select a.agent_id from task_agents a join tasks t on t.id = a.task_id where t.track_id = ? and a.state in ('working', 'permission') order by a.rowid",
      trackId,
    ).map((r) => r.agent_id);
  }

  /** The ids of the track's tasks in `stepId`. */
  taskIdsIn(trackId: string, stepId: string): string[] {
    return this.all<{ id: string }>("select id from tasks where track_id = ? and column_id = ?", trackId, stepId).map((r) => r.id);
  }

  /** The highest task number on the track, or null when it has no tasks. */
  lastTaskNumber(trackId: string): number | null {
    return this.get<{ n: number | null }>("select max(number) as n from tasks where track_id = ?", trackId)?.n ?? null;
  }

  /**
   * Moves the task to another step of its track, or of `trackId`'s track. Clears any pending approval,
   * and the task's wrap-up (only Done has one): the rest of its list is dropped, unless the task goes
   * from Done to another track's Done. `reason` ends the timeline line, e.g. "track deleted".
   */
  moveTask(id: string, stepId: string, by: "you" | "workflow" = "you", trackId?: string, opts: { reason?: string; evenIfArchived?: boolean } = {}): TaskView {
    const row = this.row(id);
    if (row.archived_at && !opts.evenIfArchived) this.assertNotArchived(id);
    const from = this.tracks.find(row.track_id);
    if (!from) throw new Error(`Unknown track: ${row.track_id}`);
    const track = trackId ? this.tracks.find(trackId) : from;
    if (!track) throw new Error(`Unknown track: ${trackId}`);
    const to = findStep(track, stepId);
    if (!to) throw new Error(`Step ${stepId} is not in track ${track.id}`);
    if (row.track_id === track.id && row.column_id === stepId) return this.getTask(id);
    this.assertNoProjectRun(id);
    // Still Done: a held or kept workspace stays what it was.
    const keepWrapup = row.column_id === DONE.id && stepId === DONE.id;
    this.tx(() => {
      // Leaving the step ends its Deploy visit: a later visit starts without a run.
      this.run(
        `update tasks set track_id = ?, column_id = ?, gate = null, ${keepWrapup ? "" : "wrapup_id = null, "}deploy_id = null, ${UNPARK}, updated_at = ? where id = ?`,
        track.id, stepId, this.now(), id,
      );
      // A Skip Review detour is one-off: once the task leaves the step, coming back follows the normal routes.
      this.run("update column_runs set return_to = null where task_id = ? and column_id = ? and return_to is not null", id, row.column_id);
      const who = by === "you" ? "Moved by you" : "Moved on";
      const path =
        track.id === from.id
          ? `${stepLabel(from, row.column_id)} → ${to.name}`
          : `${from.name} · ${stepLabel(from, row.column_id)} → ${track.name} · ${to.name}`;
      // Its own kind, so `closedLine` can tell that the task never left Done.
      this.addEvent(id, keepWrapup ? "moved-in-done" : "moved", `${who}: ${path}${opts.reason ? ` (${opts.reason})` : ""}`);
      // Step agent settings belong to the old track's steps; the task-wide ones go along.
      const models = track.id !== from.id ? this.taskModels(id) : null;
      if (models?.steps) {
        this.run("update tasks set models = ? where id = ?", models.all ? JSON.stringify({ all: models.all }) : null, id);
        const names = Object.keys(models.steps).map((c) => stepLabel(from, c));
        this.addEvent(id, "models", `Cleared this task's models for ${names.join(", ")}: they were set for the ${from.name} track`);
      }
    });
    return this.getTask(id);
  }

  /** The task's Models section: its task-wide and step agent settings, or null when none is set. */
  taskModels(id: string): TaskModels | null {
    const raw = this.row(id).models;
    return raw ? (JSON.parse(raw) as TaskModels) : null;
  }

  /**
   * Sets the task's task-wide agent settings (`step` null) or one agent step's step agent settings;
   * null or empty settings clear them. Refused on Done and archived tasks, as the definition is.
   */
  setTaskModels(id: string, step: string | null, settings: AgentSettings | null): TaskView {
    this.assertNotArchived(id);
    const row = this.row(id);
    if (row.column_id === DONE.id) throw new Error(`${rowKey(row, this.tracks.find(row.track_id))} is Done; its models can't change.`);
    const track = this.tracks.find(row.track_id);
    const target = step === null ? undefined : track && findStep(track, step);
    if (step !== null && !isAgentStepOf(track, step)) throw new Error(`${step} isn't an agent step of the task's track`);
    const problems = agentSettingsProblems(settings ?? undefined);
    if (problems.length) throw new Error(`Models: ${problems.join(", ")}`);
    const value = isEmptySettings(settings ?? undefined) ? undefined : settings!;
    const current = this.taskModels(id) ?? {};
    // Entries for steps the track no longer has are dropped on every write.
    const entries: [string, AgentSettings | undefined][] = Object.entries({ ...current.steps, ...(step !== null ? { [step]: value } : {}) });
    const steps = Object.fromEntries(entries.filter((e): e is [string, AgentSettings] => !!e[1] && isAgentStepOf(track, e[0])));
    const all = step === null ? value : current.all;
    const next: TaskModels = { ...(all ? { all } : {}), ...(Object.keys(steps).length ? { steps } : {}) };
    this.tx(() => {
      this.run("update tasks set models = ?, updated_at = ? where id = ?", Object.keys(next).length ? JSON.stringify(next) : null, this.now(), id);
      this.addEvent(id, "models", `${target?.name ?? "All steps"}: ${value ? settingsLabel(value) : "cleared"}`);
    });
    return this.getTask(id);
  }

  setGate(id: string, gate: "approval" | null, summary?: string): void {
    this.row(id);
    this.tx(() => {
      this.run("update tasks set gate = ?, updated_at = ? where id = ?", gate, this.now(), id);
      if (summary) this.addEvent(id, "gate", summary);
    });
  }

  /** `baseBranch` is the branch a new worktree branched off; only the first bind sets it, so a re-created worktree keeps it. */
  bindWorkspace(
    id: string,
    workspaceId: string,
    directory: string | null,
    baseBranch: string | null = null,
    kind: "worktree" | "main" | null = directory ? "worktree" : null,
  ): void {
    const row = this.row(id);
    if (row.workspace_id === workspaceId) {
      if (directory && !row.workspace_dir) this.run("update tasks set workspace_dir = ? where id = ?", directory, id);
      return;
    }
    if (row.workspace_id) throw new Error(`Task ${id} already has workspace ${row.workspace_id}`);
    this.tx(() => {
      this.run(
        "update tasks set workspace_id = ?, workspace_dir = ?, workspace_kind = ?, base_branch = coalesce(base_branch, ?), updated_at = ? where id = ?",
        workspaceId, directory, kind, baseBranch, this.now(), id,
      );
      this.addEvent(id, "workspace", "Workspace created");
    });
  }

  /** Whether you moved the task or started its session by hand since it last left a merge step or entered its track's first step. */
  handMoved(taskId: string): boolean {
    return this.row(taskId).hand_moved === 1;
  }

  setHandMoved(taskId: string, on: boolean): void {
    this.run("update tasks set hand_moved = ? where id = ?", on ? 1 : 0, taskId);
  }

  /** The task's own worktree. Null for main-checkout tasks and tasks that haven't started. */
  workspaceDir(taskId: string): string | null {
    return this.row(taskId).workspace_dir;
  }

  /** Where the task's agents work: its worktree, or the project checkout on main-checkout tracks. Null before it has a workspace. */
  agentWorkspace(taskId: string): string | null {
    const row = this.row(taskId);
    if (row.workspace_dir) return row.workspace_dir;
    if (!row.workspace_id) return null;
    return (row.workspace_kind ?? this.tracks.find(row.track_id)?.workspace) === "main" ? row.project_path : null;
  }

  /**
   * The kind of workspace the task is bound to, which stays with it when it moves to another track
   * (decision 45). Null when it has none, or was bound before the kind was kept.
   */
  workspaceKind(taskId: string): "worktree" | "main" | null {
    return this.row(taskId).workspace_kind;
  }

  /**
   * Stores what a lookup found as the task's PR, overwriting the last one. A state change adds
   * one timeline event that opens the PR, worded `as` when given; a lookup that changes nothing writes nothing.
   * Says whether it wrote. Leaves the PR's size and checks as they were: `recordLookup` has those.
   */
  recordPullRequest(taskId: string, pr: PullRequest, as?: string): boolean {
    const before = toPullRequest(this.row(taskId));
    const transition = prTransition(before, pr);
    const summary = transition && (as ?? transition);
    if (!summary && before?.url === pr.url) return false;
    this.tx(() => {
      this.run("update tasks set pr_number = ?, pr_url = ?, pr_state = ?, updated_at = ? where id = ?", pr.number, pr.url, pr.state, this.now(), taskId);
      if (summary) this.addEvent(taskId, "pr", summary, undefined, { kind: "url", id: pr.url });
    });
    return true;
  }

  /**
   * Stores everything a lookup found and says whether anything changed. A new size, new checks or new PR
   * conflicts aren't the task's activity: they don't touch `updated_at` and add no event, however the lookup came about.
   */
  recordLookup(taskId: string, { pr, size, checks, conflicts, base }: FoundPullRequest): boolean {
    const before = this.row(taskId);
    const changed = this.recordPullRequest(taskId, pr);
    const prSize = JSON.stringify(size);
    const prChecks = JSON.stringify(checks);
    // GitHub not knowing yet keeps the last value, unless it belonged to another PR.
    const prConflicts = conflicts === null ? (before.pr_number === pr.number ? before.pr_conflicts : null) : conflicts ? base : null;
    if (before.pr_size === prSize && before.pr_checks === prChecks && before.pr_conflicts === prConflicts) return changed;
    this.run("update tasks set pr_size = ?, pr_checks = ?, pr_conflicts = ? where id = ?", prSize, prChecks, prConflicts, taskId);
    return true;
  }

  /** The tasks whose PR polling keeps fresh, and whether a check of theirs is pending. Tasks with no worktree can't be looked up. */
  polledPrTasks(): { id: string; pending: boolean }[] {
    return this.all<TaskRow>("select * from tasks where pr_state in ('open', 'draft') and workspace_dir is not null")
      .filter((row) => prKeptFresh({ pr: toPullRequest(row), stepId: row.column_id, archivedAt: row.archived_at, workspaceId: row.workspace_id }))
      .map((row) => ({ id: row.id, pending: toPrChecks(row).some((c) => c.state === "pending") }));
  }

  /** A task not in Done in `projectPath` holding PR `number`: a second task for that PR would duplicate it. */
  taskHoldingPr(projectPath: string, number: number): TaskView | null {
    const row = this.get<TaskRow>("select * from tasks where project_path = ? and pr_number = ? and column_id != ? order by created_at limit 1", projectPath, number, DONE.id);
    return row ? this.views([row])[0]! : null;
  }

  /** An adopted PR's head branch, which the task's worktree checks out (CONTEXT.md). Null for every other task. */
  adoptedBranch(taskId: string): string | null {
    return this.row(taskId).adopted_branch;
  }

  /** Tasks under way (past Backlog, not Done, not archived) whose recorded PR closed without merging. */
  closedPrTasks(): string[] {
    return this.all<TaskRow>("select * from tasks where pr_state = 'closed' and column_id != ? and archived_at is null", DONE.id)
      .filter((row) => row.column_id !== this.tracks.find(row.track_id)?.steps[0]?.id)
      .map((row) => row.id);
  }

  /** The branch the task's worktree branched off. Null for main-checkout tasks or when git couldn't tell. */
  baseBranch(taskId: string): string | null {
    return this.row(taskId).base_branch;
  }

  // --- wrap-ups (Done actions) ---

  /** Starts the task's wrap-up, as its current one, at the first action. `summary` goes on the timeline. */
  beginWrapup(taskId: string, actions: readonly DoneAction[], init: { state: WrapupState; detail?: string | null; summary?: string }, pending?: EntryWork): WrapupRecord {
    this.row(taskId);
    const id = "wrp_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const at = this.now();
    this.tx(() => {
      this.run(
        "insert into wrapups (id, task_id, actions, position, state, detail, pending, started_at, updated_at) values (?, ?, ?, 0, ?, ?, ?, ?, ?)",
        id, taskId, JSON.stringify(actions), init.state, init.detail ?? null, pending ? JSON.stringify(pending) : null, at, at,
      );
      this.run("update tasks set wrapup_id = ?, updated_at = ? where id = ?", id, at, taskId);
      if (init.summary) this.addEvent(taskId, "wrapup", init.summary);
    });
    return this.currentWrapup(taskId)!;
  }

  /**
   * The entry's own work, handed to exactly one caller: cleared as it's read, and only while the
   * wrap-up is still the task's current one. Null once taken, or for an entry that left.
   */
  takePending(wrapupId: string): EntryWork | null {
    return this.tx(() => {
      const row = this.get<{ pending: string | null; current: string | null }>(
        "select w.pending, t.wrapup_id as current from wrapups w join tasks t on t.id = w.task_id where w.id = ?",
        wrapupId,
      );
      if (!row?.pending || row.current !== wrapupId) return null;
      this.run("update wrapups set pending = null where id = ?", wrapupId);
      return JSON.parse(row.pending) as EntryWork;
    });
  }

  /** Tasks whose current list has finished with its step's own work not yet taken: a restart cut it short. */
  pendingWorkTaskIds(): string[] {
    return this.all<{ id: string }>(
      "select t.id from tasks t join wrapups w on w.id = t.wrapup_id where w.state = 'done' and w.pending is not null and t.archived_at is null order by t.created_at",
    ).map((r) => r.id);
  }

  /** The wrap-up of the task's current visit to its step: Done's list, or a step's hooks. Null when none started. */
  currentWrapup(taskId: string): WrapupRecord | null {
    const row = this.get<WrapupRow>("select w.* from wrapups w join tasks t on t.wrapup_id = w.id where t.id = ?", taskId);
    return row ? toWrapupRecord(row) : null;
  }

  /**
   * Changes the wrap-up, with a timeline event when `summary` is given, while it's still its task's
   * current one. False (nothing written) once the task has left Done or started another wrap-up.
   */
  updateWrapup(
    id: string,
    patch: { position?: number; state?: WrapupState; detail?: string | null; agentId?: string | null; runId?: string | null },
    summary?: string,
  ): boolean {
    return this.tx(() => {
      const row = this.get<WrapupRow & { current: string | null }>("select w.*, t.wrapup_id as current from wrapups w join tasks t on t.id = w.task_id where w.id = ?", id);
      if (!row || row.current !== id) return false;
      this.run(
        "update wrapups set position = ?, state = ?, detail = ?, agent_id = ?, run_id = ?, updated_at = ? where id = ?",
        patch.position ?? row.position,
        patch.state ?? row.state,
        patch.detail !== undefined ? patch.detail : row.detail,
        patch.agentId !== undefined ? patch.agentId : row.agent_id,
        patch.runId !== undefined ? patch.runId : row.run_id,
        this.now(),
        id,
      );
      if (summary) this.addEvent(row.task_id, "wrapup", summary);
      return true;
    });
  }

  /**
   * Records how the current action ended, with its agent's session, and moves the list on to the
   * next one, running. False (nothing written) once it's no longer the task's current wrap-up.
   */
  advanceWrapup(id: string, result: WrapupResult["result"], summary?: string): boolean {
    return this.tx(() => {
      const row = this.get<WrapupRow>("select * from wrapups where id = ?", id);
      if (!row) return false;
      const results = parseResults(row.results);
      // A wrap-up from before results were recorded is short of its position: pad so this result lands at its action's index.
      while (results.length < row.position) results.push({ result: "done", agentId: null, runId: null });
      results.push({ result, agentId: row.agent_id, runId: row.run_id });
      if (!this.updateWrapup(id, { position: row.position + 1, state: "running", detail: null, agentId: null, runId: null }, summary)) return false;
      this.run("update wrapups set results = ? where id = ?", JSON.stringify(results), id);
      return true;
    });
  }

  /** Tasks whose current wrap-up hasn't finished: running, held or waiting on you. The reconciler looks at these. */
  openWrapupTaskIds(): string[] {
    return this.all<{ id: string }>(
      "select t.id from tasks t join wrapups w on w.id = t.wrapup_id where w.state in ('running', 'held', 'needs_you') and t.archived_at is null order by t.created_at",
    ).map((r) => r.id);
  }

  /** The current wrap-up whose command action this run is. */
  wrapupForRun(runId: string): WrapupRecord | null {
    const row = this.get<WrapupRow>("select w.* from wrapups w join tasks t on t.wrapup_id = w.id where w.run_id = ?", runId);
    return row ? toWrapupRecord(row) : null;
  }

  /** The current wrap-up whose agent action this session is. */
  wrapupForAgent(agentId: string): WrapupRecord | null {
    const row = this.get<WrapupRow>("select w.* from wrapups w join tasks t on t.wrapup_id = w.id where w.agent_id = ?", agentId);
    return row ? toWrapupRecord(row) : null;
  }

  /**
   * The task's workspace is gone (cleaned up, or archived in Paseo): unbind it and mark its sessions
   * archived. The base branch stays, so a re-created worktree keeps it. A no-op without a workspace.
   */
  forgetWorkspace(taskId: string, summary = "Workspace cleaned up"): void {
    const row = this.row(taskId);
    if (!row.workspace_id) return;
    this.tx(() => {
      this.run("update tasks set workspace_id = null, workspace_dir = null, workspace_kind = null, updated_at = ? where id = ?", this.now(), taskId);
      for (const { agent_id } of this.all<{ agent_id: string }>("select agent_id from task_agents where task_id = ? and state != 'archived'", taskId)) {
        this.run("update task_agents set state = 'archived', state_at = ? where agent_id = ?", this.now(), agent_id);
        this.markAgentArchived(agent_id);
      }
      this.addEvent(taskId, "cleanup", summary);
    });
  }

  /** The task's sessions were archived but its workspace stays bound (a kept worktree). */
  archiveSessions(taskId: string, summary: string): void {
    this.row(taskId);
    this.tx(() => {
      for (const { agent_id } of this.all<{ agent_id: string }>("select agent_id from task_agents where task_id = ? and state != 'archived'", taskId)) {
        this.run("update task_agents set state = 'archived', state_at = ? where agent_id = ?", this.now(), agent_id);
        this.markAgentArchived(agent_id);
      }
      this.addEvent(taskId, "cleanup", summary);
    });
  }

  // --- snapshots ---

  /** Records where the task's work ended up, with a timeline event. */
  addSnapshot(taskId: string, s: Omit<Snapshot, "at">): void {
    this.row(taskId);
    this.tx(() => {
      this.run(
        `insert into snapshots (task_id, at, branch, head, base, pr_url, pr_number, pr_state, files, additions, deletions, notes)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        taskId, this.now(), s.branch, s.head, s.base, s.pr?.url ?? null, s.pr?.number ?? null, s.pr?.state ?? null,
        s.diff?.files ?? null, s.diff?.additions ?? null, s.diff?.deletions ?? null, JSON.stringify(s.notes),
      );
      this.addEvent(taskId, "snapshot", `Snapshot: ${snapshotSummary(s)}`);
    });
  }

  latestSnapshot(taskId: string): Snapshot | null {
    const row = this.get<SnapshotRow>("select * from snapshots where task_id = ? order by id desc limit 1", taskId);
    return row ? toSnapshot(row) : null;
  }

  /** Throws while the task is archived: nothing moves or starts on a task that's off the board. */
  assertNotArchived(id: string): void {
    const task = this.getTask(id);
    if (task.archivedAt) throw new Error(`${task.key} is archived. Unarchive it first.`);
  }

  /**
   * Runs a start that awaits before its work lands (an agent's creation, a merge) with archiving refused
   * meanwhile, so nothing starts on a task archived halfway through.
   */
  async whileStarting<T>(id: string, start: () => Promise<T>): Promise<T> {
    this.assertNotArchived(id);
    this.starting.set(id, (this.starting.get(id) ?? 0) + 1);
    try {
      return await start();
    } finally {
      const left = (this.starting.get(id) ?? 1) - 1;
      if (left > 0) this.starting.set(id, left);
      else this.starting.delete(id);
    }
  }

  /** The work running on the task, worded to follow its key ("has a session working"), or null. */
  busyWith(task: TaskView): string | null {
    return this.starting.has(task.id)
      ? "is starting work"
      : this.agentsForTask(task.id).some((a) => a.state === "working" || a.state === "permission")
      ? "has a session working"
      : task.deploy?.state === "running"
        ? task.deploy.kind === "check" ? "is running its deploy check" : task.deploy.kind === "script" ? `is running ${stepLabel(this.tracks.find(task.trackId), task.stepId)}` : "is deploying"
        : task.wrapup?.state === "running"
          ? task.stepId === DONE.id ? "is running its Done actions" : `is running ${stepLabel(this.tracks.find(task.trackId), task.stepId)}'s hooks`
          : null;
  }

  /**
   * Takes the task off the board without changing it: step, card, workspace and sessions stay.
   * Refused with `ArchiveRefusedError` while work runs on it. `by` is you, or the agent that asked.
   */
  archiveTask(id: string, by: "you" | { label: string; agentId: string }): TaskView {
    const task = this.getTask(id);
    if (task.archivedAt) return task;
    const busy = this.busyWith(task);
    if (busy) throw new ArchiveRefusedError(`${task.key} ${busy}. Wait for it to finish, then archive it.`);
    // A step's unfinished hooks are forgotten (Done's wait for the unarchive): coming back isn't an entry, so nothing would finish them.
    const forget = task.stepId !== DONE.id && task.wrapup && task.wrapup.state !== "done" ? this.currentWrapup(id) : null;
    this.tx(() => {
      if (forget) {
        this.run("update tasks set wrapup_id = null where id = ?", id);
        if (forget.pending?.rework) this.addEvent(id, "automation", `Feedback dropped: the task was archived before ${stepLabel(this.tracks.find(task.trackId), task.stepId)}'s hooks finished`);
      }
      this.run("update tasks set archived_at = ?, updated_at = ? where id = ?", this.now(), this.now(), id);
      if (by === "you") this.addEvent(id, "archived", "Archived by you");
      else this.addEvent(id, "archived", `Archived by ${by.label}`, undefined, { kind: "agent", id: by.agentId });
    });
    return this.getTask(id);
  }

  /** Puts the task back on the board as it was; nothing starts. */
  unarchiveTask(id: string): TaskView {
    const row = this.row(id);
    if (!row.archived_at) return this.getTask(id);
    this.tx(() => {
      this.run("update tasks set archived_at = null, updated_at = ? where id = ?", this.now(), id);
      this.addEvent(id, "archived", "Unarchived by you");
    });
    return this.getTask(id);
  }

  /**
   * Parks the task for `park`, the ball the developer saw. A park for a ball the task no longer has is stored but
   * doesn't hold, so a request they haven't seen is never hidden; a move or a new report clears it. Not an edit: no event, and `updated_at` stays.
   */
  parkTask(id: string, park: Park): TaskView {
    this.row(id);
    this.run("update tasks set park_state = ?, park_reason = ?, park_since = ? where id = ?", park.state, park.reason, park.since, id);
    return this.getTask(id);
  }

  unparkTask(id: string): TaskView {
    this.row(id);
    this.run(`update tasks set ${UNPARK} where id = ?`, id);
    return this.getTask(id);
  }

  deleteTask(id: string): void {
    this.row(id);
    this.assertNoProjectRun(id);
    // Deleting the task would delete its run's record too, and with it what finds and stops the check's process.
    const run = this.currentDeploy(id);
    if (run?.kind === "check" && run.state === "running") throw new Error("Deploy check running. Try again once it finishes.");
    this.run("delete from tasks where id = ?", id);
  }

  // --- deploys ---

  /** Throws while the task runs something in its project's main checkout: a deploy, or an `in: project` script. */
  assertNoProjectRun(taskId: string): void {
    const run = this.get<{ id: string; kind: DeployKind; project_name: string }>(
      "select d.id, d.kind, t.project_name from deploys d join tasks t on t.id = d.task_id where d.task_id = ? and d.state = 'running' and d.kind in ('deploy', 'project') limit 1",
      taskId,
    );
    if (run?.kind === "deploy") throw new DeployRunningError();
    if (run) throw new ProjectRunError(this.runName(run.id), run.project_name);
  }

  /** What a run is called: its hook's name, else the step its task is in. */
  private runName(runId: string): string {
    const wrapup = this.wrapupForRun(runId);
    const action = wrapup?.actions[wrapup.position];
    if (action) return actionName(action);
    const task = this.get<{ track_id: string; column_id: string }>("select t.track_id, t.column_id from deploys d join tasks t on t.id = d.task_id where d.id = ?", runId)!;
    return stepLabel(this.tracks.find(task.track_id), task.column_id);
  }

  /**
   * Records a run before its command starts, as the task's current one (a Done command action's run
   * isn't: its wrap-up holds it). A deploy takes its project's slot: refused with
   * `ProjectSlotTakenError` while another one of the project runs. Checks and actions don't.
   */
  beginDeploy(input: {
    taskId: string;
    kind: DeployKind;
    command: string;
    env: EnvVar[];
    deadline: number;
    timeoutMinutes: number;
    skipExit?: number;
    summary: string;
  }): string {
    const task = this.row(input.taskId);
    const id = "dpl_" + randomUUID().replaceAll("-", "").slice(0, 12);
    this.tx(() => {
      if (input.kind === "deploy" || input.kind === "project") {
        const holder = this.projectSlotHolder(task.project_path);
        if (holder) throw new ProjectSlotTakenError(holder);
      }
      this.run(
        `insert into deploys (id, task_id, project_path, kind, state, command, env, started_at, deadline, timeout_minutes, skip_exit)
         values (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
        id, input.taskId, task.project_path, input.kind, input.command, JSON.stringify(input.env), this.now(), input.deadline,
        input.timeoutMinutes, input.skipExit ?? null,
      );
      const hook = input.kind === "action" || input.kind === "project";
      if (!hook) this.run("update tasks set deploy_id = ?, updated_at = ? where id = ?", id, this.now(), input.taskId);
      this.addEvent(input.taskId, hook ? "wrapup" : "deploy", input.summary);
    });
    return id;
  }

  /** The run's process has started: what a later tracker needs to find it again. */
  deployStarted(id: string, process: { pid: number; bootTime: number; dir: string }): void {
    this.run("update deploys set pid = ?, boot_time = ?, run_dir = ? where id = ?", process.pid, process.bootTime, process.dir, id);
  }

  /**
   * Records a run's result. The task's timeline gets `summary` (with the whole output as its detail)
   * while the run is still the task's current one, or its current wrap-up's. False when it had already finished.
   */
  finishDeploy(
    id: string,
    result: { state: Exclude<DeployState, "running">; exitCode?: number | null; reason?: string | null; outputTail?: string | null; summary: string; detail?: string | null },
  ): boolean {
    let finished = false;
    this.tx(() => {
      const { changes } = this.run(
        "update deploys set state = ?, exit_code = ?, reason = ?, output_tail = ?, finished_at = ? where id = ? and state = 'running'",
        result.state, result.exitCode ?? null, result.reason ?? null, result.outputTail ?? null, this.now(), id,
      );
      if (Number(changes) === 0) return;
      finished = true;
      const run = this.get<{ task_id: string; kind: DeployKind }>("select task_id, kind from deploys where id = ?", id)!;
      const task = this.row(run.task_id);
      const current = task.deploy_id === id || (task.wrapup_id !== null && this.get("select 1 as found from wrapups where id = ? and run_id = ?", task.wrapup_id, id) !== undefined);
      if (current) this.addEvent(run.task_id, run.kind === "action" || run.kind === "project" ? "wrapup" : "deploy", result.summary, undefined, undefined, result.detail ?? null);
    });
    return finished;
  }

  /** Runs whose result isn't known yet, deploys and checks. */
  runningDeploys(): DeployRecord[] {
    return this.all<DeployRow>("select * from deploys where state = 'running' order by started_at").map(toDeployRecord);
  }

  /** A run by its id, whatever it's for. */
  deployRun(id: string): DeployRecord | null {
    const row = this.get<DeployRow>("select * from deploys where id = ?", id);
    return row ? toDeployRecord(row) : null;
  }

  /** The run of the task's current Deploy visit. Null outside Deploy, and before a run. */
  currentDeploy(taskId: string): DeployRecord | null {
    const row = this.get<DeployRow>("select d.* from deploys d join tasks t on t.deploy_id = d.id where t.id = ?", taskId);
    return row ? toDeployRecord(row) : null;
  }

  /** Deploy checks that said "nothing to deploy" for a task still in that Deploy visit: it moves on to Done. */
  pendingCheckSkips(): { taskId: string; output: string }[] {
    return this.all<{ task_id: string; output_tail: string | null }>(
      "select d.task_id, d.output_tail from deploys d join tasks t on t.deploy_id = d.id where d.kind = 'check' and d.state = 'skip'",
    ).map((r) => ({ taskId: r.task_id, output: r.output_tail ?? "" }));
  }

  /**
   * Finished script step runs with an exit code that are still their task's step run and have no
   * outcome recorded yet: the results Workflow still has to route (FEAT-390). The outcome row is the
   * marker, so a result is routed exactly once, even one recorded while Paseo was unreachable.
   */
  unroutedScriptRuns(): { taskId: string; runId: string; stepId: string; command: string; exitCode: number; outputTail: string | null }[] {
    return this.all<{ task_id: string; id: string; column_id: string; command: string; exit_code: number; output_tail: string | null }>(
      `select d.task_id, d.id, r.column_id, d.command, d.exit_code, d.output_tail from deploys d
         join tasks t on t.deploy_id = d.id join column_runs r on r.agent_id = d.id
       where d.kind = 'script' and d.state != 'running' and d.exit_code is not null and not exists (select 1 from outcomes o where o.agent_id = d.id)`,
    ).map((r) => ({ taskId: r.task_id, runId: r.id, stepId: r.column_id, command: r.command, exitCode: r.exit_code, outputTail: r.output_tail }));
  }

  /** The step a script step run was recorded for. */
  scriptRunStep(runId: string): string | null {
    return this.get<{ column_id: string }>("select column_id from column_runs where agent_id = ? order by id desc limit 1", runId)?.column_id ?? null;
  }

  /** A script step run's outcome, in the history an agent's report goes into (`{outcome.<id>}`, `{prev.outcome}`, get_task). */
  recordScriptOutcome(taskId: string, stepId: string, runId: string, outcome: { kind: "done" | "issues"; message: string }): void {
    this.tx(() => {
      this.run("insert into outcomes (task_id, column_id, agent_id, kind, message, questions, at) values (?, ?, ?, ?, ?, null, ?)", taskId, stepId, runId, outcome.kind, outcome.message, this.now());
      this.run(`update tasks set ${UNPARK} where id = ?`, taskId);
    });
  }

  /** Takes back a script step run's outcome whose routing failed: unrouted again, the next reconcile routes it. */
  forgetScriptOutcome(runId: string): void {
    this.run("delete from outcomes where agent_id = ?", runId);
  }

  /** A merge step's result (FEAT-460), in the same history: a refusal is Review's handoff, and either ends the judged commit's walk. */
  recordMergeOutcome(taskId: string, stepId: string, outcome: { kind: "done" | "issues"; message: string }): void {
    this.recordScriptOutcome(taskId, stepId, MERGE_RUN_PREFIX + randomUUID(), outcome);
  }

  /**
   * The worktree's commit when the agent reported its newest outcome (null: it couldn't be read). Only the first
   * commit read counts: report_outcome reads it, and the turn end only fills it in when that didn't.
   */
  setOutcomeHead(agentId: string, head: string | null): void {
    this.run("update outcomes set head = ? where id = (select id from outcomes where agent_id = ? order by id desc limit 1) and head is null", head, agentId);
  }

  /**
   * The judged commit (CONTEXT.md): the one commit every agent step in the newest unbroken run of `done`s reported
   * at. A script step's `done` is passed over; any other outcome, or a merge step's result, ends the run.
   */
  judgedCommit(taskId: string): JudgedCommit {
    const track = this.tracks.find(this.row(taskId).track_id);
    const rows = this.all<{ agent_id: string; column_id: string; kind: string; head: string | null; agent: string | null }>(
      "select o.agent_id, o.column_id, o.kind, o.head, a.agent_id as agent from outcomes o left join task_agents a on a.agent_id = o.agent_id where o.task_id = ? order by o.id desc",
      taskId,
    );
    let judged: { sha: string; stepId: string } | null = null;
    for (const row of rows) {
      if (row.kind !== "done" || row.agent_id.startsWith(MERGE_RUN_PREFIX)) break;
      if (row.agent === null) continue;
      const name = stepLabel(track, row.column_id);
      if (!row.head) return { refused: `couldn't read the commit ${name} reported done at` };
      if (judged && row.head !== judged.sha) return { refused: `${name} reported done at ${row.head.slice(0, 7)}, ${stepLabel(track, judged.stepId)} at ${judged.sha.slice(0, 7)}` };
      judged = { sha: row.head, stepId: row.column_id };
    }
    return judged ? { sha: judged.sha } : { refused: "no step judged this PR" };
  }

  /** Makes the run the task's step run again after a move: a human step a failure was routed into shows it in its ball. */
  carryStepRun(taskId: string, runId: string): void {
    this.run("update tasks set deploy_id = ? where id = ?", runId, taskId);
  }

  /** The task whose deploy or `in: project` script holds the project's slot: one at a time. */
  projectSlotHolder(projectPath: string): SlotHolder | null {
    const row = this.get<{ id: string; task_id: string; title: string; project_name: string }>(
      "select d.id, d.task_id, t.title, t.project_name from deploys d join tasks t on t.id = d.task_id where d.project_path = ? and d.kind in ('deploy', 'project') and d.state = 'running' limit 1",
      projectPath,
    );
    return row ? { taskId: row.task_id, key: this.getTask(row.task_id).key, title: row.title, name: this.runName(row.id), projectName: row.project_name } : null;
  }

  getTask(id: string): TaskView {
    return this.views([this.row(id)])[0]!;
  }

  /**
   * The task's pending questions with the agent that asked them, as its ball shows them; null when it
   * has none. Read the same way as the ball, so a reply goes to the agent the developer sees.
   */
  pendingQuestions(taskId: string): { agentId: string; questions: Question[]; replyTo: ReplyTo; prompt: WaitPrompt | null } | null {
    const { view, asker } = this.build([this.row(taskId)])[0]!;
    if (!asker) return null;
    return { agentId: asker.agentId, questions: view.ball.questions, replyTo: view.ball.replyTo, prompt: asker.wait?.prompt ?? null };
  }

  /**
   * The plan approval or permission request the task's ball can answer, with the agent that waits on it and the
   * wait's message (a plan's text); null when there's none. Read the same way as the ball, like `pendingQuestions`.
   */
  pendingRequest(taskId: string): { agentId: string; request: BallRequest; message: string | null } | null {
    const { view, waiter } = this.build([this.row(taskId)])[0]!;
    if (!waiter || !view.ball.request) return null;
    return { agentId: waiter.agentId, request: view.ball.request, message: view.ball.message };
  }

  /**
   * The task a ref names: a key in any case (FEAT-12, feat-12), its number (12, #12), or a task id.
   * The number decides, so a key with another prefix still finds the task; its own `key` says which it is.
   */
  findTask(ref: string): TaskView | null {
    const parsed = parseTaskRef(ref);
    if (!parsed) return null;
    const row = "id" in parsed ? this.get<TaskRow>("select * from tasks where id = ?", parsed.id) : this.get<TaskRow>("select * from tasks where number = ?", parsed.number);
    return row ? this.views([row])[0]! : null;
  }

  listTasks(): TaskView[] {
    return this.views(this.all<TaskRow>("select * from tasks order by created_at"));
  }

  /**
   * What `board.get` serves (decision 33): the live tasks as cards, and counts of the settled ones per project and
   * track. `settledVersion` is their number and newest `updated_at`: a move, an archive, an unarchive or an edit
   * bumps `updated_at`, and a task going live or settled changes the number. It also folds in their attachments' and open
   * suggestions' number and newest time, which settled cards count.
   */
  boardPoll(): { tasks: CardView[]; settled: SettledGroup[]; settledVersion: string } {
    const tasks = this.views(this.all<TaskRow>(`select * from tasks where ${LIVE} order by created_at`, DONE.id)).map(toCard);
    const settled = this.all<SettledGroup>(
      `select project_path as projectPath, max(project_name) as projectName, track_id as trackId,
         sum(archived_at is null) as done, sum(archived_at is not null) as archived
       from tasks where not ${LIVE} group by project_path, track_id order by project_path, track_id`,
      DONE.id,
    ).map((g) => ({ ...g }));
    const v = this.get<{ n: number; at: string | null; files: string; ideas: string }>(
      `with s as (select id from tasks where not ${LIVE})
       select (select count(*) from s) as n, (select max(updated_at) from tasks where id in s) as at,
         (select count(*) || '@' || coalesce(max(created_at), '') from task_attachments where task_id in s) as files,
         (select sum(state = 'open') || '@' || coalesce(max(coalesce(state_at, reported_at)), '') from suggestions where task_id in s) as ideas`,
      DONE.id,
    )!;
    return { tasks, settled, settledVersion: `${v.n}:${v.at ?? ""}:${v.files}:${v.ideas}` };
  }

  /** Settled cards (`board.settled`), fetched when the board shows them: see `SettledQuery`. */
  settledCards(query: SettledQuery): CardView[] {
    const rows =
      query.kind === "archived"
        ? this.all<TaskRow>("select * from tasks where archived_at is not null order by updated_at desc")
        : query.trackId !== undefined
          ? this.all<TaskRow>(`select * from tasks where track_id = ? and not ${LIVE} and archived_at is null order by updated_at desc`, query.trackId, DONE.id)
          : this.all<TaskRow>(
              `select * from (select *, row_number() over (partition by project_path, track_id order by updated_at desc) as newest
                 from tasks where not ${LIVE} and archived_at is null) where newest <= ? order by updated_at desc`,
              DONE.id, DONE_VISIBLE,
            );
    return this.views(rows).map(toCard);
  }

  /** Every task as a card, settled ones included: agents' and tests' view, not the board's poll. */
  listCards(): CardView[] {
    return this.listTasks().map(toCard);
  }

  /**
   * The tasks under Needs you, parked ones left out unless asked (`needs-you.list`, the sidebar's popover; `list_needs_you`), newest first: the board's
   * funnel over live tasks only, since a settled one never needs you.
   */
  needsYouCards(includeParked = false): CardView[] {
    return this.views(this.all<TaskRow>(`select * from tasks where ${LIVE} order by updated_at desc`, DONE.id))
      .filter(includeParked ? waitsOnYou : needsYouNow)
      .map(toCard);
  }

  /** How many tasks are under Needs you (`needs-you.count`, Paseo's sidebar). */
  needsYouCount(): number {
    return this.needsYouCards().length;
  }

  /**
   * The tasks a board search shows, definitions included (`task.search`, decision 42): live matches as ids, since
   * the board's poll holds their cards, and settled ones as cards, since it doesn't.
   */
  searchTasks(query: string): { ids: string[]; tasks: CardView[] } {
    const matches = taskMatcher(query);
    if (!matches) return { ids: [], tasks: [] };
    const tracks = new Map(this.tracks.list().map((t) => [t.id, t]));
    const rows = this.all<{ id: string; number: number | null; track_id: string; title: string; description: string; live: number }>(
      `select id, number, track_id, title, description, ${LIVE} as live from tasks order by created_at`,
      DONE.id,
    ).filter((row) => matches({ key: rowKey(row, tracks.get(row.track_id)), title: row.title, description: row.description }));
    const settled = rows.filter((row) => !row.live).map((row) => row.id);
    return {
      ids: rows.filter((row) => row.live).map((row) => row.id),
      tasks: settled.length ? this.views(this.all<TaskRow>("select * from tasks where id in (select value from json_each(?)) order by created_at", JSON.stringify(settled))).map(toCard) : [],
    };
  }

  /** A few of a track's tasks to preview its prompts with (`tracks.preview-tasks`): live ones first, then the newest settled ones. */
  previewTasks(trackId: string, limit: number): { id: string; key: string; title: string; step: string }[] {
    const track = this.tracks.find(trackId);
    return this.all<{ id: string; number: number | null; track_id: string; title: string; column_id: string }>(
      `select id, number, track_id, title, column_id from tasks where track_id = ? order by ${LIVE} desc, updated_at desc limit ?`,
      trackId, DONE.id, limit,
    ).map((row) => ({ id: row.id, key: rowKey(row, track), title: row.title, step: stepLabel(track, row.column_id) }));
  }

  taskIdForWorkspace(workspaceId: string): string | null {
    return this.get<{ id: string }>("select id from tasks where workspace_id = ?", workspaceId)?.id ?? null;
  }

  /** Only worktree directories identify a task: main checkouts are shared by many workspaces. */
  taskIdForDirectory(directory: string): string | null {
    const rows = this.all<{ id: string }>("select id from tasks where workspace_dir = ?", directory);
    return rows.length === 1 ? rows[0]!.id : null;
  }

  // --- agents ---

  /** Ties a session's caller token to its agent id. The first binding wins, so a token can never be moved to another agent. */
  bindCallerToken(token: string, agentId: string): void {
    this.run("insert or ignore into caller_tokens (token, agent_id, created_at) values (?, ?, ?)", token, agentId, this.now());
  }

  /** The agent a caller token was bound to; null for a missing or unknown token. */
  callerAgent(token: string | null): string | null {
    if (!token) return null;
    return this.all<{ agent_id: string }>("select agent_id from caller_tokens where token = ?", token)[0]?.agent_id ?? null;
  }

  /** Whether a caller token was bound to the agent, so only that token identifies it. */
  hasCallerToken(agentId: string): boolean {
    return this.all("select 1 from caller_tokens where agent_id = ? limit 1", agentId).length > 0;
  }

  /** Registers an agent under a task. A later `step` registration wins over an earlier `adhoc` one. */
  attachAgent(input: {
    taskId: string;
    agentId: string;
    stepId: string | null;
    role: "step" | "adhoc" | "hook";
    /** A hook session's name, with role "hook". */
    hook?: string;
    title: string | null;
    state: AgentState;
    provider?: string | null;
  }): void {
    const existing = this.agentRow(input.agentId);
    this.tx(() => {
      if (existing) {
        if (input.role === "step") {
          this.run(
            "update task_agents set role = 'column', column_id = ?, title = coalesce(?, title), provider = coalesce(?, provider) where agent_id = ?",
            input.stepId, input.title, input.provider ?? null, input.agentId,
          );
        }
        return;
      }
      const now = this.now();
      this.run(
        `insert into task_agents (agent_id, task_id, column_id, role, hook, title, provider, state, state_at, started_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        // The database still stores a step's agent as role 'column'; toAgentRecord maps it back.
        input.agentId, input.taskId, input.stepId, input.role === "step" ? "column" : input.role, input.hook ?? null, input.title, input.provider ?? null, input.state, now, now,
      );
      const label = input.role === "step" ? "Session started" : input.role === "hook" ? `${input.hook} agent started` : "Ad-hoc session joined";
      this.addEvent(input.taskId, "agent", `${label}: ${input.title ?? input.agentId.slice(0, 8)}`);
    });
  }

  /**
   * Records an agent state change. Returns false when the agent isn't tracked or the
   * change was already recorded (same dedupe key), so replayed lifecycle events are no-ops.
   * `wait` says what a "permission" agent waits on; any other state clears it.
   */
  setAgentState(
    agentId: string,
    state: AgentState,
    opts: { summary?: string; lastMessage?: string | null; dedupeKey?: string; wait?: AgentWait | null } = {},
  ): boolean {
    const agent = this.agentRow(agentId);
    if (!agent) return false;
    // Only a waiting agent has a wait; leaving "permission" clears it, so a later request can't inherit it.
    const wait = state === "permission" ? (opts.wait ?? null) : null;
    const columns = waitColumns(wait);
    if (agent.state === state && !opts.summary) {
      // Still waiting, on something else (e.g. the reconciler labelling a row recorded without a kind):
      // the agent has been waiting since `state_at` all along, so only the wait changes.
      if (WAIT_COLUMNS.every((c, i) => agent[c] === columns[i])) return false;
      this.run(`update task_agents set ${WAIT_COLUMNS.map((c) => `${c} = ?`).join(", ")} where agent_id = ?`, ...columns, agentId);
      return true;
    }
    return this.tx(() => {
      if (opts.summary && !this.addEvent(agent.task_id, "agent_state", opts.summary, opts.dedupeKey)) return false;
      this.run(
        `update task_agents set state = ?, state_at = ?, state_seq = coalesce(state_seq, 0) + 1, last_message = coalesce(?, last_message), ${WAIT_COLUMNS.map((c) => `${c} = ?`).join(", ")} where agent_id = ?`,
        state, this.now(), opts.lastMessage ?? null, ...columns, agentId,
      );
      return true;
    });
  }

  /**
   * Stores what the agent reported about its current turn (null clears it).
   * A step agent's report is also appended to the task's outcome history, tagged with its step.
   * A second report in the same turn replaces the first in the history and the timeline (decision 67);
   * the turn keeps its first report's time, so the timeline counts every suggestion the turn stored.
   */
  setOutcome(agentId: string, outcome: Outcome | null): SuggestionCheck | null {
    const agent = this.agentRow(agentId);
    if (!agent) return null;
    return this.tx(() => {
      const replacing = outcome !== null && agent.outcome_kind !== null && !agent.outcome_stale && agent.outcome_at !== null;
      // Re-sending a question report to confirm a held suggestion often leaves the questions out: keep the turn's.
      const kept = replacing && outcome.kind === agent.outcome_kind && !outcome.questions?.length ? agent.outcome_questions : null;
      const questions = outcome?.questions?.length ? JSON.stringify(outcome.questions) : kept;
      const at = replacing ? agent.outcome_at! : outcome ? this.now() : null;
      this.run(
        "update task_agents set outcome_kind = ?, outcome_message = ?, outcome_questions = ?, outcome_stale = null, outcome_at = ? where agent_id = ?",
        outcome?.kind ?? null, outcome?.message ?? null, questions, at, agentId,
      );
      if (!outcome || !at) return null;
      // A replacing report keeps the turn's time, so the ball can look unchanged: lift the park here.
      this.run(`update tasks set ${UNPARK} where id = ?`, agent.task_id);
      if (agent.role === "column" && agent.column_id) {
        const previous = replacing ? this.get<{ id: number }>("select id from outcomes where agent_id = ? order by id desc limit 1", agentId) : undefined;
        if (previous) this.run("update outcomes set kind = ?, message = ?, questions = ?, head = null where id = ?", outcome.kind, outcome.message, questions, previous.id);
        else {
          this.run(
            "insert into outcomes (task_id, column_id, agent_id, kind, message, questions, at) values (?, ?, ?, ?, ?, ?, ?)",
            agent.task_id, agent.column_id, agentId, outcome.kind, outcome.message, questions, at,
          );
        }
      }
      const checked = outcome.suggestions?.length ? this.addSuggestions(agent.task_id, agentId, outcome.suggestions) : null;
      const added = this.get<{ n: number }>("select count(*) as n from suggestions where task_id = ? and agent_id = ? and reported_at >= ?", agent.task_id, agentId, at)!.n;
      // With a list, the message is only the intro: the first question says more.
      const said = parseQuestions(questions).questions?.[0]?.text ?? outcome.message;
      const more = added ? ` (+${added} suggested follow-up${added === 1 ? "" : "s"})` : "";
      const summary = `Reported ${outcome.kind}${said ? `: ${firstLine(said)}` : ""}${more}`;
      const key = `outcome:${agentId}:${at}`;
      const updated = replacing && Number(this.run("update events set summary = ? where dedupe_key = ?", summary, key).changes) > 0;
      // Without a key: a turn reported before events had one, or two turns in the same millisecond.
      if (!updated && !this.addEvent(agent.task_id, "outcome", summary, key)) this.addEvent(agent.task_id, "outcome", summary);
      return checked && { ...checked, all: this.suggestions(agent.task_id) };
    });
  }

  /**
   * Stores one suggested follow-up an unattended agent sent as `create_task`, at once and with the report's
   * repeat check. A stored one gets a timeline event, "<label> suggested “<title>”", linked to the agent.
   */
  suggest(taskId: string, agentId: string, suggestion: SuggestedFollowUp, label: string): SuggestionCheck {
    return this.tx(() => {
      const checked = this.addSuggestions(taskId, agentId, [suggestion]);
      if (!checked.skipped.length && !checked.held.length) {
        this.addEvent(taskId, "suggested", `${label} suggested “${suggestion.title}”`, undefined, { kind: "agent", id: agentId });
      }
      return { ...checked, all: this.suggestions(taskId) };
    });
  }

  /**
   * Stores a report's suggested follow-ups that are new to the task. A repeat of one the task has in any state
   * (or of an earlier item of this report) is skipped, so a dismissed one stays dismissed and a filed one isn't
   * offered again. A possible repeat is held: never stored, only named in the reply for the agent to confirm.
   */
  private addSuggestions(taskId: string, agentId: string, suggestions: readonly SuggestedFollowUp[]): Omit<SuggestionCheck, "all"> {
    const against = this.suggestions(taskId);
    const at = this.now();
    const skipped: SuggestionCheck["skipped"] = [];
    const held: SuggestionCheck["held"] = [];
    let position = 0;
    for (const s of suggestions) {
      const check = checkSuggestion(s.title, s.distinct === true, against);
      if (check.kind === "repeat") skipped.push({ title: s.title, of: check.of });
      else if (check.kind === "possible") held.push({ title: s.title, of: check.of });
      else {
        const { lastInsertRowid } = this.run(
          "insert into suggestions (task_id, agent_id, reported_at, position, title, description, track_id) values (?, ?, ?, ?, ?, ?, ?)",
          taskId, agentId, at, position++, s.title, s.description, s.trackId,
        );
        against.push(this.suggestions(taskId).find((v) => v.id === Number(lastInsertRowid))!);
      }
    }
    return { skipped, held };
  }

  /** The task's suggested follow-ups in every state, in the order they were reported. */
  suggestions(taskId: string): SuggestionView[] {
    return this.all<SuggestionRow & { openable: number }>(
      `select s.*, exists (select 1 from tasks t where t.id = s.filed_task_id) as openable
       from suggestions s where s.task_id = ? order by s.reported_at, s.id`,
      taskId,
    ).map(toSuggestionView);
  }

  /**
   * Files a suggested follow-up as a Backlog task in its task's project, as an agent's `create_task` would, with the
   * suggesting agent and its task as origin. One transaction: a failure leaves the suggestion open. Filing a filed
   * one returns the task it made, so filing twice never makes two.
   */
  fileSuggestion(id: number): { task: TaskView } {
    return this.tx(() => {
      const s = this.suggestionRow(id);
      if (s.state === "dismissed") throw new Error("Already dismissed: a dismissed suggestion can't be filed.");
      if (s.state === "filed" && s.filed_task_id) return { task: this.getTask(s.filed_task_id) };
      const from = this.row(s.task_id);
      const track = (s.track_id ? this.tracks.find(s.track_id) : undefined) ?? defaultTrack(this.tracks);
      const task = this.createTask({
        title: s.title, description: s.description, trackId: track?.id ?? "", projectPath: from.project_path, projectName: from.project_name,
        origin: { via: "suggestion", agentId: s.agent_id, taskId: from.id, title: from.title },
      });
      this.run("update suggestions set state = 'filed', filed_task_id = ?, filed_task_key = ?, state_at = ? where id = ?", task.id, task.key, this.now(), id);
      return { task };
    });
  }

  /** Closes an open suggested follow-up without filing it. `reopenSuggestion` undoes it. */
  dismissSuggestion(id: number): void {
    this.suggestionRow(id);
    this.run("update suggestions set state = 'dismissed', state_at = ? where id = ? and state = 'open'", this.now(), id);
  }

  /** Undoes a dismissal: the suggestion is open again. A filed one stays filed, since its task exists. */
  reopenSuggestion(id: number): void {
    this.suggestionRow(id);
    this.run("update suggestions set state = 'open', state_at = ? where id = ? and state = 'dismissed'", this.now(), id);
  }

  private suggestionRow(id: number): SuggestionRow {
    const row = this.get<SuggestionRow>("select * from suggestions where id = ?", id);
    if (!row) throw new Error("No suggested follow-up with that id: it may have been deleted with its task.");
    return row;
  }

  /** A new turn started: the agent's report stays to read, but no longer counts as this turn's (decision 61). */
  staleOutcome(agentId: string): void {
    this.run("update task_agents set outcome_stale = 1 where agent_id = ? and outcome_kind is not null", agentId);
  }

  /**
   * The turn whose end the reconciler applied, when no turn_ended came (decision 59): its id, "" when
   * Paseo gave none, null once the session starts another turn.
   */
  reconciledTurn(agentId: string): string | null {
    return this.agentRow(agentId)?.reconciled_turn ?? null;
  }

  setReconciledTurn(agentId: string, turnId: string | null): void {
    this.run("update task_agents set reconciled_turn = ? where agent_id = ?", turnId, agentId);
  }

  /** Bumped whenever the agent's state is written, so a read of Paseo taken before can be told stale. */
  stateSeq(agentId: string): number | null {
    return this.agentRow(agentId)?.state_seq ?? null;
  }

  /** Whether an event with this dedupe key was recorded, e.g. a turn's end. */
  hasEvent(dedupeKey: string): boolean {
    return this.get("select 1 from events where dedupe_key = ?", dedupeKey) !== undefined;
  }

  /** These events stay on the timeline, but no longer stop a later event with the same key. */
  releaseDedupeKeys(dedupeKeys: string[]): void {
    for (const key of dedupeKeys) this.run("update events set dedupe_key = null where dedupe_key = ?", key);
  }

  agent(agentId: string): TaskAgentRecord | null {
    const row = this.agentRow(agentId);
    return row ? toAgentRecord(row) : null;
  }

  agentsForTask(taskId: string): TaskAgentRecord[] {
    return this.all<AgentRow>("select * from task_agents where task_id = ? order by state_at, rowid", taskId).map(toAgentRecord);
  }

  /** When the task entered its current step: its newest move, or its creation. */
  stepEnteredAt(taskId: string): string {
    const moved = this.get<{ at: string }>("select at from events where task_id = ? and kind in ('moved', 'moved-in-done') order by id desc limit 1", taskId);
    return moved?.at ?? this.row(taskId).created_at;
  }

  /** The task's hook list (decision 60): its current step's hooks, with their state on this visit. */
  taskHooks(taskId: string): HookRow[] {
    const row = this.row(taskId);
    const track = this.tracks.find(row.track_id);
    const step = track ? findStep(track, row.column_id) : undefined;
    return taskHooks({
      stepId: row.column_id,
      before: step?.before ?? [],
      agents: this.agentsForTask(taskId),
      enteredAt: this.stepEnteredAt(taskId),
      wrapup: this.currentWrapup(taskId),
    });
  }

  /**
   * The newest `done` or `issues` outcome reported by a step agent: the handoff into the next step.
   * Read from the history, because an agent's current report is cleared whenever it starts a turn.
   */
  previousOutcome(taskId: string): string | null {
    return (
      this.get<{ message: string }>(
        "select message from outcomes where task_id = ? and kind in ('done', 'issues') order by id desc limit 1",
        taskId,
      )?.message ?? null
    );
  }

  /** The newest outcome any step agent reported, whatever its kind: what get_task shows as the latest report. */
  latestOutcome(taskId: string): (Outcome & { stepId: string }) | null {
    const row = this.get<{ column_id: string; kind: OutcomeKind; message: string; questions: string | null }>(
      "select column_id, kind, message, questions from outcomes where task_id = ? order by id desc limit 1",
      taskId,
    );
    return row ? { stepId: row.column_id, kind: row.kind, message: row.message, ...parseQuestions(row.questions) } : null;
  }

  /** The newest `done` message per step: what `{outcome.<step>}` renders. */
  doneOutcomes(taskId: string): Record<string, string> {
    const rows = this.all<{ column_id: string; message: string }>(
      "select column_id, message from outcomes where task_id = ? and kind = 'done' order by id",
      taskId,
    );
    return Object.fromEntries(rows.map((r) => [r.column_id, r.message]));
  }

  /**
   * Records that an agent took on a step's work: a new agent, or a continued session.
   * `request` marks a run you asked for from a human step (Request changes).
   */
  recordRun(taskId: string, stepId: string, agentId: string, request?: RunRequest): void {
    this.run(
      "insert into column_runs (task_id, column_id, agent_id, at, requested_from, return_to, feedback, resolution) values (?, ?, ?, ?, ?, ?, ?, ?)",
      taskId, stepId, agentId, this.now(), request?.from ?? null, request?.returnTo ?? null, request?.feedback ?? null, request?.resolution ?? null,
    );
  }

  /** Records a conflict resolution's verdict on that agent's newest run of the step, so it's read once. */
  settleResolution(taskId: string, stepId: string, agentId: string, verdict: "trivial" | "review"): void {
    this.run(
      "update column_runs set resolution = ? where id = (select id from column_runs where task_id = ? and column_id = ? and agent_id = ? order by id desc limit 1)",
      verdict, taskId, stepId, agentId,
    );
  }

  /** How many sessions the step's `hook` has started for the task. */
  hookRunCount(taskId: string, stepId: string, hook: string): number {
    return this.get<{ n: number }>("select count(*) as n from task_agents where task_id = ? and column_id = ? and role = 'hook' and hook = ?", taskId, stepId, hook)?.n ?? 0;
  }

  /** How many times work has started in this step for the task, runs you requested included. */
  stepRunCount(taskId: string, stepId: string): number {
    return this.get<{ n: number }>("select count(*) as n from column_runs where task_id = ? and column_id = ?", taskId, stepId)?.n ?? 0;
  }

  /**
   * The newest Request changes feedback since the target last ran, if any. A step: any feedback sent
   * since its last run. A hook: the feedback sent from its step since the hook last started a session.
   */
  pendingFeedback(taskId: string, target: { stepId: string; hook?: string }): string | null {
    const { stepId, hook } = target;
    if (hook === undefined) {
      return (
        this.get<{ feedback: string }>(
          `select feedback from column_runs where task_id = ? and feedback is not null
             and at > coalesce((select max(at) from column_runs where task_id = ? and column_id = ?), '')
           order by id desc limit 1`,
          taskId, taskId, stepId,
        )?.feedback ?? null
      );
    }
    return (
      this.get<{ feedback: string }>(
        `select feedback from column_runs where task_id = ? and requested_from = ? and feedback is not null
           and at > coalesce((select max(started_at) from task_agents where task_id = ? and column_id = ? and role = 'hook' and hook = ?), '')
         order by id desc limit 1`,
        taskId, stepId, taskId, stepId, hook,
      )?.feedback ?? null
    );
  }

  /** The newest run of this step (by `agentId` when given): its agent, and whether you requested it from a human step. */
  lastRun(
    taskId: string,
    stepId: string,
    agentId?: string,
  ): { agentId: string; requestedFrom: string | null; returnTo: string | null; resolution: string | null } | null {
    const row = this.get<{ agent_id: string; requested_from: string | null; return_to: string | null; resolution: string | null }>(
      "select agent_id, requested_from, return_to, resolution from column_runs where task_id = ? and column_id = ? and (? is null or agent_id = ?) order by id desc limit 1",
      taskId, stepId, agentId ?? null, agentId ?? null,
    );
    return row ? { agentId: row.agent_id, requestedFrom: row.requested_from, returnTo: row.return_to, resolution: row.resolution } : null;
  }

  /** How many times work has started in this step for the task. Runs you requested don't count: only loops do. */
  stepVisits(taskId: string, stepId: string): number {
    return (
      this.get<{ n: number }>("select count(*) as n from column_runs where task_id = ? and column_id = ? and requested_from is null", taskId, stepId)?.n ?? 0
    );
  }

  /** The agent that most recently ran this step, if it's still around. */
  lastAgentForStep(taskId: string, stepId: string): TaskAgentRecord | null {
    const row = this.get<AgentRow>(
      `select a.* from column_runs r join task_agents a on a.agent_id = r.agent_id
       where r.task_id = ? and r.column_id = ? and a.state != 'archived' order by r.id desc limit 1`,
      taskId, stepId,
    );
    return row ? toAgentRecord(row) : null;
  }

  /** Hands an existing session a new step's work. Its previous report no longer applies, nor shows. */
  continueAgent(agentId: string, stepId: string, summary: string): void {
    const agent = this.agentRow(agentId);
    if (!agent) throw new Error(`Agent ${agentId} isn't tracked`);
    this.tx(() => {
      this.run(
        "update task_agents set column_id = ?, role = 'column', state = 'working', state_at = ?, state_seq = coalesce(state_seq, 0) + 1, outcome_kind = null, outcome_message = null, outcome_questions = null, outcome_stale = null, outcome_at = null, reconciled_turn = null where agent_id = ?",
        stepId, this.now(), agentId,
      );
      this.addEvent(agent.task_id, "agent", summary);
    });
  }

  /** The agent that filed these tasks was archived: their "Created from" links no longer open. */
  markAgentArchived(agentId: string): void {
    this.run("update tasks set origin_archived_at = ? where origin_agent_id = ? and origin_archived_at is null", this.now(), agentId);
  }

  /** Sessions that filed tasks and haven't been seen archived: their links still open. */
  liveOriginAgentIds(): string[] {
    return this.all<{ id: string }>("select distinct origin_agent_id as id from tasks where origin_task_id is null and origin_agent_id is not null and origin_archived_at is null").map((r) => r.id);
  }

  /** Every live session of an unarchived task with a workspace, with what its composer chip shows (`sessions.live`). */
  liveSessions(): LiveSessionView[] {
    const live = this.all<{ agent_id: string; task_id: string }>(
      `select a.agent_id, a.task_id from task_agents a join tasks t on t.id = a.task_id
       where a.state != 'archived' and t.archived_at is null and t.workspace_id is not null order by a.rowid`,
    );
    const ids = JSON.stringify([...new Set(live.map((a) => a.task_id))]);
    const tasks = new Map(this.views(this.all<TaskRow>("select * from tasks where id in (select value from json_each(?))", ids)).map((t) => [t.id, t]));
    return live.flatMap(({ agent_id, task_id }) => {
      const task = tasks.get(task_id);
      return task?.workspaceId ? [{ agentId: agent_id, workspaceId: task.workspaceId, taskId: task.id, key: task.key, title: task.title, ball: task.ball.state, step: stepLabel(this.tracks.find(task.trackId), task.stepId), hasPr: task.pr !== null }] : [];
    });
  }

  trackedAgentIds(states: readonly AgentState[]): string[] {
    return this.all<{ agent_id: string }>("select agent_id from task_agents where state in (select value from json_each(?))", JSON.stringify(states)).map((r) => r.agent_id);
  }

  isTracked(agentId: string): boolean {
    return this.agentRow(agentId) !== undefined;
  }

  // --- events ---

  /**
   * A task link opens while that task exists; a session link until the session is archived; a URL always.
   * A detail longer than `inlineDetailMax` characters is left out and flagged `longDetail` (see `eventDetail`).
   */
  events(taskId: string, inlineDetailMax = Number.MAX_SAFE_INTEGER): TaskEventView[] {
    return this.all<{ id: number; at: string; kind: string; summary: string; link_kind: EventLink["kind"] | null; link_id: string | null; detail: string | null; long_detail: number | null; openable: number }>(
      `select e.id, e.at, e.kind, e.summary, e.link_kind, e.link_id,
         case when length(e.detail) > ?1 then null else e.detail end as detail, length(e.detail) > ?1 as long_detail,
         case e.link_kind
           when 'task' then exists (select 1 from tasks t where t.id = e.link_id)
           when 'url' then 1
           when 'agent' then not exists (select 1 from tasks t where t.id = e.task_id and t.origin_agent_id = e.link_id and t.origin_archived_at is not null)
             and not exists (select 1 from task_agents a where a.agent_id = e.link_id and a.state = 'archived')
           else 0
         end as openable
       from events e where e.task_id = ?2 order by e.id desc`,
      inlineDetailMax,
      taskId,
    ).map((e) => ({
      id: e.id,
      at: e.at,
      kind: e.kind,
      summary: e.summary,
      link: e.link_kind && e.link_id ? { kind: e.link_kind, id: e.link_id, openable: Boolean(e.openable) } : null,
      detail: e.detail,
      ...(e.long_detail ? { longDetail: true } : {}),
    }));
  }

  /** The "Closed by <bot>: <outcome>" line of a Done task a bot closed (`closeResearch`), null once the task has left Done since. */
  closedLine(taskId: string): string | null {
    // The close itself makes one move, into Done; any later one out of Done means that close no longer stands.
    return this.get<{ summary: string }>(
      `select c.summary from events c where c.task_id = ? and c.kind = 'closed'
         and (select count(*) from events m where m.task_id = c.task_id and m.kind = 'moved' and m.id > c.id) = 1 order by c.id desc limit 1`,
      taskId,
    )?.summary ?? null;
  }

  /** An event's detail in full, for one `events` left out. */
  eventDetail(id: number): string | null {
    return this.all<{ detail: string | null }>("select detail from events where id = ?", id)[0]?.detail ?? null;
  }

  /** `detail`: longer text the timeline can unfold, e.g. a reply as sent. */
  note(taskId: string, kind: string, summary: string, detail: string | null = null, link?: EventLink): void {
    this.addEvent(taskId, kind, summary, undefined, link, detail);
  }

  /** Returns false if an event with the same dedupe key already exists. */
  private addEvent(taskId: string, kind: string, summary: string, dedupeKey?: string, link?: EventLink, detail: string | null = null): boolean {
    const result = this.run(
      "insert into events (task_id, at, kind, summary, dedupe_key, link_kind, link_id, detail) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict(dedupe_key) do nothing",
      taskId, this.now(), kind, summary, dedupeKey ?? null, link?.kind ?? null, link?.id ?? null, detail,
    );
    return Number(result.changes) > 0;
  }

  // --- meta ---

  meta(key: string): string | null {
    return this.get<{ value: string }>("select value from meta where key = ?", key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.run("insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, value);
  }

  /** Why no task's PR can be looked up (gh missing or signed out), shown once on the board. Kept across plugin reloads. */
  prNotice(): string | null {
    return this.meta("pr_notice");
  }

  setPrNotice(text: string | null): void {
    // Every lookup says, and an unchanged poll must write nothing.
    if (text === this.prNotice()) return;
    if (text) this.setMeta("pr_notice", text);
    else this.run("delete from meta where key = 'pr_notice'");
  }

  // --- helpers ---

  private views(rows: readonly TaskRow[]): TaskView[] {
    return this.build(rows).map((b) => b.view);
  }

  /** The only place a TaskView is built, so the board and single-task reads can't drift apart. */
  private build(rows: readonly TaskRow[]): { view: TaskView; asker: TaskAgentRecord | undefined; waiter: TaskAgentRecord | undefined }[] {
    // One look at the tracks folder per call, however many cards: an edited track still shows on the next one.
    const tracks = new Map(this.tracks.list().map((t) => [t.id, t]));
    // One lookup each for every card's sessions, current version, attachment count and deploy run. The ids go in
    // as one JSON array, so the same statement serves one card or the whole board.
    const taskIds = JSON.stringify(rows.map((r) => r.id));
    const agentsByTask = new Map<string, TaskAgentRecord[]>();
    // rowid breaks ties the way the task_agents_task index did when sessions were read per task.
    for (const a of this.all<AgentRow>("select * from task_agents where task_id in (select value from json_each(?)) order by state_at, rowid", taskIds)) {
      const list = agentsByTask.get(a.task_id);
      if (list) list.push(toAgentRecord(a));
      else agentsByTask.set(a.task_id, [toAgentRecord(a)]);
    }
    const versionIds = JSON.stringify(rows.flatMap((r) => (r.version_id !== null ? [r.version_id] : [])));
    const versions = new Map(
      this.all<{ id: number; author: string; at: string }>("select id, author, at from task_versions where id in (select value from json_each(?))", versionIds).map((v) => [v.id, v]),
    );
    const attachmentCounts = new Map(
      this.all<{ task_id: string; n: number }>(
        "select task_id, count(*) as n from task_attachments where task_id in (select value from json_each(?)) group by task_id",
        taskIds,
      ).map((c) => [c.task_id, c.n]),
    );
    const suggestedCounts = new Map(
      this.all<{ task_id: string; n: number }>(
        "select task_id, count(*) as n from suggestions where state = 'open' and task_id in (select value from json_each(?)) group by task_id",
        taskIds,
      ).map((c) => [c.task_id, c.n]),
    );
    const originIds = JSON.stringify(rows.flatMap((r) => (r.origin_task_id !== null ? [r.origin_task_id] : [])));
    const originKeys = new Map(
      this.all<TaskRow>("select * from tasks where id in (select value from json_each(?))", originIds).map((o) => [o.id, rowKey(o, tracks.get(o.track_id))]),
    );
    const wrapupIds = JSON.stringify(rows.flatMap((r) => (r.wrapup_id !== null ? [r.wrapup_id] : [])));
    const wrapups = new Map(
      this.all<WrapupRow>("select * from wrapups where id in (select value from json_each(?))", wrapupIds).map((w) => [w.id, toWrapupRecord(w)]),
    );
    // A Done command action's run comes in the same lookup as Deploy runs.
    const runIds = [...wrapups.values()].flatMap((w) => (w.runId !== null ? [w.runId] : []));
    const deployIds = JSON.stringify([...rows.flatMap((r) => (r.deploy_id !== null ? [r.deploy_id] : [])), ...runIds]);
    const deploys = new Map(
      this.all<DeployRow>("select * from deploys where id in (select value from json_each(?))", deployIds).map((d) => [d.id, toDeployView(d)]),
    );
    // Each card's newest run, the steps a detour passes through (QA) aside: a trivial conflict resolution that
    // returned to its step reads as ready to merge.
    const newestRuns = new Map(
      this.all<{ task_id: string; requested_from: string | null; resolution: string | null; outcome_message: string | null }>(
        `select r.task_id, r.requested_from, r.resolution, a.outcome_message from column_runs r left join task_agents a on a.agent_id = r.agent_id
         where r.id in (select max(id) from column_runs where task_id in (select value from json_each(?)) and resolution is not 'detour' group by task_id)`,
        taskIds,
      ).map((r) => [r.task_id, r]),
    );
    return rows.map((row) => {
      const track = tracks.get(row.track_id);
      const step = track && findStep(track, row.column_id);
      const agents = agentsByTask.get(row.id) ?? [];
      const version = row.version_id !== null ? versions.get(row.version_id) : undefined;
      const attachmentCount = attachmentCounts.get(row.id) ?? 0;
      const deploy = (row.deploy_id !== null ? deploys.get(row.deploy_id) : undefined) ?? null;
      const wrapupRecord = row.wrapup_id !== null ? wrapups.get(row.wrapup_id) : undefined;
      const wrapup = wrapupRecord ? toWrapupView(wrapupRecord, wrapupRecord.runId !== null ? (deploys.get(wrapupRecord.runId) ?? null) : null, row.column_id) : null;
      const wrapupAgent = wrapup?.agentId ? agents.find((a) => a.agentId === wrapup.agentId) : undefined;
      const run = newestRuns.get(row.id);
      const resolved = run?.resolution === "trivial" && run.requested_from === row.column_id;
      const { ball, current, asker, waiter } = taskBall({
        stepId: row.column_id,
        stepName: stepLabel(track, row.column_id),
        stepHasAgent: !!step && isAgentStep(step),
        awaitingApproval: row.gate === "approval",
        agents,
        wrapup,
        wrapupAgent,
        deploy,
        conflictsResolved: resolved ? conflictVerdict(run.outcome_message).summary : null,
        routedHere: track ? track.steps.flatMap((c) => Object.entries(c.routes ?? {}).flatMap(([kind, to]) => (to === row.column_id ? [`${c.id}:${kind}`] : []))) : [],
        // A merge step's merge runs inside `whileStarting`, so a start in flight there is the merge.
        ...(step && isMergeStep(step) ? { mergeStep: { running: this.starting.has(row.id), prNumber: row.pr_number } } : {}),
      });
      const view: TaskView = {
        id: row.id,
        key: rowKey(row, track),
        title: row.title,
        description: row.description,
        trackId: row.track_id,
        stepId: row.column_id,
        projectPath: row.project_path,
        projectName: row.project_name,
        workspaceId: row.workspace_id,
        gate: row.gate,
        origin:
          row.origin_agent_id || row.origin_task_id
            ? { agentId: row.origin_agent_id, taskId: row.origin_task_id, taskKey: (row.origin_task_id && originKeys.get(row.origin_task_id)) ?? null, title: row.origin_title ?? "" }
            : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ball,
        currentAgentId: current?.agentId ?? null,
        versionId: row.version_id ?? 0,
        definitionAuthor: version?.author ?? "you",
        definitionAt: version?.at ?? row.created_at,
        attachmentCount,
        suggestedCount: suggestedCounts.get(row.id) ?? 0,
        pr: toPullRequest(row),
        prSize: row.pr_size ? (JSON.parse(row.pr_size) as PrSize) : null,
        prChecks: toPrChecks(row),
        prConflictsWith: row.pr_conflicts,
        wrapup,
        deploy,
        archivedAt: row.archived_at,
        parked: isParked(row.park_state && { state: row.park_state, reason: row.park_reason ?? "", since: row.park_since }, ball),
      };
      return { view, asker, waiter };
    });
  }

  private row(id: string): TaskRow {
    const row = this.get<TaskRow>("select * from tasks where id = ?", id);
    if (!row) throw new TaskNotFoundError(id);
    return row;
  }

  private agentRow(agentId: string): AgentRow | undefined {
    return this.get<AgentRow>("select * from task_agents where agent_id = ?", agentId);
  }

  private depth = 0;
  private tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("begin");
    this.depth++;
    let result: T;
    try {
      result = fn();
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    } finally {
      this.depth--;
    }
    this.onWrite();
    return result;
  }

  private readonly statements = new Map<string, StatementSync>();
  /** Prepared once and kept for the Store's life. Queries must have a fixed text, or this cache grows without bound. */
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private run(sql: string, ...params: SQLInputValue[]) {
    const result = this.statement(sql).run(...params);
    if (this.depth === 0) this.onWrite();
    return result;
  }

  private get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.statement(sql).get(...params);
    return row ? ({ ...row } as T) : undefined;
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.statement(sql).all(...params).map((r) => ({ ...r }) as T);
  }
}

// A move or a new report lifts a park outright: a ball without a since could otherwise match the old park again.
/** How many of a track's newest Done cards Show done fetches per project; the board folds Done past as many (`DONE_VISIBLE` on the client). */
const DONE_VISIBLE = 3;

/** A task as the board carries it: no definition and no PR checks (decision 37). */
function toCard({ description: _, prChecks: __, ...card }: TaskView): CardView {
  return card;
}

/**
 * A live task (CONTEXT.md), over a row of `tasks`: unarchived and not in Done, or in Done with its wrap-up
 * still running, held, waiting on you or failed (as in `shared/ball.ts`, Done's ball comes only from its
 * wrap-up). Bind Done's id once. The board's poll, its counts, the sidebar and search all use it, so they agree.
 */
const LIVE = "(tasks.archived_at is null and (tasks.column_id != ? or exists (select 1 from wrapups w where w.id = tasks.wrapup_id and w.state in ('running', 'held', 'needs_you', 'failed'))))";

const UNPARK = "park_state = null, park_reason = null, park_since = null";

/** The columns a session's wait is kept in, in the order `waitColumns` gives their values. */
const WAIT_COLUMNS = ["wait_kind", "wait_message", "wait_questions", "wait_prompt", "wait_request"] as const;

function waitColumns(wait: AgentWait | null): (string | null)[] {
  return [
    wait?.kind ?? null,
    wait?.message ?? null,
    wait?.questions.length ? JSON.stringify(wait.questions) : null,
    wait?.prompt ? JSON.stringify(wait.prompt) : null,
    wait?.request ? JSON.stringify(wait.request) : null,
  ];
}

/** The meta key of the highest task number ever given out, so a deleted task's number isn't handed out again. */
export const LAST_NUMBER_KEY = "task.last_number";
export const LAST_NUMBER = `select max(coalesce((select max(number) from tasks), 0), coalesce((select cast(value as integer) from meta where key = '${LAST_NUMBER_KEY}'), 0)) as n`;

function parseResults(results: string | null): WrapupResult[] {
  return results ? (JSON.parse(results) as WrapupResult[]) : [];
}

function toAgentRecord(a: AgentRow): TaskAgentRecord {
  const report = a.outcome_kind ? { kind: a.outcome_kind, message: a.outcome_message ?? "", ...parseQuestions(a.outcome_questions) } : null;
  return {
    agentId: a.agent_id,
    taskId: a.task_id,
    stepId: a.column_id,
    role: a.role === "column" ? "step" : a.role,
    hook: a.hook,
    title: a.title,
    provider: a.provider,
    state: a.state,
    stateAt: a.state_at,
    startedAt: a.started_at,
    lastMessage: a.last_message,
    outcome: a.outcome_stale ? null : report,
    report,
    reportAt: report ? a.outcome_at : null,
    wait: a.wait_kind
      ? {
          kind: a.wait_kind,
          message: a.wait_message,
          questions: parseQuestions(a.wait_questions).questions ?? [],
          ...(a.wait_prompt ? { prompt: JSON.parse(a.wait_prompt) as WaitPrompt } : {}),
          ...(a.wait_request ? { request: JSON.parse(a.wait_request) as WaitRequest } : {}),
        }
      : null,
  };
}

/** A stored question list (JSON, null for none) as an outcome's optional `questions`. */
function parseQuestions(json: string | null): { questions?: Question[] } {
  return json ? { questions: JSON.parse(json) as Question[] } : {};
}

/** The key the board shows for a task; the board search matches against the same one. A track that's gone keys by its template's prefix. */
function rowKey(row: { id: string; number: number | null; track_id: string }, track: Parameters<typeof keyPrefix>[1]): string {
  return row.number !== null ? taskKey(keyPrefix(row.track_id, track ?? findTemplate(row.track_id)), row.number) : row.id;
}

/** What the tracker did with a report's suggested follow-ups, for the reply to the agent (decision 67). */
export interface SuggestionCheck {
  /** Repeats, not added: `of` is the suggestion each repeats. */
  skipped: { title: string; of: SuggestionView }[];
  /** Possible repeats, not added unless the agent sends them again marked distinct. */
  held: { title: string; of: SuggestionView }[];
  /** Every suggestion of the task, after this report. */
  all: SuggestionView[];
}

interface SuggestionRow {
  id: number;
  task_id: string;
  agent_id: string;
  reported_at: string;
  title: string;
  description: string;
  track_id: string | null;
  state: SuggestionView["state"];
  filed_task_id: string | null;
  filed_task_key: string | null;
}

function toSuggestionView(r: SuggestionRow & { openable: number }): SuggestionView {
  return {
    id: r.id,
    agentId: r.agent_id,
    reportedAt: r.reported_at,
    title: r.title,
    description: r.description,
    trackId: r.track_id,
    state: r.state,
    filedTaskId: r.filed_task_id,
    filedTaskKey: r.filed_task_key,
    filedOpenable: Boolean(r.openable),
  };
}

function toDeployView(d: DeployRow): DeployRunView {
  return {
    id: d.id,
    kind: d.kind,
    state: d.state,
    command: d.command,
    startedAt: d.started_at,
    finishedAt: d.finished_at,
    exitCode: d.exit_code,
    reason: d.reason,
    outputTail: d.output_tail,
  };
}

function toWrapupRecord(w: WrapupRow): WrapupRecord {
  return {
    id: w.id,
    taskId: w.task_id,
    actions: JSON.parse(w.actions) as DoneAction[],
    position: w.position,
    state: w.state,
    detail: w.detail,
    agentId: w.agent_id,
    runId: w.run_id,
    results: parseResults(w.results),
    pending: w.pending ? (JSON.parse(w.pending) as EntryWork) : null,
  };
}

/** On Done, positions count the snapshot as the first action, as the card shows them ("2/4"). A step's hooks count only themselves. */
function toWrapupView(w: WrapupRecord, run: DeployRunView | null, stepId: string): WrapupView {
  const action = w.actions[Math.min(w.position, w.actions.length - 1)];
  const snapshot = stepId === DONE.id ? 1 : 0;
  return {
    position: Math.min(w.position, w.actions.length - 1) + 1 + snapshot,
    total: w.actions.length + snapshot,
    name: action ? actionName(action) : "Snapshot",
    kind: action?.kind ?? "archive-workspace",
    state: w.state,
    detail: w.detail,
    agentId: w.agentId,
    run,
    ...(action?.kind === "command" ? scriptKeys(action) : {}),
  };
}

function toDeployRecord(d: DeployRow): DeployRecord {
  return {
    ...toDeployView(d),
    taskId: d.task_id,
    projectPath: d.project_path,
    env: JSON.parse(d.env) as EnvVar[],
    process: d.pid !== null && d.boot_time !== null && d.run_dir !== null ? { pid: d.pid, bootTime: d.boot_time, dir: d.run_dir } : null,
    deadline: d.deadline,
    timeoutMinutes: d.timeout_minutes,
    skipExit: d.skip_exit,
  };
}

function toPullRequest(row: TaskRow): PullRequest | null {
  return row.pr_number !== null && row.pr_url && row.pr_state ? { number: row.pr_number, url: row.pr_url, state: row.pr_state } : null;
}

function toPrChecks(row: TaskRow): PrCheck[] {
  return row.pr_checks ? (JSON.parse(row.pr_checks) as PrCheck[]) : [];
}

function toSnapshot(r: SnapshotRow): Snapshot {
  return {
    at: r.at,
    branch: r.branch,
    head: r.head,
    base: r.base,
    pr: r.pr_url && r.pr_state ? { url: r.pr_url, number: r.pr_number, state: r.pr_state } : null,
    diff: r.files !== null ? { files: r.files, additions: r.additions ?? 0, deletions: r.deletions ?? 0 } : null,
    notes: JSON.parse(r.notes) as string[],
  };
}

function toVersionView(v: VersionRow): VersionView {
  return { id: v.id, at: v.at, author: v.author, kind: v.kind, title: v.title, description: v.description };
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 120 ? line.slice(0, 119) + "…" : line;
}


/** Whether `stepId` is an agent step of `track`: the only steps with step agent settings. */
function isAgentStepOf(track: Track | undefined, stepId: string): boolean {
  const step = track && findStep(track, stepId);
  return !!step && isAgentStep(step);
}
