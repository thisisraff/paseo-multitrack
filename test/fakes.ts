import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployPoll, DeployRunner } from "../server/deploy-runner.ts";
import type { Exec, PrLookup } from "../server/github.ts";
import type { AgentGateway, Workflow, WorktreeState } from "../server/workflow.ts";
import type { TaskView } from "../shared/rpc.ts";
import type { BranchDeletion } from "../server/git.ts";
import type { AgentSettings } from "../shared/agent-settings.ts";
import type { AgentLevel } from "../server/agent-choice.ts";

/** A temp checkout, holding `projectFile` as its project file when given. */
export function checkout(projectFile?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "project-file-"));
  if (projectFile !== undefined) {
    mkdirSync(join(dir, ".paseo"));
    writeFileSync(join(dir, ".paseo/multitrack.yaml"), projectFile);
  }
  return dir;
}

export type CreatedAgent = {
  agentId: string;
  stepId: string;
  title: string;
  prompt: string;
  /** The agent settings levels the workflow passed, by where they come from. */
  agent: Partial<Record<AgentLevel["from"], AgentSettings>>;
  /** The same levels in the order passed, highest first. */
  stack: AgentLevel[];
  base: string | undefined;
  checkoutBranch: string | undefined;
  /** The workspace the agent joined; null when it created one. */
  workspaceId: string | null;
};

/** An in-memory Paseo: records what the workflow asked for. Tests reassign methods to script failures. */
export function fakeGateway() {
  const created: CreatedAgent[] = [];
  const sent: { agentId: string; text: string }[] = [];
  const sendFailures = new Set<string>();
  const stopped: string[] = [];
  const git = { branch: "main" as string | null, reads: 0 };
  /** What the next PR lookup answers, and the directories looked up so far. */
  const github = { result: { kind: "none" } as PrLookup | (() => Promise<PrLookup>), lookups: [] as string[], numbers: [] as (number | undefined)[] };
  /** What `inspectWorktree` reports: a clean, pushed worktree with a merged PR. Tests edit it. */
  const worktree: WorktreeState = {
    readable: true,
    branch: "task/playlist-import",
    head: "abc1234def5678",
    uncommitted: 0,
    unpushed: 0,
    diff: { files: 5, additions: 120, deletions: 30 },
    pr: { url: "https://github.com/me/repo/pull/12", number: 12, state: "merged" },
    notes: [],
  };
  const inspected: string[] = [];
  /** Directories read with git only (`readWorktree`, no PR lookup). */
  const gitReads: string[] = [];
  /** Git reads past a merged PR's head (`readWorktree`'s `pushedHead`), and what each head answers; else `worktree.unpushed`. */
  const headReads: string[] = [];
  const unpushedPast = new Map<string, number>();
  let workspaces = 0;
  /** Branches that exist locally or on origin. */
  const branches = new Set(["main", "task/playlist-import"]);
  const archived: string[] = [];
  /** Whether each archive was forced, in order. */
  const archiveForced: boolean[] = [];
  const archivedAgents: string[] = [];
  /** Agents whose archive fails, with the error. */
  const agentArchiveFailures = new Map<string, string>();
  /** What `archiveWorkspace` answers; `gate` (when set) holds the answer back until resolved. */
  const archive = { error: null as string | null, gate: null as Promise<void> | null };
  /** What GitHub says about each PR number (an Error: gh fails), and the lookups so far. */
  const pulls = new Map<number, { state: "open" | "closed" | "merged"; headSha: string; baseBranch: string } | Error>([[12, { state: "merged", headSha: "abc1234def5678", baseBranch: "main" }]]);
  /**
   * Open PRs by number and their base, as GitHub has them. Deleting a remote branch closes every
   * open PR based on it, as GitHub does (`closedByDelete`). `stackedError` fails the lookup;
   * `retargetFailures` fails moving that PR.
   */
  const stacked = new Map<number, string>();
  const stacking = { error: null as Error | null };
  const retargetFailures = new Map<number, Error>();
  const retargets: { projectPath: string; number: number; base: string }[] = [];
  const closedByDelete: number[] = [];
  const pullLookups: { projectPath: string; number: number }[] = [];
  /** What deleting each side answers (an Error: git fails); deleted by default. */
  const deletion = new Map<"local" | "remote", BranchDeletion | Error>();
  const deletions: { projectPath: string; branch: string; side: "local" | "remote"; expectedHead: string }[] = [];
  /** Workspaces created without an agent (a script hook's), as asked for. */
  const createdWorkspaces: { taskId: string; workspace: "worktree" | "main"; base: string | null; checkoutBranch: string | undefined; workspaceId: string }[] = [];
  /** Branches fetched from origin before a worktree checks them out (an adopted PR's). */
  const fetched: { projectPath: string; branch: string }[] = [];
  const gateway: AgentGateway = {
    async fetchBranch(projectPath, branch) {
      fetched.push({ projectPath, branch });
    },
    async createWorkspace(task, track, { base, checkoutBranch }) {
      const workspaceId = `wks_${++workspaces}`;
      createdWorkspaces.push({ taskId: task.id, workspace: track.workspace, base, checkoutBranch, workspaceId });
      return { workspaceId, directory: track.workspace === "worktree" ? "/worktrees/task" : task.projectPath };
    },
    async createAgent({ task, step, prompt, agent, base, checkoutBranch, title }) {
      const agentId = `agent-${created.length + 1}`;
      created.push({ agentId, stepId: step.id, title, prompt, agent: Object.fromEntries(agent.map((l) => [l.from, l.settings])), stack: agent, base, checkoutBranch, workspaceId: task.workspaceId });
      // Each new workspace gets a new id: wks_1, then wks_2 once the first was cleaned up.
      if (!task.workspaceId) workspaces++;
      return { agentId, workspaceId: task.workspaceId ?? `wks_${workspaces}`, directory: "/worktrees/task", provider: agent.find((l) => l.settings?.provider)?.settings?.provider ?? "claude" };
    },
    async send(agentId, text) {
      if (sendFailures.has(agentId)) throw new Error("agent gone");
      sent.push({ agentId, text });
    },
    async answerPrompt() {
      return true;
    },
    async respondToPermission() {
      return true;
    },
    async currentBranch() {
      git.reads++;
      return git.branch;
    },
    async stop(agentId) {
      stopped.push(agentId);
    },
    async findPullRequest(directory, number) {
      github.lookups.push(directory);
      github.numbers.push(number);
      return typeof github.result === "function" ? github.result() : github.result;
    },
    async inspectWorktree(directory) {
      inspected.push(directory);
      return structuredClone(worktree);
    },
    async readWorktree(directory, _base, pushedHead) {
      const { pr: _pr, ...state } = structuredClone(worktree);
      if (pushedHead === undefined) {
        gitReads.push(directory);
        return state;
      }
      headReads.push(pushedHead);
      return { ...state, unpushed: unpushedPast.get(pushedHead) ?? state.unpushed };
    },
    async archiveWorkspace(workspaceId, { force }) {
      archived.push(workspaceId);
      archiveForced.push(force);
      await archive.gate;
      return { error: archive.error };
    },
    async archiveAgent(agentId) {
      const failure = agentArchiveFailures.get(agentId);
      if (failure) throw new Error(failure);
      archivedAgents.push(agentId);
    },
    async branchExists(_directory, branch) {
      return branches.has(branch);
    },
    async pullRequestByNumber(projectPath, number) {
      pullLookups.push({ projectPath, number });
      const pr = pulls.get(number);
      if (pr instanceof Error) throw pr;
      return pr ?? null;
    },
    async pullRequestsOnBase(_projectPath, branch) {
      if (stacking.error) throw stacking.error;
      return [...stacked].filter(([, base]) => base === branch).map(([number]) => number);
    },
    async retargetPullRequest(projectPath, number, base) {
      const failure = retargetFailures.get(number);
      if (failure) throw failure;
      retargets.push({ projectPath, number, base });
      stacked.set(number, base);
    },
    async deleteBranch(projectPath, branch, side, expectedHead, beforeRemoteDelete) {
      deletions.push({ projectPath, branch, side, expectedHead });
      const answer = deletion.get(side) ?? { result: "deleted" };
      if (answer instanceof Error) throw answer;
      if (side === "remote" && answer.result === "deleted") {
        // As git does: only a branch still at its head gets here, and the hook can still keep it.
        const held = await beforeRemoteDelete?.();
        if (held) return { result: "skipped", reason: held };
        for (const [number, base] of stacked) if (base === branch) (closedByDelete.push(number), stacked.delete(number));
      }
      return answer;
    },
  };
  return { gateway, created, createdWorkspaces, fetched, sent, sendFailures, stopped, git, github, worktree, inspected, gitReads, headReads, unpushedPast, archived, archiveForced, archive, branches, archivedAgents, agentArchiveFailures, pulls, pullLookups, deletion, deletions, stacked, stacking, retargetFailures, retargets, closedByDelete };
}

/** A deploy runner that never starts anything: tests finish runs with `finish` and `gone`. */
export function fakeRunner() {
  const starts: { id: string; command: string; cwd: string; env: Record<string, string> }[] = [];
  const results = new Map<string, DeployPoll>();
  /** What a run has printed so far, returned when it's stopped. */
  const output = new Map<string, string>();
  const stopped: string[] = [];
  const discarded: string[] = [];
  const polled: string[] = [];
  const boot = { time: 1_000_000 };
  /** Throws from `start` when set, as a spawn failure would. */
  const failStart = { error: null as string | null };
  const runner: DeployRunner = {
    start(input) {
      if (failStart.error) throw new Error(failStart.error);
      starts.push(input);
      return { id: input.id, dir: `/runs/${input.id}`, pid: 4000 + starts.length, bootTime: boot.time };
    },
    poll(run) {
      polled.push(run.id);
      return results.get(run.id) ?? { kind: "running" };
    },
    peek(run) {
      return output.get(run.id) ?? "";
    },
    stop(run) {
      stopped.push(run.id);
      return output.get(run.id) ?? "";
    },
    discard(run) {
      discarded.push(run.id);
    },
    bootTime: () => boot.time,
  };
  return {
    runner,
    starts,
    output,
    stopped,
    discarded,
    polled,
    boot,
    failStart,
    /** The newest run's id. */
    last: () => starts.at(-1)!.id,
    /** Whether the run started and hasn't been given a result. */
    running: (id: string) => starts.some((s) => s.id === id) && !results.has(id),
    finish(id: string, code: number, output = "") {
      results.set(id, { kind: "exited", code, output });
    },
    gone(id: string, output = "") {
      results.set(id, { kind: "gone", output });
    },
  };
}

/**
 * A fake gh for Merge PR: answers `gh pr view` with `pr`, `gh repo view` with `repo`, and
 * `gh pr merge` with success, or with `mergeError`. `repoGate` and `mergeGate` (when set) hold those answers back.
 */
export function fakeGh() {
  const calls: { file: string; args: readonly string[]; cwd: string | undefined; timeout: number | undefined }[] = [];
  const gh = {
    pr: {
      number: 42,
      title: "Add playlist import",
      url: "https://github.com/o/r/pull/42",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRefName: "task/playlist-import",
      baseRefName: "main",
      headRefOid: "0123456789abcdef0123456789abcdef01234567",
      author: { is_bot: true, login: "app/dependabot" },
    } as Record<string, unknown>,
    repo: { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true },
    viewError: null as Error | null,
    mergeError: null as Error | null,
    repoGate: null as Promise<void> | null,
    mergeGate: null as Promise<void> | null,
  };
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd, timeout: opts.timeout });
    const [noun, verb] = args;
    if (noun === "pr" && verb === "view") {
      if (gh.viewError) throw gh.viewError;
      return { stdout: JSON.stringify(gh.pr), stderr: "" };
    }
    if (noun === "repo" && verb === "view") {
      if (gh.repoGate) await gh.repoGate;
      return { stdout: JSON.stringify(gh.repo), stderr: "" };
    }
    if (noun === "pr" && verb === "merge") {
      if (gh.mergeGate) await gh.mergeGate;
      if (gh.mergeError) throw gh.mergeError;
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  return { exec, calls, gh };
}

/** An error as `execFile` throws it. */
export function execError(props: { code?: string | number; stderr?: string; killed?: boolean; message?: string }): Error {
  return Object.assign(new Error(props.message ?? "Command failed"), props);
}

/**
 * `Workflow.startStepSession` for a step without hooks, whose agent starts straight away: the
 * started agent's ids are known, so tests can use them as they are.
 */
export async function startSession(workflow: Workflow, ...args: Parameters<Workflow["startStepSession"]>): Promise<{ task: TaskView; agentId: string; workspaceId: string }> {
  const started = await workflow.startStepSession(...args);
  if (!started.agentId || !started.workspaceId) throw new Error("The step's agent didn't start: its hooks are running");
  return { task: started.task, agentId: started.agentId, workspaceId: started.workspaceId };
}
