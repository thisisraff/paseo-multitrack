import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./paseo-ref.ts";
import type { AgentState, AgentWait, RequestAction, WaitKind, WaitRequest } from "../shared/ball.ts";
import { REQUEST_TEXT_MAX } from "../shared/request-text.ts";
import { unnumbered, type Question, type QuestionOption } from "../shared/questions.ts";
import type { McpAttachment, McpScope } from "./mcp.ts";
import { CALLER_ENV, MCP_SERVER_NAME, withCallerToken } from "./mcp.ts";
import type { PaseoRef } from "./paseo-ref.ts";
import { paseoGateway, withMcp, type SessionSettings } from "./sessions.ts";
import type { Store } from "./store.ts";
import { endedTurn, type MissedTurn, type Workflow } from "./workflow.ts";

type Timeline = readonly { type: string; text?: unknown }[];

function lastAssistantText(timeline: Timeline): string | null {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i]!;
    if (item.type === "assistant_message" && typeof item.text === "string") return item.text;
  }
  return null;
}

/**
 * What a permission request waits on. Paseo delivers interactive questions and plan approvals as
 * permission requests too; every provider puts an interactive question's questions at
 * `input.questions[].question`, with `options[].label` / `description` where it offers choices. OMP and Pi add
 * a free-text comment field, named by `metadata.commentHeader`. Paseo's prompt response answers each
 * question by its `header`, so the prompt can be answered from the tracker only when every question
 * was read with one.
 */
export function describeWait(request: {
  id?: string;
  kind: string;
  name?: string;
  title?: string;
  detail?: unknown;
  input?: unknown;
  actions?: unknown;
  metadata?: unknown;
}): AgentWait {
  if (request.kind !== "question") {
    const kind = request.kind === "plan" ? "plan" : "permission";
    // A plan's text reads as the wait's message, so the Status shows it, folded, above the answers.
    const plan = kind === "plan" ? (field(request.detail, "type") === "plan" ? field(request.detail, "text") : field(request.input, "plan")) : null;
    const wait: AgentWait = { kind, message: trimmed(plan), questions: [] };
    if (request.id) wait.request = { requestId: request.id, tool: trimmed(request.name), ...requestSummary(request), actions: readActions(request.actions) };
    return wait;
  }
  const raw = field(request.input, "questions");
  const commentHeader = field(request.metadata, "commentHeader");
  const read = (Array.isArray(raw) ? raw : [])
    .filter((q) => commentHeader === undefined || field(q, "header") !== commentHeader)
    .map((q) => {
      const text = unnumbered(trimmed(field(q, "question")));
      const question: Question | null = text ? { text, recommended: null, options: readOptions(field(q, "options")), ...(field(q, "multiSelect") === true ? { multiSelect: true } : {}) } : null;
      return { question, header: field(q, "header") };
    });
  const questions = read.flatMap((r) => (r.question ? [r.question] : []));
  const headers = read.flatMap((r) => (r.question && typeof r.header === "string" && r.header ? [r.header] : []));
  const prompt = request.id && questions.length && headers.length === read.length ? { requestId: request.id, headers } : null;
  // The questions are the wait's whole content, so no message repeats them.
  return { kind: "question", message: null, questions, prompt };
}

/** The field of each kind of Paseo's tool detail that says what the tool would do. */
const DETAIL_TEXT: Record<string, string> = { shell: "command", read: "filePath", edit: "filePath", write: "filePath", search: "query", fetch: "url" };

/**
 * A request's text from Paseo's structured detail, else its title, with its real lines and spacing, since Allow
 * approves all of it. Never its raw input, which can hold anything the tool was handed. A plan's text is the plan,
 * so only a permission request can be cut.
 */
export function requestSummary(request: { kind: string; title?: string; detail?: unknown }): Pick<WaitRequest, "summary" | "cut"> {
  const key = DETAIL_TEXT[String(field(request.detail, "type"))];
  const text = ((key && trimmed(field(request.detail, key))) || trimmed(request.title))?.replace(/\r\n?/g, "\n") ?? null;
  if (!text || text.length <= REQUEST_TEXT_MAX) return { summary: text };
  return { summary: text.slice(0, REQUEST_TEXT_MAX), ...(request.kind === "plan" ? {} : { cut: true as const }) };
}

/**
 * The provider's own choices for a request, as given. One without an id, a label or a behavior is skipped. Its
 * `suggestions` (permission rule updates) are never read: agreeing to one changes the agent's standing permissions.
 */
function readActions(raw: unknown): RequestAction[] {
  return (Array.isArray(raw) ? raw : []).flatMap((a) => {
    // The id goes back to Paseo as given, so it isn't trimmed.
    const id = field(a, "id");
    const label = trimmed(field(a, "label"));
    const behavior = field(a, "behavior");
    const variant = field(a, "variant");
    if (typeof id !== "string" || !id || !label || (behavior !== "allow" && behavior !== "deny")) return [];
    return [{ id, label, behavior, ...(variant === "primary" || variant === "secondary" || variant === "danger" ? { variant } : {}) }];
  });
}

/** A prompt's options as far as they're readable: one without a label is skipped, never fatal, since the shape varies by provider. */
function readOptions(raw: unknown): QuestionOption[] {
  return (Array.isArray(raw) ? raw : []).flatMap((o) => {
    const label = trimmed(field(o, "label"));
    return label ? [{ label, description: trimmed(field(o, "description")) }] : [];
  });
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

const WAIT_EVENT: Record<WaitKind, { requested: string; resolved: string }> = {
  question: { requested: "Agent asked a question", resolved: "Question answered" },
  plan: { requested: "Agent wants plan approval", resolved: "Plan approval answered" },
  permission: { requested: "Agent asked for permission", resolved: "Permission answered" },
};

/** What the lifecycle tells the reconciler: a session closed (maybe deleted), and that something happened. */
export interface ReconcilerHooks {
  closed(agentId: string): void;
  poke(): void;
}

/** Feeds Paseo's agent lifecycle into the workflow. */
export function trackLifecycle(
  server: PluginServerContext,
  store: Store,
  workflow: Workflow,
  attachmentFor: (scope: McpScope) => McpAttachment,
  settings: SessionSettings,
  paseoRef: PaseoRef,
  log: (msg: string) => void,
  reconciler: ReconcilerHooks,
): Array<() => void> {
  const guard =
    <Event>(name: string, fn: (event: Event, context: PluginHookContext) => void | Promise<void>) =>
    async (event: Event, context: PluginHookContext) => {
      paseoRef.remember(context.paseo);
      try {
        await fn(event, context);
      } catch (err) {
        log(`${name} handler failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      }
      // Any event may have made a session busy, and hands over the Paseo client the reconciler's timer needs.
      reconciler.poke();
    };

  // What each pending request waits on, so its resolution is labelled by the request it answers
  // rather than by the agent's newest wait. Unknown after a reload: falls back to the generic label.
  const pendingWaitKinds = new Map<string, WaitKind>();

  // These run inside Paseo's own agent creation, in every project: a tracker error costs the agent its tracker
  // tools, never the agent. Returning nothing leaves Paseo's request as it was.
  const guardBefore =
    <Input, Output>(name: string, fn: (input: Input, context: PluginHookContext) => Output) =>
    (input: Input, context: PluginHookContext): Output | undefined => {
      try {
        return fn(input, context);
      } catch (err) {
        log(`${name} handler failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        return undefined;
      }
    };

  return [
    // Every agent can file tasks; agents started inside a task's worktree get the task tools too. This hook
    // can't see an agent's parent, so other agents' helpers there get them as well, but the task tools only
    // answer sessions the tracker tracks (decision 22). Paseo's internal agents get nothing. Every agent with
    // the tracker, the workflow's own included (they arrive with it attached), gets a caller token (decision 16).
    server.before(
      "agent.create",
      guardBefore("agent.create", ({ request }, { paseo }) => {
        paseoRef.remember(paseo);
        if (request.config.internal) return;
        if (request.config.mcpServers?.[MCP_SERVER_NAME]) return withCallerToken(request);
        const scope = store.taskIdForDirectory(request.config.cwd) ? "task" : "session";
        return withCallerToken({ ...request, config: withMcp(request.config, attachmentFor(scope)) });
      }),
    ),
    // A new session's caller token is tied to its agent id here, the first point that knows both. Resumed,
    // refreshed and imported sessions reuse their stored URL, so they only look the token up (decision 16).
    // A failed binding must not stop the session from opening: it only can't use the caller tools.
    server.before(
      "agent.session_open",
      guardBefore("agent.session_open", ({ request }) => {
        const token = request.env[CALLER_ENV];
        if (request.reason !== "create" || !token) return;
        store.bindCallerToken(token, request.agentId);
      }),
    ),
    // Agents started by hand inside a task's workspace join the task. An agent another agent created (a
    // plugin's summarizer, a subagent) is that agent's helper, not a session of the task. Agents the
    // workflow creates itself are registered as step agents once Paseo reports their workspace.
    server.on(
      "agent.created",
      guard("agent.created", ({ agent }) => {
        if (agent.parentAgentId || !agent.workspaceId || store.isTracked(agent.id) || workflow.isCreatingIn(agent.workspaceId)) return;
        const taskId = store.taskIdForWorkspace(agent.workspaceId);
        if (!taskId) return;
        store.attachAgent({ taskId, agentId: agent.id, stepId: null, role: "adhoc", title: agent.title, state: "working" });
      }),
    ),
    server.on(
      "agent.turn_started",
      guard("agent.turn_started", ({ agent, turnId }) => workflow.onTurnStarted(agent.id, turnId)),
    ),
    server.on(
      "agent.turn_ended",
      guard("agent.turn_ended", async ({ agent, turnId, outcome }, { paseo }) => {
        // The event carries neither the turn's last words nor what the agent left running: both are read back
        // from Paseo. The words only from this turn, so an earlier turn's `[[outcome: …]]` marker never routes this one.
        const ref = paseo.agents.ref(agent.id);
        const [read, snapshot] = await Promise.all([lastTurn(ref).catch(() => null), readAgent(ref)]);
        const lastText = read && (!turnId || read.turnId === turnId) ? read.text : null;
        await workflow.onTurnEnded(paseoGateway(paseo, attachmentFor("task"), settings, log), agent.id, turnId, outcome, lastText, inBackground(snapshot));
      }),
    ),
    server.on(
      "agent.permission_requested",
      guard("agent.permission_requested", ({ agent, request }) => {
        const wait = describeWait(request);
        pendingWaitKinds.set(`${agent.id}:${request.id}`, wait.kind);
        store.setAgentState(agent.id, "permission", { summary: WAIT_EVENT[wait.kind].requested, dedupeKey: `${agent.id}:perm:${request.id}`, wait });
      }),
    ),
    server.on(
      "agent.permission_resolved",
      guard("agent.permission_resolved", ({ agent, requestId }) => {
        const key = `${agent.id}:${requestId}`;
        const summary = WAIT_EVENT[pendingWaitKinds.get(key) ?? "permission"].resolved;
        pendingWaitKinds.delete(key);
        store.setAgentState(agent.id, "working", { summary, dedupeKey: `${agent.id}:perm:${requestId}:resolved` });
      }),
    ),
    server.on(
      "workspace.archived",
      guard("workspace.archived", ({ workspace }) => workflow.hooks.workspaceArchived(workspace.id)),
    ),
    server.on(
      "agent.archived",
      guard("agent.archived", async ({ agent }, { paseo }) => {
        store.setAgentState(agent.id, "archived", { summary: "Session archived" });
        store.markAgentArchived(agent.id);
        const taskId = store.agent(agent.id)?.taskId;
        if (taskId) await workflow.hooks.recheck(paseoGateway(paseo, attachmentFor("task"), settings, log), taskId);
      }),
    ),
    // Paseo closes a session when it's deleted, but also when it's archived or the daemon shuts down, and a
    // deleted one can still be read for a moment after. So the reconciler reads it again shortly.
    server.on(
      "agent.closed",
      guard("agent.closed", ({ agent }) => {
        const state = store.agent(agent.id)?.state;
        if (state && state !== "archived") reconciler.closed(agent.id);
      }),
    ),
  ];
}

/** How long a delete takes to remove a session Paseo has already reported closed. */
const CLOSED_SETTLE_MS = 2_000;

/**
 * Lifecycle events can be missed (plugin reloads, daemon restarts). Agents we believe are
 * busy get their state re-read from Paseo, at most once per interval, and so do sessions
 * that filed tasks, so a missed archive still closes their "Created from" links, and sessions
 * Paseo reported closed. A busy agent whose turn is over goes to `missedTurnEnd`, with the
 * turn's id and last message, to be routed as its turn_ended would have been. A session
 * Paseo no longer knows was deleted, and leaves the task. Then `afterRefresh` runs, e.g. to
 * recheck held cleanups (a commit or push made by hand). Calls during a pass share it.
 */
export function createReconciler(
  store: Store,
  intervalMs = 10_000,
  afterRefresh?: (paseo: PaseoApi) => Promise<void>,
  missedTurnEnd?: (paseo: PaseoApi, agentId: string, turn: MissedTurn) => Promise<void>,
) {
  let last = 0;
  let running: Promise<void> | null = null;
  /** Sessions Paseo reported closed, with when: read again once a delete has had time to remove them. */
  const closed = new Map<string, number>();

  const gone = (agentId: string) => {
    closed.delete(agentId);
    store.setAgentState(agentId, "archived", { summary: "Session deleted", dedupeKey: `${agentId}:deleted` });
    store.markAgentArchived(agentId);
  };

  const pass = async (paseo: PaseoApi) => {
    const busy = store.trackedAgentIds(["working", "permission"]);
    await Promise.all(
      busy.map(async (agentId) => {
        const ref = paseo.agents.ref(agentId);
        const stateSeq = store.stateSeq(agentId);
        const snapshot = await readAgent(ref);
        // A failed read says nothing about the agent: the next pass asks again.
        if (snapshot === undefined) return;
        if (snapshot === null) return gone(agentId);
        const state = snapshotState(snapshot);
        if (!state) return;
        // Idle with its shells still running, the agent stays working until they end; but one that reported is
        // done, as its turn_ended would have routed it, or a dev server left running would hold its task for ever.
        // A pending request still holds it, whatever it reported: the request's answer comes first.
        // shortcut: a report made only by a `[[outcome:]]` marker waits for the shells, until the read here checks the timeline too.
        // shortcut: a read between the shells ending and Paseo's wake-up turn starting applies a held turn end, so the task shows
        // "your turn" for a moment until that turn starts; settle before applying it if that flicker matters.
        const backgroundWork = inBackground(snapshot);
        const reported = backgroundWork && snapshot.status === "idle" && state.state !== "permission" && !!store.agent(agentId)?.outcome;
        const outcome = missedTurnEnd && (reported ? COMPLETED : endedTurn(state.state, snapshot.lastError ?? null));
        if (!outcome) {
          // The tracker wrote a newer state while Paseo was read (e.g. the turn_ended event): this read is stale.
          if (store.stateSeq(agentId) === stateSeq) store.setAgentState(agentId, state.state, { wait: state.wait });
          return;
        }
        const last = await lastTurn(ref).catch(() => null);
        // It writes the agent's state itself; if it fails first, the agent stays busy and the next reconcile tries again.
        await missedTurnEnd(paseo, agentId, { outcome, stateSeq, turnId: last?.turnId ?? null, lastText: last?.text ?? null, backgroundWork }).catch(() => undefined);
      }),
    );
    const due = [...closed].filter(([agentId, at]) => Date.now() - at >= CLOSED_SETTLE_MS && !busy.includes(agentId));
    await Promise.all(
      due.map(async ([agentId]) => {
        const snapshot = await readAgent(paseo.agents.ref(agentId));
        if (snapshot === undefined) return;
        closed.delete(agentId);
        if (snapshot === null) gone(agentId);
        else if (snapshot.archivedAt) {
          store.setAgentState(agentId, "archived", { summary: "Session archived" });
          store.markAgentArchived(agentId);
        }
        // Otherwise it was only closed (a daemon shutdown, a plain close): the session is still there.
      }),
    );
    await Promise.all(
      store.liveOriginAgentIds().map(async (agentId) => {
        const snapshot = await readAgent(paseo.agents.ref(agentId));
        if (snapshot === null) gone(agentId);
        else if (snapshot?.archivedAt) store.markAgentArchived(agentId);
      }),
    );
    await afterRefresh?.(paseo);
  };

  const reconcile = (paseo: PaseoApi): Promise<void> => {
    if (running) return running;
    if (Date.now() - last < intervalMs) return Promise.resolve();
    last = Date.now();
    running = pass(paseo).finally(() => {
      running = null;
    });
    return running;
  };
  return Object.assign(reconcile, {
    /** Paseo closed this session: it may have been deleted. */
    closed: (agentId: string) => void closed.set(agentId, Date.now()),
    /** Whether closed sessions wait to be read again. */
    pending: () => closed.size > 0,
  });
}

/**
 * The id of the agent's newest turn, and its last assistant message. The message is only taken
 * from that turn, so an earlier turn's `[[outcome: …]]` marker never routes this one. Paseo reuses
 * turn ids after a daemon restart and keeps the old rows, so only the rows since another turn's count.
 * shortcut: a first turn rerun right after its killed run has no other turn between them and reads as one, until Paseo gives runs an identity.
 */
async function lastTurn(ref: ReturnType<PaseoApi["agents"]["ref"]>): Promise<{ turnId: string | null; text: string | null }> {
  const { entries } = await ref.timeline.refetch({ direction: "tail", limit: 50, projection: "projected" });
  const turnId = entries.at(-1)?.turnId ?? null;
  const since = entries.findLastIndex((e) => e.turnId && e.turnId !== turnId) + 1;
  const turn = turnId ? entries.slice(since).filter((e) => e.turnId === turnId) : entries;
  return { turnId, text: lastAssistantText(turn.map((e) => e.item)) };
}

type PendingRequest = Parameters<typeof describeWait>[0];

const COMPLETED = { kind: "completed" } as const;

/** Paseo's snapshot of the agent; null when Paseo no longer knows it; undefined when it couldn't be asked. */
function readAgent(ref: ReturnType<PaseoApi["agents"]["ref"]>) {
  return ref.refresh().then((r) => r?.agent ?? null, () => undefined);
}

/** Whether shells or monitors the agent started still run after its turn. */
function inBackground(agent: { backgroundWork?: { count: number } } | null | undefined): boolean {
  return (agent?.backgroundWork?.count ?? 0) > 0;
}

/** The state Paseo's snapshot of an agent implies; null when it says nothing we track (e.g. an unknown status). */
export function snapshotState(
  agent:
    | { status: string; archivedAt?: string | null; pendingPermissions?: readonly PendingRequest[] | null; backgroundWork?: { count: number } }
    | undefined
    | null,
): { state: AgentState; wait: AgentWait | null } | null {
  if (!agent) return null;
  if (agent.archivedAt) return { state: "archived", wait: null };
  // Paseo lists pending requests oldest first: the newest decides what the agent waits on.
  const newest = agent.pendingPermissions?.at(-1);
  if (newest) return { state: "permission", wait: describeWait(newest) };
  const state = statusState(agent.status);
  // Paseo counts an idle agent whose shells still run as running (its deriveAgentStateBucket): it's woken when they end.
  if (state === "finished" && inBackground(agent)) return { state: "working", wait: null };
  return state ? { state, wait: null } : null;
}

function statusState(status: string): AgentState | null {
  switch (status) {
    case "running":
    case "initializing":
      return "working";
    case "idle":
      return "finished";
    case "error":
      return "failed";
    case "closed":
      return "canceled";
    default:
      return null;
  }
}
