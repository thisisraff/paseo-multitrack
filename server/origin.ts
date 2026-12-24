import { stepLabel, type TrackSource } from "../shared/tracks.ts";
import { LABEL_TASK } from "./sessions.ts";
import type { Store, TaskOrigin } from "./store.ts";

/** The slice of `PaseoApi` needed to place a session in a project. */
export interface OriginPaseo {
  agents: { ref(agentId: string): { refresh(): Promise<{ agent: AgentSnapshot } | null> } };
  // A workspace with no project (Paseo 0.22) has no root.
  workspaces: { ref(workspaceId: string): { refresh(): Promise<{ projectRootPath: string | null; title?: string | null } | null> } };
  projects: { list(): Promise<{ projects: readonly { projectRootPath: string; projectDisplayName: string }[] }> };
}

export interface Caller {
  projectPath: string;
  projectName: string;
  origin: TaskOrigin;
}

export function projectNameFor(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/**
 * Works out where a task filed by `agentId` belongs and where it came from. A task agent files
 * into its task's project; any other agent into the Paseo project that contains its workspace.
 * `project` (a root path or a project name) overrides either.
 */
export async function resolveCaller(input: { store: Store; paseo: OriginPaseo | null; agentId: string; project?: string }): Promise<Caller> {
  const { store, paseo, agentId } = input;
  const taskAgent = store.agent(agentId);
  const task = taskAgent ? store.getTask(taskAgent.taskId) : null;
  const snapshot = task ? null : await agentSnapshot(paseo, agentId);
  const origin: TaskOrigin = {
    via: "agent",
    agentId,
    taskId: task?.id ?? null,
    title: task?.title ?? (snapshot?.title || `session ${agentId.slice(0, 8)}`),
  };
  const project = await callerProject({ ...input, snapshot });
  if (!project) {
    const known = describe(await listProjects(store, paseo));
    throw new Error(
      `Couldn't tell which project this session belongs to; pass \`project\`${known ? ` (one of: ${known})` : " (a project root path)"}.`,
    );
  }
  return { projectPath: project.path, projectName: project.name, origin };
}

/**
 * The project an agent works in, or null when it can't be told: the task agent's task project,
 * else the Paseo project containing the agent's workspace. `project` (a root path or a name)
 * overrides either, and throws when no project matches it.
 */
export async function callerProject(input: {
  store: Store;
  paseo: OriginPaseo | null;
  agentId: string | null;
  project?: string;
  /** The agent as Paseo sees it, when the caller already fetched it. */
  snapshot?: AgentSnapshot | null;
}): Promise<{ path: string; name: string } | null> {
  const { store, paseo, agentId } = input;
  const explicit = input.project?.trim() || undefined;
  if (explicit) {
    const path = await explicitProject(store, paseo, explicit);
    return { path, name: projectNameFor(path) };
  }
  if (!agentId) return null;
  const taskAgent = store.agent(agentId);
  if (taskAgent) {
    const task = store.getTask(taskAgent.taskId);
    return { path: task.projectPath, name: task.projectName };
  }
  const snapshot = input.snapshot !== undefined ? input.snapshot : await agentSnapshot(paseo, agentId);
  const path = snapshot && paseo ? await projectOf(paseo, snapshot) : null;
  return path ? { path, name: projectNameFor(path) } : null;
}

/**
 * How History and the timeline name an agent that changed a task: a task agent by its step or
 * hook ("Build agent", "QA agent", "ad-hoc agent"), any other agent by its Paseo session.
 */
export async function callerLabel(input: { store: Store; tracks: TrackSource; paseo: OriginPaseo | null; agentId: string }): Promise<string> {
  const { store, tracks, paseo, agentId } = input;
  const agent = store.agent(agentId);
  if (agent) {
    const track = tracks.find(store.getTask(agent.taskId).trackId);
    return `${agent.hook ?? (agent.stepId ? stepLabel(track, agent.stepId) : "ad-hoc")} agent`;
  }
  const title = (await agentSnapshot(paseo, agentId))?.title;
  return title ? `session “${title}”` : `session ${agentId.slice(0, 8)}`;
}

type AgentSnapshot = {
  title?: string | null;
  cwd: string;
  workspaceId?: string | null;
  /** Set on an agent another agent created, as is the `paseo.parent-agent-id` label. */
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
};

/** Paseo's label on an agent created by another agent (`PARENT_AGENT_ID_LABEL` in @getpaseo/protocol). */
const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

const UNATTENDED = "Only a session you're driving can start work, and step and hook agents run unattended";
const SUBAGENT = "Only a session you're driving can start work, and a subagent answers to its parent agent";

/**
 * Who is calling, as filing and starting work see it. `driven`: a session the developer is driving, one started
 * by hand or by a schedule or heartbeat the developer wrote; `unread` when Paseo couldn't describe it.
 * `subagent`: its parent chain ends in a driven session. `unattended`: a step or hook agent, or a subagent of
 * one, on the task it works for (null when that can't be told).
 */
export type CallerRole =
  | { kind: "driven"; title: string; unread?: true }
  | { kind: "subagent"; title: string }
  | { kind: "unattended"; reason: string; taskId: string | null };

export async function callerRole(input: { store: Store; paseo: OriginPaseo | null; agentId: string }): Promise<CallerRole> {
  const { store, paseo, agentId } = input;
  const tracked = store.agent(agentId);
  if (tracked?.role === "step" || tracked?.role === "hook") return { kind: "unattended", reason: UNATTENDED, taskId: tracked.taskId };
  const snapshot = await agentSnapshot(paseo, agentId);
  // A driven session can file right after a reload, before Paseo is reachable; a step agent was caught above.
  if (!snapshot) return { kind: "driven", title: `session ${agentId.slice(0, 8)}`, unread: true };
  const title = snapshot.title || `session ${agentId.slice(0, 8)}`;
  const own = snapshotRole(snapshot);
  if (own.kind === "unattended") return { kind: "unattended", reason: UNATTENDED, taskId: own.taskId };
  if (own.kind === "driven") return { kind: "driven", title };
  // A subagent runs as unattended as the session at the top of its chain.
  const seen = new Set([agentId]);
  let parentId = own.parentId;
  for (let depth = 0; depth < MAX_PARENTS && !seen.has(parentId); depth++) {
    seen.add(parentId);
    const parent = store.agent(parentId);
    if (parent?.role === "step" || parent?.role === "hook") return { kind: "unattended", reason: SUBAGENT, taskId: parent.taskId };
    if (parent) return { kind: "subagent", title };
    const parentSnapshot = await agentSnapshot(paseo, parentId);
    // Fails closed: a parent Paseo can't describe might be a step agent.
    if (!parentSnapshot) break;
    const role = snapshotRole(parentSnapshot);
    if (role.kind === "unattended") return { kind: "unattended", reason: SUBAGENT, taskId: role.taskId };
    if (role.kind === "driven") return { kind: "subagent", title };
    parentId = role.parentId;
  }
  return { kind: "unattended", reason: SUBAGENT, taskId: null };
}

/** How far up a subagent's parents are followed before it counts as unattended. */
const MAX_PARENTS = 5;

/** What an agent's own snapshot says: launched by the tracker (its label names the task), a subagent, or neither. */
function snapshotRole(snapshot: AgentSnapshot): { kind: "unattended"; taskId: string } | { kind: "subagent"; parentId: string } | { kind: "driven" } {
  // A step agent that calls before the tracker has recorded it still carries the tracker's label.
  const labelled = snapshot.labels?.[LABEL_TASK];
  if (labelled) return { kind: "unattended", taskId: labelled };
  const parentId = snapshot.parentAgentId || snapshot.labels?.[PARENT_AGENT_LABEL];
  return parentId ? { kind: "subagent", parentId } : { kind: "driven" };
}

/**
 * Whether `agentId` is a session the developer is driving, so it may start work when asked (decision 21).
 * Step and hook agents run unattended and subagents answer to a parent agent; letting them start work would
 * let work start more work.
 */
export async function drivenSession(input: { store: Store; paseo: OriginPaseo | null; agentId: string }): Promise<{ ok: true; title: string } | { ok: false; reason: string }> {
  const role = await callerRole(input);
  if (role.kind === "unattended") return { ok: false, reason: role.reason };
  if (role.kind === "subagent") return { ok: false, reason: SUBAGENT };
  // Fails closed: right after a reload Paseo may not be reachable, and an unknown agent might be a step agent.
  if (role.unread) return { ok: false, reason: "Can't tell whether you're driving this session, so it can't start work" };
  return { ok: true, title: role.title };
}

/** The label the paseo-bots plugin puts on every chat of a bot, carrying the bot's id (`BOT_LABEL` there). */
const BOT_LABEL = "paseo-bots.bot";

/**
 * The bot whose chat `agentId` is, or null when it isn't one or Paseo can't describe it. A chat is titled after its
 * first message; the bot's name is the title paseo-bots keeps on the workspace the chat is in.
 */
export async function botOf(paseo: OriginPaseo | null, agentId: string): Promise<{ id: string; name: string } | null> {
  const snapshot = await agentSnapshot(paseo, agentId);
  const id = snapshot?.labels?.[BOT_LABEL];
  if (!paseo || !snapshot || !id) return null;
  const workspace = snapshot.workspaceId ? await paseo.workspaces.ref(snapshot.workspaceId).refresh().catch(() => null) : null;
  return { id, name: workspace?.title || snapshot.title || `bot ${id}` };
}

async function agentSnapshot(paseo: OriginPaseo | null, agentId: string): Promise<AgentSnapshot | null> {
  return paseo ? ((await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent ?? null) : null;
}

type Project = { projectRootPath: string; projectDisplayName: string };

/**
 * Paseo's projects. Right after a plugin reload there may be no Paseo handle yet (it arrives with
 * the next hook or RPC); the projects already on the board stand in until then.
 */
async function listProjects(store: Store, paseo: OriginPaseo | null): Promise<readonly Project[]> {
  if (paseo) return (await paseo.projects.list().catch(() => null))?.projects ?? [];
  return store.projects().map((p) => ({ projectRootPath: p.path, projectDisplayName: p.name }));
}

/** The workspace's project root (a worktree maps to its repo), else the deepest project containing the cwd. */
async function projectOf(paseo: OriginPaseo, agent: { cwd: string; workspaceId?: string | null }): Promise<string | null> {
  if (agent.workspaceId) {
    const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh().catch(() => null);
    if (workspace?.projectRootPath) return workspace.projectRootPath;
  }
  const projects = (await paseo.projects.list().catch(() => null))?.projects ?? [];
  const cwd = trimSlash(agent.cwd);
  const containing = projects
    .map((p) => trimSlash(p.projectRootPath))
    .filter((root) => cwd === root || cwd.startsWith(root + "/"))
    .sort((a, b) => b.length - a.length);
  return containing[0] ?? null;
}

async function explicitProject(store: Store, paseo: OriginPaseo | null, project: string): Promise<string> {
  const projects = await listProjects(store, paseo);
  const wanted = trimSlash(project);
  const match =
    projects.find((p) => trimSlash(p.projectRootPath) === wanted) ??
    projects.find((p) => p.projectDisplayName.toLowerCase() === project.toLowerCase());
  if (match) return trimSlash(match.projectRootPath);
  // Without Paseo a root path can't be checked, so it's taken as given.
  if (!paseo && project.startsWith("/")) return wanted;
  throw new Error(`Unknown project "${project}". Known projects: ${describe(projects) || "none"}.`);
}

function describe(projects: readonly Project[]): string {
  return projects.map((p) => `${p.projectDisplayName} (${p.projectRootPath})`).join(", ");
}

export function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}
