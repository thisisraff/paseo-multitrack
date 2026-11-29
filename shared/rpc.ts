import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { agentSettingsSchema, taskModelsSchema } from "./agent-settings.ts";
import { AGENT_STATES, BALL_STATES, OUTCOME_KINDS } from "./ball.ts";
import { DONE_ACTION_KINDS } from "./done-actions.ts";
import { MAX_ATTACHMENT_BYTES, READ_CHUNK_BYTES, UPLOAD_CHUNK_BYTES } from "./attachment-refs.ts";
import { questionSchema } from "./questions.ts";
import { hostSettingsSchema, mergeSettingsSchema, sessionSettingsSchema } from "./settings.ts";
import { suggestionSchema } from "./suggestions.ts";
import { prCheckSchema, prSizeSchema, pullRequestSchema } from "./pull-request.ts";
import { snapshotSchema } from "./snapshot.ts";
import { hookRowSchema } from "./hook-rows.ts";
import { trackDefinitionSchema, trackDraftSchema, trackViewSchema } from "./track-schema.ts";

const ball = z.object({
  state: z.enum(BALL_STATES),
  reason: z.string(),
  since: z.string().nullable(),
  message: z.string().nullable(),
  questions: z.array(questionSchema),
  replyTo: z.enum(["message", "prompt"]).nullable(),
  request: z
    .object({
      requestId: z.string(),
      kind: z.enum(["permission", "plan"]),
      tool: z.string().nullable(),
      summary: z.string().nullable(),
      cut: z.literal(true).optional(),
      actions: z.array(z.object({ id: z.string(), label: z.string(), behavior: z.enum(["allow", "deny"]), variant: z.enum(["primary", "secondary", "danger"]).optional() })),
    })
    .optional(),
});

const outcome = z.object({ kind: z.enum(OUTCOME_KINDS), message: z.string(), questions: z.array(questionSchema).optional() });

const agentState = z.enum(AGENT_STATES);

/**
 * `action`: a hook script's run in the task's workspace. `project`: an `in: project` hook script's run in
 * the project's main checkout, which takes the project's slot as a deploy does. `deploy` and `check`: the
 * old Deploy step's runs.
 */
/** `script`: a script step's own run (FEAT-390), held as the task's step run like a Deploy step's. */
export const DEPLOY_KINDS = ["deploy", "check", "action", "project", "script"] as const;
/** `skip` and `proceed` are a deploy check's answers: nothing to deploy for this task, or deploy as usual. */
export const DEPLOY_STATES = ["running", "succeeded", "failed", "unknown", "skip", "proceed"] as const;
export type DeployKind = (typeof DEPLOY_KINDS)[number];
export type DeployState = (typeof DEPLOY_STATES)[number];

/** The run of the task's current visit to its Deploy step: a deploy, or a deploy check. */
export const deployRunSchema = z.object({
  id: z.string(),
  kind: z.enum(DEPLOY_KINDS),
  state: z.enum(DEPLOY_STATES),
  command: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Null while running, and when the result is unknown or the command couldn't start. */
  exitCode: z.number().nullable(),
  /** Why the result is unknown ("Timed out after 15 min"), or why the command couldn't start. */
  reason: z.string().nullable(),
  /** The last lines of the output; the whole output is on the timeline. */
  outputTail: z.string().nullable(),
});
export type DeployRunView = z.output<typeof deployRunSchema>;

/**
 * Where a Done task's list of actions stands (decision 57): running an action, finished (`done`),
 * or stopped at an action that failed, is held, needs you, or was never run (`stopped`: moved with
 * Done's actions off, or an agent action's session was lost).
 */
export const WRAPUP_STATES = ["running", "done", "failed", "held", "needs_you", "stopped"] as const;
export type WrapupState = (typeof WRAPUP_STATES)[number];

/** The task's current wrap-up, as the board shows it. Positions count the snapshot as the first action. */
export const wrapupSchema = z.object({
  /** The current action's place, 1-based, the snapshot being 1; `total` when the list has finished. */
  position: z.number(),
  total: z.number(),
  /** The current action's name and kind (the last action's once the list has finished). */
  name: z.string(),
  kind: z.enum(DONE_ACTION_KINDS),
  state: z.enum(WRAPUP_STATES),
  /** Why it's held, failed, needs you or stopped. */
  detail: z.string().nullable(),
  /** An agent action's session. */
  agentId: z.string().nullable(),
  /** A command action's run, running or last finished. */
  run: deployRunSchema.nullable(),
  /** The current action is a script that runs in the project's main checkout (`in: project`). */
  inProject: z.literal(true).optional(),
  /** The current action is a script that waits for your confirmation (`confirm: true`). */
  confirm: z.literal(true).optional(),
});
export type WrapupView = z.output<typeof wrapupSchema>;

export const taskSchema = z.object({
  id: z.string(),
  /** What you call the task in chat, e.g. FEAT-12: its track's key prefix and its task number. */
  key: z.string(),
  title: z.string(),
  description: z.string(),
  trackId: z.string(),
  stepId: z.string(),
  projectPath: z.string(),
  projectName: z.string(),
  workspaceId: z.string().nullable(),
  /** "approval" while the step's work waits for the developer to approve it. */
  gate: z.enum(["approval"]).nullable(),
  /**
   * Where the task came from: the agent that filed or suggested it (null for a follow-up you created), and its
   * task if it had one. `taskKey` is that task's key, null once it's deleted.
   */
  origin: z.object({ agentId: z.string().nullable(), taskId: z.string().nullable(), taskKey: z.string().nullable(), title: z.string() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ball,
  /** The agent to open when the card is clicked: the most recently active one. */
  currentAgentId: z.string().nullable(),
  /** The current version of the title and definition: edits pass it back to detect conflicts. */
  versionId: z.number(),
  /** Who wrote the current version ("you", or e.g. "Define agent"), and when. */
  definitionAuthor: z.string(),
  definitionAt: z.string(),
  attachmentCount: z.number(),
  /** How many of its suggested follow-ups are still open (decision 67). */
  suggestedCount: z.number(),
  /** The task's PR as of the last lookup that found one. */
  pr: pullRequestSchema.nullable(),
  /** PR size (CONTEXT.md): stays true after the PR merges or closes. Null until a lookup found it. */
  prSize: prSizeSchema.nullable(),
  /** PR checks (CONTEXT.md), as the last lookup found them. Only the task page shows them, so board cards don't carry them. */
  prChecks: z.array(prCheckSchema),
  /** PR conflicts (CONTEXT.md): the base branch GitHub says the PR can't merge into cleanly, as of the last lookup that knew. */
  prConflictsWith: z.string().nullable(),
  /** A Done task's list of actions (its wrap-up) since it last entered Done. Null elsewhere, and when the list was empty. */
  wrapup: wrapupSchema.nullable(),
  /** In a Deploy step: its current run, once one has started. Null elsewhere. */
  deploy: deployRunSchema.nullable(),
  /** When the task was archived: off the board until unarchived (decision 64). */
  archivedAt: z.string().nullable(),
  /** Set aside without resolving it, for the ball it has now: off the sidebar count (a parked item). */
  parked: z.boolean(),
});
export type TaskView = z.output<typeof taskSchema>;

/** A task as the board carries it: everything but the definition and the PR checks, which no board view shows (decision 37). */
export const cardSchema = taskSchema.omit({ description: true, prChecks: true });
export type CardView = z.output<typeof cardSchema>;

export const VERSION_KINDS = ["created", "edit", "restore", "kept_mine", "checkbox", "attachment_rename"] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

export const versionSchema = z.object({
  id: z.number(),
  at: z.string(),
  author: z.string(),
  kind: z.enum(VERSION_KINDS),
  title: z.string(),
  description: z.string(),
});
export type VersionView = z.output<typeof versionSchema>;

export const attachmentSchema = z.object({ name: z.string(), size: z.number(), mime: z.string(), createdAt: z.string() });
export type AttachmentView = z.output<typeof attachmentSchema>;

/** Whose files: a task's, or a New Task form's draft (adopted when the task is created). */
export const ownerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task"), id: z.string().min(1) }),
  z.object({ kind: z.literal("draft"), id: z.string().regex(/^drf_[a-z0-9]{8,40}$/) }),
]);
export type AttachmentOwner = z.output<typeof ownerSchema>;

/** A save either lands, or reports that someone else saved first (a normal result, not an error). */
const saveResult = z.union([z.object({ task: taskSchema }), z.object({ conflict: z.object({ version: versionSchema }) })]);

export const taskAgentSchema = z.object({
  agentId: z.string(),
  stepId: z.string().nullable(),
  role: z.enum(["step", "adhoc", "hook"]),
  /** A hook session's name ("QA") when `role` is "hook" (decision 49). */
  hook: z.string().nullable(),
  title: z.string().nullable(),
  state: agentState,
  stateAt: z.string(),
  /** When the session joined the task; unlike `stateAt` it never changes, so lists keep their order. */
  startedAt: z.string(),
  lastMessage: z.string().nullable(),
  /** What the agent reported about its latest turn; null once a later turn started without a report. */
  outcome: outcome.nullable(),
  /** What the agent last reported, in any turn: kept when you chat with it afterwards (decision 61). */
  report: outcome.nullable(),
  /** When `report` was made; unlike `stateAt`, a later turn doesn't move it. */
  reportAt: z.string().nullable(),
});
export type TaskAgentView = z.output<typeof taskAgentSchema>;

export const eventSchema = z.object({
  id: z.number(),
  at: z.string(),
  kind: z.string(),
  summary: z.string(),
  /** What the event points at: another task, a session, or a web page (`id` is the URL). `openable` is false once it's gone. */
  link: z.object({ kind: z.enum(["task", "agent", "url"]), id: z.string(), openable: z.boolean() }).nullable(),
  /** Long text kept with the event, e.g. a deploy's output. Shown folded. */
  detail: z.string().nullable(),
  /** `task.get` left a long `detail` out (it's polled): `event.detail` fetches it when the row is opened. */
  longDetail: z.boolean().optional(),
});
export type TaskEventView = z.output<typeof eventSchema>;

export const eventDetailRpc = defineRpc({
  name: "event.detail",
  input: z.object({ id: z.number() }),
  output: z.object({ detail: z.string().nullable() }),
});

/** How many settled tasks (CONTEXT.md) one project has in one track: plain Done ones, and archived ones. */
export const settledGroupSchema = z.object({ projectPath: z.string(), projectName: z.string(), trackId: z.string(), done: z.number(), archived: z.number() });
export type SettledGroup = z.output<typeof settledGroupSchema>;

/** Which settled cards to fetch: each project and track's newest Done ones, one track's every Done one, or every archived one. */
export const settledQuerySchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("done"), trackId: z.string().optional() }), z.object({ kind: z.literal("archived") })]);
export type SettledQuery = z.output<typeof settledQuerySchema>;

/**
 * The board's poll (decision 33): every live task (CONTEXT.md) as a card, and only counts of the settled ones, so
 * its size doesn't grow with Done and the archive. `settledVersion` changes whenever a settled list could have.
 */
export const boardGetRpc = defineRpc({
  name: "board.get",
  input: z.object({}),
  output: z.object({
    tasks: z.array(cardSchema),
    settled: z.array(settledGroupSchema),
    settledVersion: z.string(),
    /** Why no task's PR can be looked up (gh missing or signed out). Null while lookups work. */
    prNotice: z.string().nullable(),
    /** Project files that failed to load, shown on the board. Their projects deploy by hand. */
    recipeErrors: z.array(z.object({ file: z.string(), error: z.string() })),
  }),
});

/** Settled cards, fetched when Show done, a track's "Show N more" or Show archived shows them. Not polled. */
export const boardSettledRpc = defineRpc({
  name: "board.settled",
  input: settledQuerySchema,
  output: z.object({ tasks: z.array(cardSchema) }),
});

/** A live session of a task, as Paseo's composer chip (`client/task-pill.ts`) and sidebar badge (`client/TaskBadge.tsx`) show it. */
export const liveSessionSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  taskId: z.string(),
  key: z.string(),
  title: z.string(),
  ball: z.enum(BALL_STATES),
  /** The task's step, by name. */
  step: z.string(),
  /** The task has a PR, so the sidebar row already shows the host's PR item before the badge. */
  hasPr: z.boolean(),
});
export type LiveSessionView = z.output<typeof liveSessionSchema>;

/** Slim on purpose: every client polls it for the composer chips, phones included. */
export const sessionsLiveRpc = defineRpc({
  name: "sessions.live",
  input: z.object({}),
  output: z.object({ sessions: z.array(liveSessionSchema) }),
});

/** Slim on purpose, like `sessions.live`: Paseo's sidebar shows it on every client. */
export const needsYouCountRpc = defineRpc({
  name: "needs-you.count",
  input: z.object({}),
  output: z.object({ count: z.number() }),
});

/**
 * The tasks under Needs you, parked ones left out, for the sidebar's popover. Slim, like `sessions.live`: only
 * those cards, through the board's funnel, so its rows can't disagree with the board's Needs you.
 */
export const needsYouListRpc = defineRpc({
  name: "needs-you.list",
  input: z.object({}),
  output: z.object({ tasks: z.array(cardSchema) }),
});

export const taskGetRpc = defineRpc({
  name: "task.get",
  input: z.object({ id: z.string() }),
  output: z.object({
    task: taskSchema,
    agents: z.array(taskAgentSchema),
    events: z.array(eventSchema),
    attachments: z.array(attachmentSchema),
    /** The newest snapshot (the Delivered section). Null until the task first reaches Done. */
    snapshot: snapshotSchema.nullable(),
    /** The current step's hooks with their state on this visit (decision 60). Only here, never on the board's cards. */
    hooks: z.array(hookRowSchema),
    /** Its agents' suggested follow-ups, in every state, oldest report first (decision 67). */
    suggestions: z.array(suggestionSchema),
  }),
});

export const taskByWorkspaceRpc = defineRpc({
  name: "task.by-workspace",
  input: z.object({ workspaceId: z.string() }),
  /** Only the id: the panels asking fetch the task themselves (decision 37). */
  output: z.object({ taskId: z.string().nullable() }),
});

/**
 * The tasks a board search shows, matched on title, key and definition (decision 42). The board has no
 * definitions (decision 37) and polls only live tasks, so it asks the daemon: `ids` are the live matches,
 * whose cards the board already holds, and `tasks` the settled matches' cards.
 */
export const taskSearchRpc = defineRpc({
  name: "task.search",
  input: z.object({ query: z.string() }),
  output: z.object({ ids: z.array(z.string()), tasks: z.array(cardSchema) }),
});

export const taskCreateRpc = defineRpc({
  name: "task.create",
  input: z.object({
    title: z.string().trim().min(1),
    description: z.string().default(""),
    trackId: z.string(),
    projectPath: z.string().min(1),
    /** Files attached in the form; they move to the new task. */
    draftId: z.string().regex(/^drf_[a-z0-9]{8,40}$/).optional(),
    /** Create and start (decision 66): also enter the track's first step and start its agent. */
    start: z.boolean().optional(),
    /** With `start`: added after the first step's prompt, as in the start-session composer. */
    append: z.string().optional(),
    /** The New Task form's All steps pick: the task-wide agent settings. */
    models: agentSettingsSchema.optional(),
    /** The form's step picks: step agent settings by agent step of the track. */
    stepModels: z.record(z.string(), agentSettingsSchema).optional(),
    /** New follow-up: the task it's a follow-up of, recorded as its origin. */
    originTaskId: z.string().optional(),
  }),
  output: z.object({
    task: taskSchema,
    /** The session Create and start opened. */
    started: z.object({ agentId: z.string(), workspaceId: z.string() }).nullable().default(null),
    /** Why Create and start created the task but couldn't start its agent. */
    startError: z.string().nullable().default(null),
    /** Create and start entered a step whose hooks run first: "Build's hooks are running; its agent starts after them". */
    startNote: z.string().nullable().default(null),
  }),
});

export const taskUpdateRpc = defineRpc({
  name: "task.update",
  input: z.object({
    id: z.string(),
    title: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    /** The version the edit started from; a newer current version is a conflict unless `force`. */
    baseVersionId: z.number().optional(),
    /** Save anyway ("Keep mine"): the newer version stays in history. */
    force: z.boolean().optional(),
  }),
  output: saveResult,
});

export const taskVersionsRpc = defineRpc({
  name: "task.versions",
  input: z.object({ id: z.string() }),
  output: z.object({ versions: z.array(versionSchema) }),
});

export const taskRestoreRpc = defineRpc({
  name: "task.restore",
  input: z.object({ id: z.string(), versionId: z.number() }),
  output: z.object({ task: taskSchema }),
});

/** Ticks or unticks the `index`-th checkbox of the definition, if it hasn't changed since `baseVersionId`. */
export const taskToggleCheckboxRpc = defineRpc({
  name: "task.toggle-checkbox",
  input: z.object({ id: z.string(), baseVersionId: z.number(), index: z.number().int().min(0) }),
  output: saveResult,
});

export const attachmentListRpc = defineRpc({
  name: "attachment.list",
  input: z.object({ owner: ownerSchema }),
  output: z.object({ attachments: z.array(attachmentSchema) }),
});

/** Uploads go in chunks: a plugin call times out after 30 s, and one big base64 payload shows no progress. */
export const attachmentUploadBeginRpc = defineRpc({
  name: "attachment.upload-begin",
  input: z.object({
    owner: ownerSchema,
    name: z.string().min(1),
    size: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
    mime: z.string().default(""),
  }),
  output: z.object({ uploadId: z.string() }),
});

export const attachmentUploadChunkRpc = defineRpc({
  name: "attachment.upload-chunk",
  // Bounded to one chunk's base64, so a single call can't make the daemon buffer an arbitrary payload.
  input: z.object({ uploadId: z.string(), index: z.number().int().min(0), data: z.string().max(Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4) }),
  output: z.object({ received: z.number() }),
});

/** Returns the stored attachment: its name may carry a suffix ("log (2).txt") when the name was taken. */
export const attachmentUploadCommitRpc = defineRpc({
  name: "attachment.upload-commit",
  input: z.object({ uploadId: z.string() }),
  output: z.object({ attachment: attachmentSchema }),
});

export const attachmentUploadCancelRpc = defineRpc({
  name: "attachment.upload-cancel",
  input: z.object({ uploadId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

/** A slice of the file as base64. */
export const attachmentReadRpc = defineRpc({
  name: "attachment.read",
  input: z.object({ owner: ownerSchema, name: z.string(), offset: z.number().int().min(0), length: z.number().int().min(1).max(READ_CHUNK_BYTES) }),
  output: z.object({ data: z.string(), size: z.number() }),
});

export const attachmentRenameRpc = defineRpc({
  name: "attachment.rename",
  input: z.object({ owner: ownerSchema, from: z.string(), to: z.string().trim().min(1) }),
  output: z.object({ name: z.string() }),
});

export const attachmentRemoveRpc = defineRpc({
  name: "attachment.remove",
  input: z.object({ owner: ownerSchema, name: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Opens the file with the OS default app, on the daemon's machine. */
export const attachmentOpenRpc = defineRpc({
  name: "attachment.open",
  input: z.object({ owner: ownerSchema, name: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

export const draftDiscardRpc = defineRpc({
  name: "draft.discard",
  input: z.object({ draftId: z.string().regex(/^drf_[a-z0-9]{8,40}$/) }),
  output: z.object({ ok: z.literal(true) }),
});

export const taskMoveRpc = defineRpc({
  name: "task.move",
  input: z.object({
    id: z.string(),
    stepId: z.string(),
    /** Move to this track's step instead of the task's own track's. */
    trackId: z.string().optional(),
    /** Stop agents still running in the step being left. */
    stopRunning: z.boolean().default(true),
    /** Start the target step's agent, if it has agent work. */
    runAutomation: z.boolean().default(true),
    /** Moving to Done: run Done's actions after the snapshot. Off: they're recorded as not run, and the workspace is kept. */
    doneActions: z.boolean().default(true),
  }),
  output: z.object({ task: taskSchema }),
});

/**
 * A task's Models section: its task-wide and step agent settings, and per agent step of its track
 * what that step's agent would start with now, or why none could.
 */
export const taskModelsRpc = defineRpc({
  name: "task.models",
  input: z.object({ id: z.string() }),
  output: z.object({
    models: taskModelsSchema.nullable(),
    uses: z.record(
      z.string(),
      z.union([z.object({ provider: z.string(), model: z.string(), mode: z.string().optional(), effort: z.string().optional() }), z.object({ error: z.string() })]),
    ),
  }),
});

/** Sets a task's task-wide agent settings (`step` null) or one step's; null clears them. */
export const taskModelsSetRpc = defineRpc({
  name: "task.models-set",
  input: z.object({ id: z.string(), step: z.string().nullable(), settings: agentSettingsSchema.nullable() }),
  output: z.object({ task: taskSchema }),
});

/** "Clean up now" on a Done task that still has its workspace: the archive on its own, with the checks that hold it back. */
export const taskCleanupRpc = defineRpc({
  name: "task.cleanup",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

/**
 * The buttons on a Done task's list of actions: `resume` ("Run remaining actions") a stopped list,
 * `retry` a failed action, `skip` a held, failed or needs-you action, `force` ("Clean up anyway") a held archive,
 * `stop` a running `in: project` script, `run` a `confirm: true` script, as `confirmed`.
 */
export const taskDoneActionsRpc = defineRpc({
  name: "task.done-actions",
  input: z.object({ id: z.string(), op: z.enum(["resume", "retry", "skip", "force", "stop", "run"]), confirmed: z.lazy(() => confirmedScriptSchema).optional() }),
  output: z.object({ task: taskSchema }),
});

export const taskStartSessionRpc = defineRpc({
  name: "task.start-session",
  input: z.object({
    id: z.string(),
    /** `provider` or `provider/model`. Defaults to the provider the task last ran with. */
    provider: z.string().optional(),
    /** Overrides the step's prompt. */
    prompt: z.string().optional(),
    /** Added after the step's prompt (or after `prompt`, when both are given); also sent to a continued session. */
    append: z.string().optional(),
    /** Permission mode (Paseo `modeId`) for this session only; starts a fresh agent. */
    mode: z.string().optional(),
    /** Thinking effort (Paseo `thinkingOptionId`, per model) for this session only; starts a fresh agent. */
    thinking: z.string().optional(),
  }),
  /** Null ids: the start entered a step whose hooks run first, and its agent starts after them. */
  output: z.object({ task: taskSchema, agentId: z.string().nullable(), workspaceId: z.string().nullable() }),
});

const providerSchema = z.object({
  id: z.string(),
  /** Paseo's label, or the id when Paseo gives none. */
  label: z.string(),
  /** Paseo's status; `disabled` when Paseo reports the provider turned off. Only ready and loading ones are available (CONTEXT.md). */
  status: z.enum(["ready", "loading", "error", "unavailable", "disabled"]),
  /** Why Paseo can't use it, as Paseo reports it. */
  error: z.string().optional(),
  /** The mode the provider starts in without one set, from Paseo; null when Paseo reports none. */
  defaultMode: z.object({ id: z.string(), label: z.string() }).nullable(),
});
export type ProviderInfo = z.infer<typeof providerSchema>;

/** Every provider in Paseo's snapshot, in Paseo's order: the pickers offer the ready ones, provider setup lists all. */
export const sessionProvidersRpc = defineRpc({
  name: "session.providers",
  input: z.object({}),
  output: z.object({ providers: z.array(providerSchema), error: z.string().nullable() }),
});

export const sessionModesRpc = defineRpc({
  name: "session.modes",
  input: z.object({
    /** With a task: the composer's defaults, what a start with only `provider` picked would use. */
    taskId: z.string().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({
    /** The bare provider the modes belong to. */
    provider: z.string(),
    modes: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() })),
    /** The mode a start without a mode pick uses: with a task, the agent settings' choice; without, the saved default, if still offered. */
    defaultModeId: z.string().nullable(),
    /** The saved default when the provider no longer offers it. */
    staleDefaultModeId: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

const thinkingOptionSchema = z.object({ id: z.string(), label: z.string(), description: z.string().optional() });

export const sessionModelsRpc = defineRpc({
  name: "session.models",
  input: z.object({
    /** With a task: the composer's defaults, what a start with only `provider` picked would use. */
    taskId: z.string().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({
    /** The bare provider the models belong to. */
    provider: z.string(),
    /** Each model with its thinking options (Paseo `thinkingOptionId`s), which are per model. */
    models: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
        thinking: z.array(thinkingOptionSchema),
        defaultThinkingId: z.string().nullable(),
      }),
    ),
    /**
     * The model a start without a model pick uses. With a task: the agent settings' choice (decision 8),
     * and each model's `defaultThinkingId` is the effort it would get. Without one: Paseo's default.
     */
    defaultModelId: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const taskApproveRpc = defineRpc({
  name: "task.approve",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

export const taskRequestChangesRpc = defineRpc({
  name: "task.request-changes",
  input: z.object({
    id: z.string(),
    feedback: z.string().trim().min(1),
    /** From a human step only: the changes come straight back instead of through Review. Defaults to on. */
    skipReview: z.boolean().optional(),
    /** From a human step only: a conflict resolution, whose verdict decides the route back. `skipReview` is then ignored. */
    resolveConflicts: z.boolean().optional(),
    /** With `resolveConflicts`: the PR's base branch on GitHub now, to rebase onto. It can differ from the branch the task started from. */
    base: z.string().trim().min(1).optional(),
  }),
  output: z.object({ task: taskSchema }),
});

/** A reply to the task's pending questions, as the developer saw them: refused if the agent no longer waits on those. */
export const taskAnswerQuestionsRpc = defineRpc({
  name: "task.answer-questions",
  input: z.object({
    id: z.string(),
    questions: z.array(questionSchema),
    answers: z.array(z.object({ choices: z.array(z.string()), text: z.string() })),
  }),
  output: z.object({ task: taskSchema }),
});

/**
 * An answer to the task's plan approval or permission request, as the developer saw it (`requestId`): refused if the
 * agent no longer waits on it. `note` goes with a plan's refusal, as what to change.
 */
export const taskRespondPermissionRpc = defineRpc({
  name: "task.respond-permission",
  input: z.object({
    id: z.string(),
    requestId: z.string(),
    choice: z.union([z.enum(["allow", "deny"]), z.object({ actionId: z.string() })]),
    note: z.string().trim().max(2000).optional(),
  }),
  output: z.object({ task: taskSchema }),
});

export const taskRejectRpc = defineRpc({
  name: "task.reject",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

export const taskCompleteStepRpc = defineRpc({
  name: "task.complete-step",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

/** Looks up the task's PR now. `error` says why the lookup didn't reach GitHub; the task keeps its last known PR. */
export const taskRefreshPrRpc = defineRpc({
  name: "task.refresh-pr",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema, error: z.string().nullable() }),
});

export const taskDeleteRpc = defineRpc({
  name: "task.delete",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Takes the task off the board without deleting it (decision 64). Refused while work runs on it. */
export const taskArchiveRpc = defineRpc({
  name: "task.archive",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

/** Files a suggested follow-up as a Backlog task (decision 67) and returns that task; nothing starts without `start`. */
export const suggestionFileRpc = defineRpc({
  name: "suggestion.file",
  input: z.object({
    id: z.number(),
    /** File and start: also enter the new task's first step and start its agent, as Create and start does. */
    start: z.boolean().optional(),
  }),
  output: z.object({
    task: taskSchema,
    /** Why File and start filed the task but didn't start its first step. */
    startError: z.string().nullable().default(null),
    /** What the task waits on before its agent starts (the step's hooks). */
    startNote: z.string().nullable().default(null),
  }),
});

/** Closes an open suggested follow-up without filing it. */
export const suggestionDismissRpc = defineRpc({
  name: "suggestion.dismiss",
  input: z.object({ id: z.number() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Makes a dismissed suggested follow-up open again. */
export const suggestionReopenRpc = defineRpc({
  name: "suggestion.reopen",
  input: z.object({ id: z.number() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Puts an archived task back where it was; nothing starts. */
export const taskUnarchiveRpc = defineRpc({
  name: "task.unarchive",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

/** Parks a Needs you item for `ball`, the ball the row showed: it holds only while that is still the task's ball. */
export const taskParkRpc = defineRpc({
  name: "task.park",
  input: z.object({ id: z.string(), ball: z.object({ state: z.enum(BALL_STATES), reason: z.string(), since: z.string().nullable() }) }),
  output: z.object({ task: taskSchema }),
});

export const taskUnparkRpc = defineRpc({
  name: "task.unpark",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

export const tracksListRpc = defineRpc({
  name: "tracks.list",
  input: z.object({}),
  output: z.object({
    tracks: z.array(trackViewSchema),
    /** Track files that failed to load, shown on the board. */
    errors: z.array(z.object({ file: z.string(), error: z.string(), id: z.string().optional() })),
    /** The templates, without prompts (decision 37): what a new track can start from, and Reset to template's steps. */
    templates: z.array(trackViewSchema),
  }),
});

/** One track's full definition for the track editor, prompts included (decision 41). Only the editor asks. */
export const tracksGetRpc = defineRpc({
  name: "tracks.get",
  input: z.object({ trackId: z.string() }),
  output: z.object({
    definition: trackDefinitionSchema,
    /** The tracks folder on the daemon's machine. */
    dir: z.string(),
  }),
});

/** What Save would write for the draft: the track's file with the draft applied, comments kept. YAML is made on the server (decision 26). `copyOf`: for an unsaved copy, the track whose file Save starts from. */
export const tracksRenderRpc = defineRpc({
  name: "tracks.render",
  input: z.object({ draft: trackDraftSchema, copyOf: z.string().optional() }),
  output: z.object({ yaml: z.string() }),
});

/** Where a new track starts (decision 55). */
export const newTrackFromSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("blank") }),
  z.object({ kind: z.literal("template"), templateId: z.string() }),
  z.object({ kind: z.literal("copy"), trackId: z.string() }),
]);

/** A new track as an unsaved draft for the editor, its id and key made from the name. Writes nothing: Save with `create` does. */
export const tracksNewRpc = defineRpc({
  name: "tracks.new",
  input: z.object({ name: z.string(), from: newTrackFromSchema }),
  output: z.object({ definition: trackDefinitionSchema, dir: z.string() }),
});

/** Where a removed step's tasks go. */
const strandedMoveSchema = z.object({ from: z.string(), to: z.string() });

/**
 * Saves the draft to its track file. A file changed since `token` comes back as `conflict`; a save
 * that would strand tasks without a target for their step comes back as `stranded`, unwritten.
 * An invalid draft fails with the messages loading the file would give.
 */
const saveOutput = z.union([
  z.object({ definition: trackDefinitionSchema }),
  z.object({ conflict: trackDefinitionSchema }),
  z.object({ stranded: z.array(z.object({ stepId: z.string(), count: z.number() })) }),
]);

export const tracksSaveRpc = defineRpc({
  name: "tracks.save",
  input: z.object({
    draft: trackDraftSchema,
    token: z.string(),
    moves: z.array(strandedMoveSchema).default([]),
    /** Stop agents still running in a removed step when its tasks move. */
    stopRunning: z.boolean().default(true),
    /** The draft is a new track (`tracks.new`): its id must still be free. */
    create: z.boolean().default(false),
    /** With `create`: the track the draft copies, whose file the new one starts from (keeping its hooks). */
    copyOf: z.string().optional(),
  }),
  output: saveOutput,
});

/** "Reset to template" for a customized track: deletes its file. Answers like `tracks.save`. */
export const tracksResetRpc = defineRpc({
  name: "tracks.reset",
  input: z.object({ trackId: z.string(), token: z.string(), moves: z.array(strandedMoveSchema).default([]), stopRunning: z.boolean().default(true) }),
  output: saveOutput,
});

/**
 * Deletes a track (decision 55), moving every task to `targetTrackId` and stopping the track's
 * running agents. A file changed since `token` comes back as `conflict`, with nothing moved.
 */
export const tracksDeleteRpc = defineRpc({
  name: "tracks.delete",
  input: z.object({ trackId: z.string(), token: z.string(), targetTrackId: z.string() }),
  output: z.union([z.object({ deleted: z.object({ tasks: z.number(), agents: z.number() }) }), z.object({ conflict: trackDefinitionSchema })]),
});

/** The draft's prompt for a step or a Done agent action (its index in Done's actions), rendered for one of the track's tasks exactly as it would be sent now. Writes nothing. */
export const tracksPreviewRpc = defineRpc({
  name: "tracks.preview",
  input: z.object({ draft: trackDraftSchema, target: z.union([z.object({ stepId: z.string(), hook: z.number().int().min(0).optional() }), z.object({ doneAction: z.number().int().min(0) })]), taskId: z.string() }),
  /** `parts`: the prompt split into plain text and the values its placeholders filled, for the editor to tint. */
  output: z.object({ prompt: z.string(), parts: z.array(z.object({ text: z.string(), placeholder: z.string().optional() })) }),
});

/** The library prompts by name, your library over the shipped one, for the editor's preview without a task. */
export const tracksLibraryRpc = defineRpc({
  name: "tracks.library",
  input: z.object({}),
  output: z.object({ prompts: z.record(z.string(), z.string()) }),
});

/** A few of the track's tasks to preview its prompts with: live ones first, then the newest settled ones. Fetched once, not polled. */
export const tracksPreviewTasksRpc = defineRpc({
  name: "tracks.preview-tasks",
  input: z.object({ trackId: z.string() }),
  output: z.object({ tasks: z.array(z.object({ id: z.string(), key: z.string(), title: z.string(), step: z.string() })) }),
});

/** Opens the track's file with the OS default app, on the daemon's machine. */
export const tracksOpenFileRpc = defineRpc({
  name: "tracks.open-file",
  input: z.object({ trackId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

export const projectsListRpc = defineRpc({
  name: "projects.list",
  input: z.object({}),
  output: z.object({ projects: z.array(z.object({ name: z.string(), path: z.string() })) }),
});

/** What each Paseo project's file says, for the settings screen, which only shows it. */
export const projectFilesListRpc = defineRpc({
  name: "project-files.list",
  input: z.object({}),
  output: z.object({
    projects: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        file: z.discriminatedUnion("state", [
          z.object({ state: z.literal("missing") }),
          z.object({ state: z.literal("error"), error: z.string() }),
          z.object({
            state: z.literal("ok"),
            file: z.object({
              commands: z.record(z.string(), z.object({ command: z.string(), url: z.string().optional(), notes: z.string().optional() })),
              prompts: z.record(z.string(), z.string()),
              warnings: z.array(z.string()),
            }),
          }),
        ]),
      }),
    ),
  }),
});

/** The session defaults and Merge PR's choice. Answered in broken mode too, so the settings screen keeps working. */
export const hostSettingsGetRpc = defineRpc({
  name: "host-settings.get",
  input: z.object({}),
  output: hostSettingsSchema,
});

/** Replaces the given sections whole. The answer is what's saved now. */
export const hostSettingsSaveRpc = defineRpc({
  name: "host-settings.save",
  input: z.object({ sessions: sessionSettingsSchema.optional(), merge: mergeSettingsSchema.optional() }),
  output: hostSettingsSchema,
});

/**
 * Whether the tracker opened (decision 65). Answered in broken mode too, when every other RPC
 * rejects, so the board can show what's wrong and how to restore instead of an error string.
 */
export const trackerStatusSchema = z.object({
  /**
   * "missing": no database next to existing data. "broken": the database won't open or migrate. "tracks": the tracks
   * folder won't load. "ahead": a newer version of the plugin upgraded the database, which is left untouched. "older":
   * the database is in the old counter format, which this plugin no longer opens; it's left untouched too.
   */
  kind: z.enum(["ok", "missing", "broken", "tracks", "ahead", "older"]),
  dataDir: z.string(),
  dbPath: z.string(),
  backupsDir: z.string(),
  /** The absolute path of `scripts/restore-tracker.mjs` in the installed plugin, when the Paseo CLI told us. */
  restoreScript: z.string().optional(),
  /** The newest backup that passes its check (for "ahead", the newest pre-migration one); only when the tracker didn't open. */
  newestBackup: z.object({ name: z.string(), kind: z.enum(["daily", "pre-migration", "before-restore"]), time: z.string(), tasks: z.number() }).optional(),
  /** The underlying error, for "broken" and "tracks"; the migrations this plugin doesn't know, for "ahead"; the old-format version, for "older". */
  detail: z.string().optional(),
});
export type TrackerStatus = z.output<typeof trackerStatusSchema>;

export const trackerStatusRpc = defineRpc({
  name: "tracker.status",
  input: z.object({}),
  output: trackerStatusSchema,
});

/** What the Deploy step's "Are you sure?" shows: the project's recipe, word for word, and what it gets. */
export const deployConfirmationSchema = z.object({
  /** "manual": the project file is broken, you ship it yourself. "none": nothing to deploy, or no recipe. */
  recipe: z.enum(["manual", "none", "command", "agent"]),
  projectName: z.string(),
  /** Where the command runs: the project's root (main checkout). */
  cwd: z.string(),
  command: z.string().nullable(),
  timeoutMinutes: z.number().nullable(),
  /** The task's facts, passed as environment variables, never as text in the command. */
  env: z.array(z.object({ name: z.string(), value: z.string() })),
  /** Shown, but they don't block (e.g. "No PR found for this task"). */
  warnings: z.array(z.string()),
  /** Another task of this project is deploying: Deploy waits until its result is known. */
  waitingFor: z.object({ taskId: z.string(), title: z.string() }).nullable(),
});
export type DeployConfirmation = z.output<typeof deployConfirmationSchema>;
export type EnvVar = DeployConfirmation["env"][number];

/** What a `confirm: true` script's "Run…" shows (decision 43): the exact command, where it runs, its time limit and its environment. */
export const hookConfirmationSchema = z.object({
  /** The hook's name ("Deploy"). */
  name: z.string(),
  command: z.string(),
  /** The task's worktree, or the project's main checkout for an `in: project` script. */
  cwd: z.string(),
  timeoutMinutes: z.number(),
  env: deployConfirmationSchema.shape.env,
  /** Shown, but they don't block (e.g. "No PR found for this task"). */
  warnings: z.array(z.string()),
  /** Another task's script runs in the project's main checkout: Run waits until its result is known. */
  waitingFor: z.object({ taskId: z.string(), key: z.string(), title: z.string() }).nullable(),
});
export type HookConfirmation = z.output<typeof hookConfirmationSchema>;
/** What you confirmed: Run is refused when any of it changed since. */
export const confirmedScriptSchema = hookConfirmationSchema.pick({ command: true, cwd: true, timeoutMinutes: true, env: true });
export type ConfirmedScript = z.output<typeof confirmedScriptSchema>;

export const hookPrepareRpc = defineRpc({
  name: "hook.prepare",
  input: z.object({ id: z.string() }),
  /** Null once no confirm script of the task waits for you. */
  output: hookConfirmationSchema.nullable(),
});

export const deployPrepareRpc = defineRpc({
  name: "deploy.prepare",
  input: z.object({ id: z.string() }),
  /** Null once the task has left Deploy. */
  output: deployConfirmationSchema.nullable(),
});

export const deployStartRpc = defineRpc({
  name: "deploy.start",
  /** What you confirmed: refused when the recipe or the task's facts have changed since. */
  input: z.object({ id: z.string(), command: z.string(), timeoutMinutes: z.number(), env: deployConfirmationSchema.shape.env }),
  output: z.object({ task: taskSchema }),
});

export const deployStopRpc = defineRpc({
  name: "deploy.stop",
  input: z.object({ id: z.string() }),
  output: z.object({ task: taskSchema }),
});

/** A script step's running command's output so far (FEAT-390); null when nothing runs. The task page polls it while it runs. */
export const scriptOutputRpc = defineRpc({
  name: "script.output",
  input: z.object({ id: z.string() }),
  output: z.object({ output: z.string().nullable() }),
});

/** How the task's PR is merged: a merge commit if the repository allows it, else squash, else rebase (decision 44). */
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** What Merge PR's "Are you sure?" shows, looked up on GitHub just now. */
export const mergeConfirmationSchema = z.object({
  prNumber: z.number().int(),
  title: z.string(),
  url: z.string(),
  headBranch: z.string(),
  baseBranch: z.string(),
  /** The full sha: `merge.start` sends it back, so a push after you confirmed is refused by GitHub. */
  headSha: z.string(),
  /** Null when the repository allows no merge method (then `blockedReason` says so). */
  method: z.enum(MERGE_METHODS).nullable(),
  /** GitHub's word on checks and reviews, in plain words ("Ready to merge", "Behind main"). */
  checks: z.string(),
  /** Shown, but they don't block: GitHub decides. */
  warnings: z.array(z.string()),
  /** Why Merge can't run (a draft, conflicts, no longer open). Null when it can. */
  blockedReason: z.string().nullable(),
  /** "Delete the branch after merging" is on: the PR's branch goes from GitHub once merged. */
  deletesBranch: z.boolean(),
  /** The open PR conflicts with its base: the board offers to have the changes step's agent rebase it. */
  conflicts: z.boolean(),
  /**
   * Run Merge in a merge step (FEAT-460): `headSha` is the judged commit, `blockedReason` the merge step's own
   * refusal, and nobody looks at the PR after it merges.
   */
  mergeStep: z.boolean(),
});
export type MergeConfirmation = z.output<typeof mergeConfirmationSchema>;

export const mergePrepareRpc = defineRpc({
  name: "merge.prepare",
  input: z.object({ id: z.string() }),
  output: mergeConfirmationSchema,
});

/** What you confirmed: a head, base or method that differs by the time the merge runs is refused. */
export const mergeStartSchema = mergeConfirmationSchema.pick({ headSha: true, baseBranch: true, method: true });
export type MergeStart = z.output<typeof mergeStartSchema>;

/** Merges the task's PR at the head you confirmed, then finishes the step as Done with does. */
export const mergeStartRpc = defineRpc({
  name: "merge.start",
  input: z.object({ id: z.string() }).extend(mergeStartSchema.shape),
  output: z.object({ task: taskSchema }),
});
