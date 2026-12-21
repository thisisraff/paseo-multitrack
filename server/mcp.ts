import type { AgentSessionConfig } from "./paseo-ref.ts";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { refMarkdown } from "../shared/attachment-refs.ts";
import { OUTCOME_KINDS, type Outcome, type OutcomeKind } from "../shared/ball.ts";
import { errorMessage } from "../shared/errors.ts";
import type { PullRequest } from "../shared/pull-request.ts";
import { MAX_QUESTIONS, readQuestions } from "../shared/questions.ts";
import { MAX_SUGGESTIONS, readSuggestions, TITLE_MAX, type SuggestionView } from "../shared/suggestions.ts";
import { parseTaskRef, type TaskRef } from "../shared/task-key.ts";
import { DEFAULT_TRACK_ID, defaultTrack, matchTrack, trackChoices, type TrackSource } from "../shared/tracks.ts";
import type { Store, SuggestionCheck } from "./store.ts";
import type { NeedsYouRow, TaskListRow } from "./task-list.ts";

// A minimal MCP server (streamable HTTP, JSON responses only). Every Paseo agent gets
// create_task, get_task, list_tasks, list_needs_you, update_task, archive_task, start_task and close_research; task agents (in a task's workspace) also get
// report_outcome and attach_file. Agents
// identify themselves with the caller token in their URL, bound to their agent id when their
// session opens, or else with an x-agent-id header that Claude fills from the PASEO_AGENT_ID
// environment variable Paseo sets for every agent. Codex sends that header unexpanded (decision 16).

export const MCP_SERVER_NAME = "multitrack";

/** The env var that carries a session's caller token from agent creation to the session-open hook, which binds it. */
export const CALLER_ENV = "MULTITRACK_CALLER_TOKEN";

/**
 * Gives an agent being created a fresh caller token, as the `caller` param of its tracker URL and in its env.
 * The URL needs no expansion by the provider, so it names the session where the x-agent-id header can't (Codex).
 * A request without the tracker attached is left as it is.
 */
export function withCallerToken(request: { config: AgentSessionConfig; env?: Record<string, string> }): { config: AgentSessionConfig; env?: Record<string, string> } {
  const ours = request.config.mcpServers?.[MCP_SERVER_NAME];
  if (!ours || !("url" in ours)) return request;
  const token = randomBytes(18).toString("base64url");
  const url = new URL(ours.url);
  // set, not append: a token copied in from another agent's config is replaced.
  url.searchParams.set("caller", token);
  return {
    config: { ...request.config, mcpServers: { ...request.config.mcpServers, [MCP_SERVER_NAME]: { ...ours, url: url.toString() } } },
    env: { ...request.env, [CALLER_ENV]: token },
  };
}

// Kept by hand because Paseo's plugin compiler rejects imports outside client/, server/ and
// shared/, package.json included. test/mcp.test.ts holds it to package.json's version.
export const PLUGIN_VERSION = "1.0.1";
// Kept by hand for the same reason; test/package.test.ts holds it to paseo-plugin.json's id.
export const PLUGIN_ID = "multitrack";

/**
 * Which tools an agent sees, baked into its attachment URL. Looking the agent up at
 * `tools/list` would race: workflow agents are registered only after Paseo creates them.
 * URLs without a scope predate scopes and belong to task agents.
 */
export type McpScope = "task" | "session";
const SHARED_TOOLS = ["create_task", "get_task", "list_tasks", "list_needs_you", "update_task", "archive_task", "start_task", "close_research"];
const SCOPE_TOOLS: Record<McpScope, readonly string[]> = {
  task: [...SHARED_TOOLS, "report_outcome", "attach_file"],
  session: SHARED_TOOLS,
};

const LIST_LIMIT = 50;
const LIST_LIMIT_MAX = 200;

/** Starting work is the developer's call (decision 21): nothing in an agent's own judgment starts a task. */
const START_ONLY_WHEN = "Use it only when the developer explicitly asks to start it now; otherwise leave the task in Backlog.";
const START_RULE =
  "`start`: the task enters its track's first step and that step's agent starts, with the step's prompt and settings. " +
  "Only a session the developer is driving can start work; its subagents get the task filed in Backlog instead, and step and hook agents file nothing. " +
  START_ONLY_WHEN;

function createTaskTool(tracks: TrackSource) {
  const list = tracks.list();
  const fallback = defaultTrack(tracks)?.id;
  return {
    name: "create_task",
    description:
      "File a new task on the developer's Paseo task board, in Backlog. Nothing starts unless you pass `start`. " +
      'Only call this when the developer asks ("make that a task", "park this") or has approved your suggestion to file one. ' +
      "You may suggest filing a tangent, but ask first. In automated workflow steps nobody is there to approve, so a step or hook agent's call, or one from their subagents, files nothing: " +
      "it becomes a suggested follow-up on its task, which the developer files with one click, and `start` and `pr` are refused there. " +
      "There, list out-of-scope findings in `report_outcome`'s `suggestions` instead; subagents of a session the developer drives file in Backlog.\n" +
      "Before filing, call `list_tasks` (with `text`) to check the board doesn't already have it.\n" +
      "The new task's agents will NOT see this conversation, so the description must stand on its own: the why, relevant files, and findings so far.\n" +
      (fallback === DEFAULT_TRACK_ID ? "`track` (default `feature`, whose first step refines a short card):\n" : `\`track\` (default \`${fallback}\`):\n`) +
      list.map((t) => `- ${t.id}: ${t.description || t.name}`).join("\n") +
      "\n`project`: defaults to the project this session belongs to. Pass a project root path to file it in another repo.\n" +
      "`pr`: adopt an open PR of the project's repository (not a draft, not from a fork): the task works on that PR's branch, and its steps see the PR from the start. " +
      "Refused while another task that isn't Done holds the PR.\n" +
      START_RULE,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: `Short, card-sized (at most ${TITLE_MAX} characters).` },
        description: { type: "string", description: "Stands on its own: why, relevant files, findings so far." },
        track: { type: "string", description: `A track id or name: ${trackChoices(list)}.` },
        project: { type: "string", description: "Project root path (or name). Defaults to this session's project." },
        start: { type: "boolean", description: `Also start the track's first step now. ${START_ONLY_WHEN}` },
        prompt: { type: "string", description: "With `start`: added to the first step's prompt." },
        pr: { type: "integer", description: "The number of an open PR in the project for the task to adopt." },
        distinct: { type: "boolean", description: "Only when re-sending a suggestion the reply held as a possible repeat, and it isn't the same work." },
      },
      required: ["title", "description"],
    },
  };
}

const GET_TASK_TOOL = {
  name: "get_task",
  description:
    "Look up a task on the developer's board by its key (e.g. FEAT-12), when they mention one. " +
    "Returns its title, track, step and status, project, PR, definition and latest report. `12`, `#12` and a task id work too.",
  inputSchema: {
    type: "object",
    properties: { task: { type: "string", description: "The task key, e.g. FEAT-12." } },
    required: ["task"],
  },
};

const LIST_TASKS_TOOL = {
  name: "list_tasks",
  description:
    "List the tasks on the developer's board, newest-updated first, one short line each (key, title, track › step, PR, created and updated; on a Done task a bot closed, who closed it and its outcome). " +
    "Read-only. Rows have no definitions: get_task fetches one. Use it to check for duplicates before filing, or to see what's open. Filters combine.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: "Project root path or name, or `all`. Defaults to this session's project." },
      step: {
        type: "string",
        description: "A step id or name on any track (e.g. Backlog, review), `all` to include Done, or `archived` for archived tasks only. Default: every task not in Done. Archived tasks show only with `archived`.",
      },
      track: { type: "string", description: "A track id or name." },
      text: { type: "string", description: "Every word must appear in the title, key or definition. FEAT-12 or #12 finds that task." },
      limit: { type: "number", description: `At most this many rows (default ${LIST_LIMIT}, at most ${LIST_LIMIT_MAX}).` },
    },
  },
};

/** Agents may change other tasks, but only on the developer's word: nothing in code enforces it. */
const NOT_YOURS =
  "Edit or archive a task that isn't yours only when the developer asks; in automated workflow steps, suggest the change in your reported outcome instead.";

const LIST_NEEDS_YOU_TOOL = {
  name: "list_needs_you",
  description:
    "List the tasks waiting on the developer, as the board's Needs you shows them, newest first, one short line each " +
    "(key, title, track › step, why it waits: Approval, Question, Failed…, how long it has waited, pending questions, PR). " +
    "Read-only: it changes nothing. Archived tasks never show; parked ones only with `include_parked`.",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string", description: "Project root path or name, or `all`. Defaults to this session's project." },
      include_parked: { type: "boolean", description: "Also list the tasks the developer parked (default false)." },
    },
  },
};

const UPDATE_TASK_TOOL = {
  name: "update_task",
  description:
    "Update a task's card: its title and/or its description (the task's definition). Previous versions are kept. " +
    "A description edit names the definition version it was written on top of (`version`, from `get_task` or your prompt); if the card has changed since, it's refused and nothing is written: read it again and merge. " +
    "The description is markdown and replaces the whole definition. Keep attachment references (attachment:name, or the attached files' paths) as they are. " +
    "Done and archived tasks can't be edited. " +
    NOT_YOURS,
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The task key, e.g. FEAT-12. Only a tracked task's own agent may leave it out, to edit its own task." },
      title: { type: "string", description: `At most ${TITLE_MAX} characters.` },
      description: { type: "string", description: "The whole definition, with your change merged into the current text. Not blank." },
      version: {
        type: "integer",
        description: "The definition version your description was written on top of, from `get_task` or your prompt. Required with `description`.",
      },
    },
  },
};

const ARCHIVE_TASK_TOOL = {
  name: "archive_task",
  description:
    "Archive a task: it leaves the developer's board but keeps its card, history, attachments and task number, and its workspace and sessions stay as they are. " +
    "Refused while one of its sessions is working or a deploy runs: wait, or ask the developer. You can't unarchive or delete a task; only the developer can. " +
    NOT_YOURS,
  inputSchema: {
    type: "object",
    properties: { task: { type: "string", description: "The task key, e.g. FEAT-12." } },
    required: ["task"],
  },
};

const START_TASK_TOOL = {
  name: "start_task",
  description:
    "Start a task that's in Backlog: it enters its track's first step and that step's agent starts, with the step's prompt and settings. " +
    "Only a session the developer is driving can start work; step agents, hook agents and subagents are refused. " +
    START_ONLY_WHEN,
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The task key, e.g. FEAT-12." },
      prompt: { type: "string", description: "Added to the first step's prompt." },
    },
    required: ["task"],
  },
};

const OUTCOME_MAX = 200;

const CLOSE_RESEARCH_TOOL = {
  name: "close_research",
  description:
    "Close a finished Research or Spike task that waits in Decide: it goes to Done, as when the developer clicks Done with Decide, and its timeline and `list_tasks` say who closed it and with what outcome. " +
    "Only for bots, from their own chats: the bot that opened the task, or the Lead of its project if a bot opened it. Step agents, hook agents, subagents and ordinary sessions are refused, and so is every project without a Lead in the host settings. " +
    "Refused too while a session works on the task, its hooks haven't finished or its PR is open. " +
    "Suggested follow-ups stay open; the reply lists them, so bring the useful ones to the developer. The developer undoes a close by moving the task back to Decide.",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The task key, e.g. RES-12." },
      outcome: { type: "string", description: `What was decided and what happens with it, on one line of at most ${OUTCOME_MAX} characters.` },
      handed_over: {
        type: "boolean",
        description: "Pass true only when the developer handed over this very card to you. It's needed for a card no bot opened, another bot's card, or a parked one, and the task's history says \"handed over by you\" to the developer.",
      },
    },
    required: ["task", "outcome"],
  },
};

export const KEY_HINT = "A task key looks like FEAT-12 or BUG-7 (the track's prefix and the task number); 12 or #12 work too.";

const TASK_TOOLS = [
  {
    name: "report_outcome",
    description:
      "Report how this step of the tracked task went. Call it when you stop, then read the reply: if it asks about your suggestions, act on it before ending your turn. " +
      "done: step complete, message holds the complete result (the next step only sees this). " +
      "question: you need the developer's input. List each question in `questions`, unnumbered, with the options if any and your recommended answer (with options, mark the recommended one with `recommended: true` and put your reasoning in its description), " +
      "and keep them out of the message: the message is only the intro and context. " +
      "Then, in your last message in the session, write the same questions, numbered in the same order, with the same wording, recommended answers and options. " +
      "blocked: you can't continue, message says why. issues: found blockers that must be fixed, message lists them.\n" +
      "With any kind, list work outside this task's scope in `suggestions` (zero is fine): the developer files each as a task with one click.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: OUTCOME_KINDS },
        message: {
          type: "string",
          description: "Needed, except with kind question and its questions, or to re-send this turn's report of the same kind with only a held suggestion: leave it out then, and the report keeps its message.",
        },
        questions: {
          type: "array",
          maxItems: MAX_QUESTIONS,
          description: "Only with kind question: the questions you need answered, one per item.",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "The question (markdown)." },
              recommended: { type: "string", description: "Your recommended answer, only for a question without options. With options, mark one option `recommended: true` instead." },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string", description: "One line." },
                    recommended: { type: "boolean", description: "Your recommended answer. At most one option per question; put your reasoning in its description." },
                  },
                  required: ["label"],
                },
              },
            },
            required: ["text"],
          },
        },
        suggestions: {
          type: "array",
          maxItems: MAX_SUGGESTIONS,
          description: "Suggested follow-ups: only work outside this task's scope. Zero is fine.",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: `Short, card-sized (at most ${TITLE_MAX} characters).` },
              description: { type: "string", description: "Stands on its own: why, relevant files, findings so far. The new task's agents won't see this session." },
              track: { type: "string", description: "A track id or name, as for create_task. Defaults to the default track." },
              distinct: { type: "boolean", description: "Only when re-sending a suggestion the reply held as a possible repeat, and it isn't the same work." },
            },
            required: ["title", "description"],
          },
        },
      },
      required: ["kind"],
    },
  },
  {
    name: "attach_file",
    description:
      "Attach a file from this task's workspace (its worktree) to the tracked task, e.g. a screenshot or a recording, so the developer can open it from the task. " +
      "The file is copied, at most 25 MB. A relative path resolves from the workspace; files outside it are refused. " +
      "Returns the attachment reference (attachment:name) to put in your report. It doesn't change the task's definition.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file, relative to the workspace or absolute inside it." },
        name: { type: "string", description: "Optional name for the attachment (keep the extension). A taken name gets \" (2)\"." },
      },
      required: ["path"],
    },
  },
];

export interface CreatedTask {
  id: string;
  key: string;
  title: string;
  trackName: string;
  projectName: string;
  /** Asked to start: whether its first step started, or why not (the task is filed either way). */
  /** `waiting`: the first step's hooks run first, and its agent starts after them (`message` says so). */
  start?: { status: "started" | "waiting" | "refused" | "failed"; stepName?: string; message?: string };
}

/** An unattended agent's create_task, added as a suggested follow-up on `taskKey` instead of filed. */
export interface SuggestedTask {
  suggested: { taskKey: string; title: string; check: SuggestionCheck };
}

/** What get_task tells an agent about a task. */
export interface TaskSummary {
  key: string;
  title: string;
  trackName: string;
  stepName: string;
  ballReason: string;
  projectName: string;
  pr: PullRequest | null;
  description: string;
  /** The definition version, as History numbers it: what a description edit names. */
  version: number;
  /** The newest outcome a step agent reported. */
  latestOutcome: (Outcome & { stepName: string }) | null;
  /** When the task was archived, if it is. */
  archivedAt: string | null;
  /** The key of the task it's a follow-up of, while that task exists. */
  originKey: string | null;
  /** Its suggested follow-ups in every state (decision 67). */
  suggestions: SuggestionLine[];
}

/** What list_tasks filters by, as the agent passed it. Blank strings are unset. */
export interface TaskListInput {
  project?: string;
  step?: string;
  track?: string;
  text?: string;
  limit: number;
}

/** What list_needs_you tells an agent; `scope` as in TaskList. */
export interface NeedsYouList {
  scope: TaskList["scope"];
  rows: NeedsYouRow[];
}

/** What list_tasks tells an agent. `projectName` is null when every project is listed; `fellBack` when that's because the caller's project couldn't be told. */
export interface TaskList {
  scope: { projectName: string | null; fellBack: boolean };
  rows: TaskListRow[];
  total: number;
}

export interface McpToolHandlers {
  /** What the tracker did with the report's suggested follow-ups; null when it had none. */
  reportOutcome(agentId: string, outcome: Outcome): SuggestionCheck | null | Promise<SuggestionCheck | null>;
  /** Edits the card of the task `task` names, or without it the agent's own task. */
  /** A description edit is refused unless `version` is the card's current definition version; `version` in the reply is the new one. */
  updateTask(agentId: string, input: { task?: string; title?: string; description?: string; version?: number }): Promise<{ key: string; title: string; version: number }>;
  /** Attaches a file from the agent's task workspace to its task. `ref` is the `attachment:` reference. */
  attachFile(agentId: string, input: { path: string; name?: string }): Promise<{ name: string; ref: string }>;
  /** With `start`, a session you're driving also starts the task's first step, `prompt` added to its prompt. */
  /** A step or hook agent, or a subagent of one, files nothing: its call becomes a suggested follow-up on its task (`suggested`). */
  createTask(agentId: string, input: { title: string; description: string; track?: string; project?: string; start?: boolean; prompt?: string; pr?: number; distinct?: true }): Promise<CreatedTask | SuggestedTask>;
  /**
   * Starts the first step of the Backlog task `task` names, at a driven session's request. Throws,
   * changing nothing, when the caller can't start work or the task can't start; `error` when it didn't start.
   */
  startTask(agentId: string, input: { task: string; prompt?: string }): Promise<{ key: string; title: string; stepName: string; error: string | null; waiting?: string | null }>;
  /** Finishes Decide on the Research or Spike task `task` names. Throws, changing nothing, when this caller or the task's state doesn't allow it. `suggestions`: its open ones. */
  closeResearch(agentId: string, input: { task: string; outcome: string; handedOver: boolean }): Promise<{ key: string; title: string; suggestions: SuggestionLine[] }>;
  /** Archives the task `task` names. `already`: it was archived before. */
  archiveTask(agentId: string, task: string): Promise<{ key: string; title: string; already: boolean }>;
  /** The task a ref (a key, a number or a task id) names, or null. */
  getTask(ref: string): TaskSummary | null;
  /** The board's tasks as list_tasks shows them. `agentId` (null without the header) only picks the default project. */
  listTasks(agentId: string | null, input: TaskListInput): Promise<TaskList>;
  /** The board's Needs you as list_needs_you shows it. `agentId` (null without the header) only picks the default project. */
  listNeedsYou(agentId: string | null, input: { project?: string; includeParked: boolean }): Promise<NeedsYouList>;
}

/** The `mcpServers` + `toolPolicy` fragment to put on an agent's config. */
export interface McpAttachment {
  mcpServers: Record<string, { type: "http"; url: string; headers: Record<string, string>; alwaysLoad: boolean }>;
  toolPolicy: { preapproved: { kind: "mcp"; server: string; tool: string }[] };
}

export interface McpServerHandle {
  attachmentFor(scope: McpScope): McpAttachment;
  close(): Promise<void>;
}

/**
 * Agents keep the MCP URL they were created with, possibly for days, so the port and secret
 * are persisted and reused across plugin reloads and daemon restarts.
 */
export async function startMcpServer(store: Store, tracks: TrackSource, handlers: McpToolHandlers, log: (msg: string) => void): Promise<McpServerHandle> {
  let secret = store.meta("mcp.secret");
  if (!secret) {
    secret = randomBytes(18).toString("base64url");
    store.setMeta("mcp.secret", secret);
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/mcp" || url.searchParams.get("s") !== secret) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      // No server-initiated stream.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const scope: McpScope = url.searchParams.get("scope") === "session" ? "session" : "task";
    readBody(req)
      .then(async (body) => {
        const agentId = callerOf(store, req, url);
        const parsed: unknown = JSON.parse(body);
        const replies = (await Promise.all((Array.isArray(parsed) ? parsed : [parsed]).map((m) => handle(m, agentId, scope)))).filter((r) => r !== undefined);
        if (replies.length === 0) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      })
      .catch((err) => {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(err) } }),
        );
      });
  });

  async function handle(message: unknown, agentId: string | null, scope: McpScope): Promise<unknown> {
    const msg = message as { id?: string | number; method?: string; params?: Record<string, unknown> };
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        return reply({
          protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: PLUGIN_VERSION },
        });
      case "tools/list":
        return reply({ tools: toolsFor(scope) });
      case "tools/call": {
        const result = await callTool(agentId, scope, msg.params ?? {});
        // Refusals show how agents misuse the tools. Arguments stay out: they're long and may hold card text.
        if (result.isError) log(`agent ${agentId ?? "unknown"} ${String(msg.params?.name)} refused: ${result.content[0]?.text}`);
        return reply(result);
      }
      case "ping":
        return reply({});
      default:
        if (msg.id === undefined) return undefined; // notification
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }

  function toolsFor(scope: McpScope) {
    return [createTaskTool(tracks), GET_TASK_TOOL, LIST_TASKS_TOOL, LIST_NEEDS_YOU_TOOL, UPDATE_TASK_TOOL, ARCHIVE_TASK_TOOL, START_TASK_TOOL, CLOSE_RESEARCH_TOOL, ...TASK_TOOLS].filter((t) => SCOPE_TOOLS[scope].includes(t.name));
  }

  async function callTool(agentId: string | null, scope: McpScope, params: Record<string, unknown>) {
    const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], isError });
    if (typeof params.name !== "string" || !SCOPE_TOOLS[scope].includes(params.name)) return text(`Unknown tool: ${String(params.name)}`, true);
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    // A lookup changes nothing, so it doesn't need to know who's asking.
    if (params.name === "get_task") {
      try {
        return getTask(typeof args.task === "string" ? args.task : "");
      } catch (err) {
        return text(errorMessage(err), true);
      }
    }
    if (params.name === "list_tasks") {
      const arg = (name: string) => (typeof args[name] === "string" && args[name].trim() ? args[name].trim() : undefined);
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isFinite(args.limit))) return text(`limit must be a number, at most ${LIST_LIMIT_MAX}.`, true);
      const limit = args.limit === undefined ? LIST_LIMIT : Math.min(LIST_LIMIT_MAX, Math.max(1, Math.trunc(args.limit)));
      // Unknown arguments are otherwise ignored, so the renamed one is refused rather than quietly listing everything.
      if (args.column !== undefined) return text("list_tasks has no column parameter: filter by step", true);
      const input: TaskListInput = { project: arg("project"), step: arg("step"), track: arg("track"), text: arg("text"), limit };
      try {
        return text(formatTaskList(await handlers.listTasks(agentId, input), input));
      } catch (err) {
        return text(errorMessage(err), true);
      }
    }
    if (params.name === "list_needs_you") {
      if (args.include_parked !== undefined && typeof args.include_parked !== "boolean") return text("`include_parked` is a boolean.", true);
      const project = typeof args.project === "string" && args.project.trim() ? args.project.trim() : undefined;
      const includeParked = args.include_parked === true;
      try {
        return text(formatNeedsYou(await handlers.listNeedsYou(agentId, { project, includeParked }), includeParked));
      } catch (err) {
        return text(errorMessage(err), true);
      }
    }
    if (!agentId) {
      if (params.name === "update_task" || params.name === "archive_task" || params.name === "start_task" || params.name === "close_research") return text("Can't tell which session is calling (no agent id), so the task can't be changed from here.", true);
      if (params.name === "create_task") return text("Can't tell which session is calling (no agent id), so the task can't be filed from here.", true);
      if (params.name === "attach_file") return text("Can't tell which session is calling (no agent id), so the file can't be attached from this session.", true);
      return text("Can't tell which session is calling (no agent id). End your final message with [[outcome: <kind>]] instead.", true);
    }
    try {
      if (params.name === "create_task") {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const description = typeof args.description === "string" ? args.description.trim() : "";
        if (!title) return text("Pass a title.", true);
        if (title.length > TITLE_MAX) return text(`Keep the title card-sized: at most ${TITLE_MAX} characters. Put the detail in the description.`, true);
        if (!description) return text("Pass a description that stands on its own: the new task's agents won't see this conversation.", true);
        const trackRef = typeof args.track === "string" && args.track.trim() ? args.track.trim() : undefined;
        const track = trackRef && matchTrack(tracks.list(), trackRef)?.id;
        if (trackRef && !track) return text(`Unknown track "${trackRef}". Use one of: ${trackChoices(tracks.list())}.`, true);
        const project = typeof args.project === "string" && args.project.trim() ? args.project.trim() : undefined;
        const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
        if (args.start !== undefined && typeof args.start !== "boolean") return text("`start` is a boolean: true to start the task now, or leave it out.", true);
        // Dropping it silently would file a task the agent thinks carries its prompt.
        if (prompt && args.start !== true) return text("`prompt` only goes with `start: true`: it's added to the first step's prompt. Leave it out, or put it in the description.", true);
        if (args.pr !== undefined && !(Number.isInteger(args.pr) && (args.pr as number) > 0)) return text("`pr` must be a PR number, e.g. 205.", true);
        const pr = args.pr as number | undefined;
        const created = await handlers.createTask(agentId, { title, description, track, project, ...(args.start === true ? { start: true, prompt } : {}), ...(pr !== undefined ? { pr } : {}), ...(args.distinct === true ? { distinct: true as const } : {}) });
        if ("suggested" in created) {
          log(`agent ${agentId} create_task became a suggested follow-up on ${created.suggested.taskKey}`);
          return text(suggestedReply(created.suggested, tracks));
        }
        log(`agent ${agentId} filed task ${created.key} (${created.id})${created.start ? `, start ${created.start.status}` : ""}`);
        const start = created.start;
        if (start?.status === "started") {
          return text(`Filed ${created.key} “${created.title}” in ${created.trackName} for ${created.projectName} and started ${start.stepName}. Tell the user, then carry on with your own work.`);
        }
        if (start?.status === "waiting") {
          return text(`Filed ${created.key} “${created.title}” in ${created.trackName} for ${created.projectName} and moved it to ${start.stepName}: ${start.message}. Tell the user, then carry on with your own work.`);
        }
        if (start?.status === "refused") return text(`${start.message?.replace(/\.$/, "")}; filed ${created.key} in Backlog. It won't start until the developer starts it. Tell the user.`);
        if (start?.status === "failed") return text(`Filed ${created.key}, but ${start.stepName} didn't start: ${start.message}. Tell the user; they can start it from the task.`);
        return text(
          `Filed ${created.key} “${created.title}” in ${created.trackName} · Backlog for ${created.projectName}. ` +
            "It won't start until the developer starts it. Tell the user you filed it, then carry on with your own work.",
        );
      }
      if (params.name === "start_task") {
        const ref = typeof args.task === "string" ? args.task.trim() : "";
        const parsed = parseTaskRef(ref);
        if (!parsed) return text(ref ? `“${ref}” isn't a task key. ${KEY_HINT}` : `Pass \`task\`, the task key. ${KEY_HINT}`, true);
        const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
        const started = await handlers.startTask(agentId, { task: ref, ...(prompt ? { prompt } : {}) });
        log(`agent ${agentId} started ${started.key}${started.error ? ` (failed: ${started.error})` : ""}`);
        if (started.error) return text(`${keyNote(parsed, started.key)}${started.key} “${started.title}” moved to ${started.stepName}, but ${started.stepName} didn't start: ${started.error}. Tell the user; they can start it from the task.`);
        if (started.waiting) return text(`${keyNote(parsed, started.key)}Moved ${started.key} “${started.title}” to ${started.stepName}: ${started.waiting}. Tell the user, then carry on with your own work.`);
        return text(`${keyNote(parsed, started.key)}Started ${started.key} “${started.title}” in ${started.stepName}. Tell the user, then carry on with your own work.`);
      }
      if (params.name === "close_research") {
        const ref = typeof args.task === "string" ? args.task.trim() : "";
        const parsed = parseTaskRef(ref);
        if (!parsed) return text(ref ? `“${ref}” isn't a task key. ${KEY_HINT}` : `Pass \`task\`, the task key. ${KEY_HINT}`, true);
        const outcome = typeof args.outcome === "string" ? args.outcome.trim() : "";
        if (!outcome) return text("Pass an outcome: what was decided, on one line.", true);
        if (/[\r\n\u2028\u2029]/.test(outcome)) return text("Keep the outcome to one line.", true);
        if (outcome.length > OUTCOME_MAX) return text(`Keep the outcome to at most ${OUTCOME_MAX} characters.`, true);
        if (args.handed_over !== undefined && typeof args.handed_over !== "boolean") return text("`handed_over` is a boolean.", true);
        const closed = await handlers.closeResearch(agentId, { task: ref, outcome, handedOver: args.handed_over === true });
        log(`agent ${agentId} closed ${closed.key}`);
        const followUps = closed.suggestions.length ? ["", "Its suggested follow-ups are still open. Bring the useful ones to the developer:", ...closed.suggestions.map(suggestionLine)] : [];
        return text([`${keyNote(parsed, closed.key)}Closed ${closed.key} “${closed.title}”: it's in Done. The developer can undo it by moving it back to Decide.`, ...followUps].join("\n"));
      }
      if (params.name === "report_outcome") {
        const kind = OUTCOME_KINDS.find((k) => k === args.kind);
        if (!kind) return text("kind must be done, issues, question or blocked.", true);
        const outcome: Outcome = { kind, message: typeof args.message === "string" ? args.message : "" };
        // Only a question outcome waits on answers: another kind's list would be lost.
        if (kind !== "question" && Array.isArray(args.questions) && args.questions.length > 0) {
          return text(`Questions go with kind \`question\`. Send kind \`question\` to ask them, or leave \`questions\` out to report ${kind}.`, true);
        }
        if (kind === "question") {
          const read = readQuestions(args.questions);
          if ("error" in read) return text(read.error, true);
          if (read.questions.length > 0) outcome.questions = read.questions;
        }
        const suggested = readSuggestions(args.suggestions, tracks.list());
        if ("error" in suggested) return text(suggested.error, true);
        if (suggested.suggestions.length > 0) outcome.suggestions = suggested.suggestions;
        const check = await handlers.reportOutcome(agentId, outcome);
        log(`agent ${agentId} reported ${kind}`);
        return text(reportReply(kind, check, tracks));
      }
      if (params.name === "update_task") {
        const ref = typeof args.task === "string" && args.task.trim() ? args.task.trim() : undefined;
        const parsed = ref === undefined ? null : parseTaskRef(ref);
        if (ref !== undefined && !parsed) return text(`“${ref}” isn't a task key. ${KEY_HINT}`, true);
        const patch = {
          title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
        };
        if (patch.title === undefined && patch.description === undefined) return text("Pass a title and/or a description.", true);
        if (patch.title && patch.title.length > TITLE_MAX) return text(`Keep the title card-sized: at most ${TITLE_MAX} characters. Put the detail in the description.`, true);
        if (args.version !== undefined && !Number.isInteger(args.version)) return text("`version` is a whole number: the definition version get_task shows.", true);
        const version = args.version as number | undefined;
        const updated = await handlers.updateTask(agentId, { ...(ref ? { task: ref } : {}), ...patch, ...(version !== undefined ? { version } : {}) });
        return text(`${parsed ? keyNote(parsed, updated.key) : ""}Updated ${updated.key} “${updated.title}”: the card is at version ${updated.version}.`);
      }
      if (params.name === "archive_task") {
        const ref = typeof args.task === "string" ? args.task.trim() : "";
        const parsed = parseTaskRef(ref);
        if (!parsed) return text(ref ? `“${ref}” isn't a task key. ${KEY_HINT}` : `Pass \`task\`, the task key. ${KEY_HINT}`, true);
        const archived = await handlers.archiveTask(agentId, ref);
        if (archived.already) return text(`${keyNote(parsed, archived.key)}${archived.key} “${archived.title}” was already archived.`);
        log(`agent ${agentId} archived ${archived.key}`);
        return text(
          `${keyNote(parsed, archived.key)}Archived ${archived.key} “${archived.title}”: it's off the board, with its card, history and number kept. Only the developer can unarchive it.`,
        );
      }
      if (params.name === "attach_file") {
        const path = typeof args.path === "string" ? args.path.trim() : "";
        if (!path) return text("Pass the path of a file in the task's workspace.", true);
        const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
        const attached = await handlers.attachFile(agentId, { path, ...(name ? { name } : {}) });
        log(`agent ${agentId} attached ${attached.name}`);
        return text(`Attached as \`${attached.ref}\`. Reference it in your report, e.g. ${refMarkdown(attached.name, false)}.`);
      }
      return text(`Unknown tool: ${String(params.name)}`, true);
    } catch (err) {
      return text(errorMessage(err), true);
    }
  }

  function getTask(ref: string) {
    const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], isError });
    const parsed = parseTaskRef(ref);
    if (!parsed) return text(`“${ref}” isn't a task key. ${KEY_HINT}`, true);
    const task = handlers.getTask(ref);
    if (!task) return text(`No task ${ref.trim()} on the board. ${KEY_HINT}`, true);
    return text(keyNote(parsed, task.key) + formatTask(task));
  }

  const port = await listen(server, Number(store.meta("mcp.port") ?? 0));
  try {
    store.setMeta("mcp.port", String(port));
  } catch (err) {
    // The plugin was disposed (database closed) before listen() called back. Nobody holds a
    // handle to this server, so release the port here or the next load can't reclaim it.
    await new Promise((resolve) => server.close(resolve));
    throw err;
  }
  const url = `http://127.0.0.1:${port}/mcp?s=${secret}`;
  log(`MCP server listening on 127.0.0.1:${port}`);

  return {
    attachmentFor: (scope) => ({
      mcpServers: {
        [MCP_SERVER_NAME]: { type: "http", url: `${url}&scope=${scope}`, headers: { "x-agent-id": "${PASEO_AGENT_ID}" }, alwaysLoad: true },
      },
      toolPolicy: { preapproved: SCOPE_TOOLS[scope].map((tool) => ({ kind: "mcp" as const, server: MCP_SERVER_NAME, tool })) },
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Every track shares one number sequence, so the number found the task even under another prefix: say so. */
function keyNote(parsed: TaskRef, key: string): string {
  if (!("prefix" in parsed) || !parsed.prefix || key.startsWith(`${parsed.prefix}-`)) return "";
  return `${parsed.prefix}-${parsed.number} is ${key}: task numbers are shared by every track, so the number decides.\n\n`;
}

function formatTask(task: TaskSummary): string {
  const lines = [
    `${task.key} “${task.title}”`,
    `${task.trackName} · ${task.stepName} · ${task.ballReason}`,
    `Project: ${task.projectName}`,
  ];
  if (task.originKey) lines.push(`Follow-up of ${task.originKey}`);
  if (task.archivedAt) lines.push(`Archived ${task.archivedAt.slice(0, 10)}: off the board. Only the developer can unarchive it.`);
  if (task.pr) lines.push(`PR #${task.pr.number} (${task.pr.state}): ${task.pr.url}`);
  lines.push("", `Definition (version ${task.version}):`, task.description.trim() || "(no description yet)");
  if (task.latestOutcome) {
    const { stepName, kind, message, questions = [] } = task.latestOutcome;
    lines.push("", `Latest report (${stepName}, ${kind}):`);
    for (const [i, q] of questions.entries()) {
      lines.push(`${i + 1}. ${q.text}`);
      if (q.recommended) lines.push(`   Recommended: ${q.recommended}`);
      for (const o of q.options) lines.push(`   - ${o.label}${o.description ? `: ${o.description}` : ""}`);
    }
    if (message.trim()) lines.push(...(questions.length > 0 ? [""] : []), message.trim());
    else if (questions.length === 0) lines.push("(no message)");
  }
  if (task.suggestions.length > 0) lines.push("", "Suggested follow-ups:", ...task.suggestions.map(suggestionLine));
  return lines.join("\n");
}

/** A suggested follow-up as agents see it, with the id and state a repeat is named by. */
export interface SuggestionLine {
  id: number;
  title: string;
  state: SuggestionView["state"];
  filedTaskKey: string | null;
  trackName: string | null;
}

export function toSuggestionLine(s: SuggestionView, tracks: TrackSource): SuggestionLine {
  return { id: s.id, title: s.title, state: s.state, filedTaskKey: s.filedTaskKey, trackName: (s.trackId && tracks.find(s.trackId)?.name) || null };
}

/** The reply to report_outcome: which suggested follow-ups weren't added and why, then all of the task's (decision 67). */
function reportReply(kind: Outcome["kind"], check: SuggestionCheck | null, tracks: TrackSource): string {
  const stop = kind === "done" ? "Stop here: the workflow takes it from this point." : "Stop here and wait for the developer.";
  if (!check) return `Recorded. ${stop}`;
  const notes = checkNotes(
    check,
    "call report_outcome again with the same kind and only that suggestion, marked distinct: true, and leave the message out: your report keeps its message and questions.",
  );
  const closing = check.held.length ? `Once you've settled these, s${stop.slice(1)}` : stop;
  const lines = notes.length ? ["Recorded.", ...notes, closing] : [`Recorded. ${stop}`];
  return [...lines, "", ...suggestionList(check, tracks)].join("\n");
}

/** The reply to an unattended agent's create_task, added as a suggested follow-up (decision 67). */
function suggestedReply({ taskKey, title, check }: SuggestedTask["suggested"], tracks: TrackSource): string {
  const notes = checkNotes(check, "call create_task again with the same title and description, marked distinct: true.");
  const added = `Added “${title}” as a suggested follow-up on ${taskKey}, not filed: this session runs unattended. The developer files it with one click. Carry on with your own work.`;
  return [...(notes.length ? notes : [added]), "", ...suggestionList(check, tracks)].join("\n");
}

function checkNotes(check: SuggestionCheck, resend: string): string[] {
  const earlier = (of: SuggestionView) => `#${of.id} “${of.title}” (${of.state === "filed" ? `filed as ${of.filedTaskKey ?? "a task"}` : of.state})`;
  return [
    ...check.skipped.map((s) => `Skipped “${s.title}” as a repeat of ${earlier(s.of)}.`),
    ...check.held.map((s) => `Not added: is “${s.title}” the same as ${earlier(s.of)}? If not, ${resend} If it is the same, leave it: it's dropped.`),
  ];
}

function suggestionList(check: SuggestionCheck, tracks: TrackSource): string[] {
  return ["The task's suggested follow-ups:", ...check.all.map((s) => suggestionLine(toSuggestionLine(s, tracks)))];
}

function suggestionLine(s: SuggestionLine): string {
  const state = s.state === "filed" ? `filed${s.filedTaskKey ? ` ${s.filedTaskKey}` : ""}` : s.state;
  return `- #${s.id} ${s.title}${s.trackName ? ` (${s.trackName})` : ""}: ${state}`;
}

function formatTaskList(list: TaskList, input: TaskListInput): string {
  const { projectName, fellBack } = list.scope;
  const step = input.step?.toLowerCase();
  const steps = !step ? "not in Done" : step === "all" ? "all steps" : step === "archived" ? "archived" : `step ${input.step}`;
  const lines = fellBack ? ["Couldn't tell which project this session belongs to, so this lists every project. Pass `project` to narrow it."] : [];
  lines.push(
    `Tasks in ${projectName ?? "all projects"} · ${steps}${input.track ? ` · track ${input.track}` : ""}${input.text ? ` · matching "${input.text}"` : ""}: ${list.total}`,
  );
  for (const row of list.rows) {
    lines.push(
      `${row.key} “${row.title}”` +
        (projectName === null ? ` · project ${row.projectName}` : "") +
        ` · ${row.trackName} › ${row.stepName}` +
        (row.pr ? ` · PR #${row.pr.number} (${row.pr.state})` : "") +
        ` · created ${row.createdAt.slice(0, 10)} · updated ${row.updatedAt.slice(0, 16).replace("T", " ")} UTC` +
        (row.archived ? " · archived" : "") +
        (row.closed ? ` · c${row.closed.slice(1)}` : ""),
    );
  }
  if (list.rows.length < list.total) {
    lines.push(`Showing ${list.rows.length} of ${list.total}. Narrow with text, step or track, or raise limit (at most ${LIST_LIMIT_MAX}).`);
  }
  if (list.total === 0) {
    const hidden = [
      ...(input.step ? [] : ["Done isn't included (step: all)"]),
      ...(step === "archived" ? [] : ["archived tasks aren't included (step: archived)"]),
      ...(projectName === null ? [] : [`only ${projectName} is listed (project: all)`]),
    ].join("; ");
    lines.push(`No tasks match.${hidden ? ` ${hidden[0]!.toUpperCase()}${hidden.slice(1)}.` : ""}`);
  }
  return lines.join("\n");
}

function formatNeedsYou(list: NeedsYouList, includeParked: boolean): string {
  const { projectName, fellBack } = list.scope;
  const lines = fellBack ? ["Couldn't tell which project this session belongs to, so this lists every project. Pass `project` to narrow it."] : [];
  lines.push(`Needs you in ${projectName ?? "all projects"}${includeParked ? ", parked included" : ""}: ${list.rows.length}`);
  for (const row of list.rows) {
    lines.push(
      `${row.key} “${row.title}”` +
        (projectName === null ? ` · project ${row.projectName}` : "") +
        ` · ${row.trackName} › ${row.stepName} · ${row.reason}` +
        (row.waited ? ` · waiting ${row.waited}` : "") +
        (row.questions ? ` · ${row.questions} question${row.questions === 1 ? "" : "s"} pending` : "") +
        (row.pr ? ` · PR #${row.pr.number} (${row.pr.state})` : "") +
        (row.parked ? " · parked" : ""),
    );
  }
  if (list.rows.length === 0) lines.push(`Nothing waits on you.${includeParked ? "" : " Parked tasks aren't included (include_parked: true)."}`);
  return lines.join("\n");
}

/** How long to wait for the preferred port before taking any free one. */
const PORT_RETRY_MS = 50;
const PORT_RETRIES = 20;

/**
 * Listens on the preferred port, or any free port if it stays taken. A reload can land while the
 * previous instance is still starting; it only lets go of the port once its own listen() calls
 * back, so falling back at once would move every running agent's URL for good.
 */
function listen(server: Server, preferred: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let onError: ((err: NodeJS.ErrnoException) => void) | undefined;
    // One listener for every attempt: a callback passed to listen() stays attached when that
    // attempt fails, so retries would pile them up past the max-listeners warning.
    const onListening = () => {
      if (onError) server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("listening", onListening);
    const attempt = (port: number, retriesLeft: number) => {
      onError = (err: NodeJS.ErrnoException) => {
        if (err.code !== "EADDRINUSE" || port === 0) {
          server.off("listening", onListening);
          reject(err);
        } else if (retriesLeft > 0) setTimeout(() => attempt(port, retriesLeft - 1), PORT_RETRY_MS);
        else attempt(0, 0);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1");
    };
    attempt(preferred, PORT_RETRIES);
  });
}

/**
 * Who is calling: the session a known caller token was bound to, else the filled-in x-agent-id header. The header
 * only names a session with no token bound to it (older Claude sessions, decision 16): all agents share the URL's
 * secret, so trusting it for any session would let one agent act as another.
 */
function callerOf(store: Store, req: IncomingMessage, url: URL): string | null {
  const bound = store.callerAgent(url.searchParams.get("caller"));
  if (bound) return bound;
  const header = agentIdFrom(req);
  return header && !store.hasCallerToken(header) ? header : null;
}

function agentIdFrom(req: IncomingMessage): string | null {
  const value = req.headers["x-agent-id"];
  const id = Array.isArray(value) ? value[0] : value;
  // An unexpanded "${PASEO_AGENT_ID}" means the provider doesn't expand env vars in headers.
  if (!id || id.includes("${")) return null;
  return id;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("Body too large"));
        // Stop reading instead of buffering the rest of an oversized request.
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
