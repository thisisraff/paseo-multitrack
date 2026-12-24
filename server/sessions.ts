import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { AgentSessionConfig, PaseoApi } from "./paseo-ref.ts";
import { branchExists, currentBranch, deleteBranch, fetchBranch, ghPullRequest, ghPullRequestDiff, prState, readWorktree, withPrDiff } from "./git.ts";
import { bareProvider } from "../shared/settings.ts";
import type { HostSettings } from "./host-settings.ts";
import { findPullRequest, pullRequestByNumber, pullRequestsOnBase, retargetPullRequest } from "./github.ts";
import { chooseAgent, effortFor, type AgentLevel, type Levels, type ProviderCatalog, type SessionDefaults } from "./agent-choice.ts";
import { PLUGIN_ID, type McpAttachment } from "./mcp.ts";
import type { AgentGateway, WorktreeState } from "./workflow.ts";
import { errorMessage } from "../shared/errors.ts";
import type { ProviderInfo } from "../shared/rpc.ts";

const execFileAsync = promisify(execFile);

/** Where the macOS app keeps its CLI, as the repo's scripts assume. */
const APP_CLI = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
/** Long enough for a busy daemon; a hung CLI mustn't hold up the move it's part of. */
const STOP_TIMEOUT_MS = 15_000;

/**
 * The Paseo CLI: `PASEO_CLI`, then `PASEO_BIN`, then `paseo` on the PATH, then the macOS app's.
 * The daemon's PATH may be minimal, so a bare `paseo` often isn't there.
 */
export function paseoCli(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  const set = env.PASEO_CLI || env.PASEO_BIN;
  if (set) return set;
  const onPath = (env.PATH ?? "").split(delimiter).some((dir) => dir && exists(join(dir, "paseo")));
  return !onPath && exists(APP_CLI) ? APP_CLI : "paseo";
}

export const LABEL_TASK = `${PLUGIN_ID}.task`;
// The label value keeps the old word: sessions started before the rename carry it.
export const LABEL_STEP = `${PLUGIN_ID}.column`;

/** Every warning Paseo refused an archive with (its `error` names only the first), each plugin's with its name. */
function archiveRefusal(warnings: readonly { message: string; plugin?: { name: string } }[]): string {
  return `Paseo didn't archive the workspace: ${warnings.map((w) => (w.plugin ? `${w.plugin.name}: ${w.message}` : w.message)).join(" ")}`;
}

/** The branch name after `task/`: the task key, which is unique, then the title, e.g. `feat-12-playlist-import`. */
export function branchSlug(title: string, key: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${key.toLowerCase()}-${base || "task"}`;
}

/** The model a bare provider starts with: its selectable default, else the first selectable one. */
function defaultModel<M extends { isDefault?: boolean; isSelectable?: boolean }>(models: readonly M[]): M | undefined {
  const selectable = models.filter((m) => m.isSelectable !== false);
  return selectable.find((m) => m.isDefault) ?? selectable[0];
}

export type ThinkingInfo = { id: string; label: string; description?: string };
export type ModelInfo = { id: string; label: string; description?: string; thinking: ThinkingInfo[]; defaultThinkingId: string | null };

/**
 * The models a start with `provider` (`provider` or `provider/model`) could pick from, and the one
 * it uses without a pick: the named model, else Paseo's default, as `chooseAgent` applies it.
 * Thinking options are per model. Empty, with the error, when Paseo can't list them.
 */
export async function sessionModels(paseo: PaseoApi, provider: string): Promise<{ provider: string; models: ModelInfo[]; defaultModelId: string | null; error: string | null }> {
  const bare = bareProvider(provider);
  const named = provider.includes("/") ? provider.slice(bare.length + 1) : null;
  try {
    const result = await paseo.providers.listModels(bare);
    if (result.error || !result.models) return { provider: bare, models: [], defaultModelId: named, error: result.error ?? "No models reported" };
    const selectable = result.models.filter((m) => m.isSelectable !== false);
    const models = selectable.map(({ id, label, description, thinkingOptions, defaultThinkingOptionId }) => ({
      id,
      label,
      ...(description ? { description } : {}),
      thinking: (thinkingOptions ?? []).map(({ id, label, description }) => ({ id, label, ...(description ? { description } : {}) })),
      defaultThinkingId: defaultThinkingOptionId ?? null,
    }));
    return { provider: bare, models, defaultModelId: named ?? defaultModel(selectable)?.id ?? null, error: null };
  } catch (err) {
    return { provider: bare, models: [], defaultModelId: named, error: errorMessage(err) };
  }
}

export type SessionSettings = Pick<HostSettings, "read">;
export type ModeInfo = { id: string; label: string; description?: string };

/** A mode's label, or its id where Paseo reports none or a URL (some providers give their docs link). */
const modeName = (id: string, label: string | undefined) => (label && !/^[a-z][a-z0-9+.-]*:\/\//i.test(label) ? label : id);

/** The provider's permission modes, or null when Paseo can't list them. */
export async function listModesSafe(paseo: PaseoApi, provider: string): Promise<{ modes: ModeInfo[] | null; error: string | null }> {
  try {
    const result = await paseo.providers.listModes(bareProvider(provider));
    if (result.error || !result.modes) return { modes: null, error: result.error ?? "No modes reported" };
    return { modes: result.modes.map(({ id, label, description }) => ({ id, label: modeName(id, label), ...(description ? { description } : {}) })), error: null };
  } catch (err) {
    return { modes: null, error: errorMessage(err) };
  }
}

/** Every provider in Paseo's snapshot, in its order, with its status and Paseo's reason. Read without waiting for discovery. */
export async function providerSnapshot(paseo: PaseoApi): Promise<{ providers: ProviderInfo[]; error: string | null }> {
  try {
    const { entries } = await paseo.providers.snapshot();
    const providers = entries.map((e): ProviderInfo => {
      const mode = e.defaultModeId ? { id: e.defaultModeId, label: modeName(e.defaultModeId, e.modes?.find((m) => m.id === e.defaultModeId)?.label) } : null;
      return { id: e.provider, label: e.label || e.provider, status: e.enabled ? e.status : "disabled", ...(e.error ? { error: e.error } : {}), defaultMode: mode };
    });
    return { providers, error: null };
  } catch (err) {
    return { providers: [], error: errorMessage(err) };
  }
}

/**
 * Paseo's available providers (CONTEXT.md) in its order: enabled, and not unavailable or in error.
 * One still loading counts; listing its models decides.
 */
export async function availableProviders(paseo: PaseoApi): Promise<{ providers: ProviderInfo[]; error: string | null }> {
  const { providers, error } = await providerSnapshot(paseo);
  return { providers: providers.filter((p) => p.status === "ready" || p.status === "loading"), error };
}

/** What Paseo offers, as `chooseAgent` asks it. */
export function paseoCatalog(paseo: PaseoApi): ProviderCatalog {
  return {
    providers: () => availableProviders(paseo),
    models: (provider) => sessionModels(paseo, provider),
    modes: (provider) => listModesSafe(paseo, provider),
  };
}

/**
 * What a start with `levels` and no further pick would use, for the start-session composer: the
 * provider, its models each with the effort it would get, and its modes. `staleDefaultModeId` is the
 * provider's saved default mode when the provider no longer offers it.
 */
export async function composerDefaults(paseo: PaseoApi, levels: Levels) {
  const catalog = paseoCatalog(paseo);
  const cached = cachedCatalog(catalog);
  const choice = await chooseAgent(levels, cached);
  const [listed, { modes, error: modesError }] = await Promise.all([cached.models(choice.provider), catalog.modes(choice.provider)]);
  const saved = levels.defaults?.defaultModes[choice.provider];
  return {
    provider: choice.provider,
    models: listed.models.map((m) => ({ ...m, defaultThinkingId: effortFor(m, levels, choice.provider) ?? m.defaultThinkingId })),
    defaultModelId: choice.model,
    modelsError: listed.error,
    modes: modes ?? [],
    defaultModeId: choice.mode ?? null,
    staleDefaultModeId: saved !== undefined && modes && !modes.some((m) => m.id === saved) ? saved : null,
    modesError,
  };
}

/** `catalog` listing each provider's models once, for several choices in one call. */
function cachedCatalog(catalog: ProviderCatalog): ProviderCatalog {
  const models = new Map<string, ReturnType<ProviderCatalog["models"]>>();
  return { ...catalog, models: (p) => models.get(p) ?? (models.set(p, catalog.models(p)), models.get(p)!) };
}

/**
 * What each step would start with now, for the task's Models section: the agent `chooseAgent` picks
 * over its stack and the session defaults, or why none could start.
 */
export async function stepChoices(paseo: PaseoApi, stacks: Record<string, AgentLevel[]>, defaults: SessionDefaults | null) {
  const catalog = cachedCatalog(paseoCatalog(paseo));
  const entries = await Promise.all(
    Object.entries(stacks).map(async ([id, stack]) => [id, await chooseAgent({ stack, defaults }, catalog).then(({ notes: _, ...use }) => use, (err) => ({ error: errorMessage(err) }))] as const),
  );
  return Object.fromEntries(entries);
}

/** Merges our MCP server into an agent config's own MCP servers and tool policy. */
export function withMcp(config: AgentSessionConfig, mcp: McpAttachment): AgentSessionConfig {
  return {
    ...config,
    mcpServers: { ...config.mcpServers, ...mcp.mcpServers },
    toolPolicy: { ...config.toolPolicy, preapproved: [...(config.toolPolicy?.preapproved ?? []), ...mcp.toolPolicy.preapproved] },
  };
}

/**
 * The workflow's view of Paseo. A task's first agent creates its workspace (a new worktree
 * unless the track uses the main checkout); later agents run inside that workspace.
 */
export function paseoGateway(paseo: PaseoApi, mcp: McpAttachment, settings: SessionSettings, log: (msg: string) => void = () => {}): AgentGateway {
  return {
    async createAgent({ task, track, step, agent: levels, title, prompt, base, checkoutBranch }) {
      const choice = await chooseAgent({ stack: levels, defaults: settings.read().sessions }, paseoCatalog(paseo));
      const provider = `${choice.provider}/${choice.model}`;
      const note = choice.notes.join(" ") || undefined;
      if (note) log(note);
      const common = {
        config: { provider, ...(choice.mode ? { modeId: choice.mode } : {}), ...(choice.effort ? { thinkingOptionId: choice.effort } : {}), ...mcp },
        title,
        prompt,
        labels: { [LABEL_TASK]: task.id, [LABEL_STEP]: step.id },
      };
      const agent = task.workspaceId
        ? await paseo.workspaces.ref(task.workspaceId).agents.create(common)
        : await paseo.agents.create({
            ...common,
            cwd: task.projectPath,
            ...(track.workspace !== "worktree"
              ? {}
              : checkoutBranch
                ? { worktree: { mode: "checkout-branch" as const, branch: checkoutBranch } }
                : { worktree: { mode: "branch-off" as const, newBranch: `task/${branchSlug(task.title, task.key)}`, ...(base ? { base } : {}) } }),
          });
      const workspaceId = agent.workspaceId ?? task.workspaceId;
      if (!workspaceId) throw new Error("Paseo did not report a workspace for the new agent");
      return { agentId: agent.id, workspaceId, directory: agent.cwd, provider, ...(note ? { note } : {}) };
    },
    async createWorkspace(task, track, { base, checkoutBranch }) {
      // The worktree the step's agent would create (createAgent's `worktree:`), so Build's agent then
      // joins it rather than making another. A main-checkout track works in the project's checkout.
      const source =
        track.workspace !== "worktree"
          ? { kind: "directory" as const, path: task.projectPath }
          : checkoutBranch
            ? { kind: "worktree" as const, cwd: task.projectPath, action: "checkout" as const, refName: checkoutBranch }
            : { kind: "worktree" as const, cwd: task.projectPath, action: "branch-off" as const, branchName: `task/${branchSlug(task.title, task.key)}`, ...(base ? { baseBranch: base } : {}) };
      const workspace = await paseo.workspaces.create({ source });
      return { workspaceId: workspace.id, directory: workspace.directory };
    },
    async send(agentId, text) {
      await paseo.agents.ref(agentId).send(text);
    },
    async answerPrompt(agentId, requestId, answers) {
      const ref = paseo.agents.ref(agentId);
      const request = (await ref.refresh())?.agent?.pendingPermissions?.find((r) => r.id === requestId);
      if (!request) return false;
      // As Paseo's app answers a question prompt: the request's own input, plus an answer per question header.
      await ref.respondToPermission({ requestId, response: { behavior: "allow", updatedInput: { ...request.input, answers } } });
      return true;
    },
    async respondToPermission(agentId, requestId, response) {
      const ref = paseo.agents.ref(agentId);
      // Re-read just before answering: a request answered or withdrawn in the session meanwhile is left alone.
      if (!(await ref.refresh())?.agent?.pendingPermissions?.some((r) => r.id === requestId)) return false;
      await ref.respondToPermission({ requestId, response });
      return true;
    },
    async currentBranch(directory) {
      try {
        return await currentBranch(directory);
      } catch (err) {
        log(`Couldn't read the current branch in ${directory}: ${errorMessage(err)}`);
        return null;
      }
    },
    async stop(agentId) {
      // The plugin API can't interrupt agents, so this goes through the Paseo CLI.
      await execFileAsync(paseoCli(), ["stop", agentId], { timeout: STOP_TIMEOUT_MS }).catch((err: { killed?: boolean }) => {
        throw err.killed ? new Error(`paseo stop timed out after ${STOP_TIMEOUT_MS / 1000} s`) : err;
      });
    },
    findPullRequest: (directory, number) => findPullRequest(directory, undefined, number),
    async archiveWorkspace(workspaceId, { force }) {
      try {
        // Without options first: a Paseo before 0.22 reads a second argument as a request id, and never refuses with warnings.
        let result = await paseo.workspaces.archive(workspaceId);
        // Only Paseo 0.22 and later refuse with warnings, so only they get `force`, and only for your Clean up anyway.
        if (force && result.warnings?.length) result = await paseo.workspaces.archive(workspaceId, { force: true });
        return { error: result.warnings?.length ? archiveRefusal(result.warnings) : result.error };
      } catch (err) {
        return { error: errorMessage(err) };
      }
    },
    async archiveAgent(agentId) {
      await paseo.agents.ref(agentId).archive();
    },
    async branchExists(directory, branch) {
      return branchExists(directory, branch);
    },
    fetchBranch: (projectPath, branch) => fetchBranch(projectPath, branch),
    pullRequestByNumber: (projectPath, number) => pullRequestByNumber(projectPath, number),
    pullRequestsOnBase: (projectPath, branch) => pullRequestsOnBase(projectPath, branch),
    retargetPullRequest: (projectPath, number, base) => retargetPullRequest(projectPath, number, base),
    deleteBranch: (projectPath, branch, side, expectedHead, beforeRemoteDelete) => deleteBranch(projectPath, branch, side, expectedHead, beforeRemoteDelete),
    async inspectWorktree(directory, base, workspaceId) {
      const state = await readWorktree(directory, base);
      const pr = await workspacePullRequest(paseo, workspaceId, directory, state.branch, log);
      return withPrDiff({ ...state, pr }, (url) => ghPullRequestDiff(directory, url));
    },
    async readWorktree(directory, base, pushedHead) {
      return readWorktree(directory, base, pushedHead);
    },
  };
}

/** Paseo's own view of the workspace's PR first; `gh` when Paseo hasn't got one or reports an error. */
async function workspacePullRequest(paseo: PaseoApi, workspaceId: string, directory: string, branch: string | null, log: (msg: string) => void): Promise<WorktreeState["pr"]> {
  try {
    const pr = (await paseo.workspaces.ref(workspaceId).refresh())?.githubRuntime?.pullRequest;
    if (pr) return { url: pr.url, number: pr.number ?? null, state: prState(pr.state, pr.isMerged) };
  } catch (err) {
    log(`Couldn't read workspace ${workspaceId} from Paseo: ${errorMessage(err)}`);
  }
  if (!branch) return "unknown";
  try {
    return await ghPullRequest(directory, branch);
  } catch (err) {
    log(`gh couldn't check the PR for ${branch}: ${errorMessage(err)}`);
    return "unknown";
  }
}
