import { z } from "zod";
import { actionName, type DoneAction } from "./done-actions.ts";
import { DONE, type HookSession } from "./tracks.ts";
import type { TaskAgentView, WrapupState, WrapupView } from "./rpc.ts";

/**
 * Whether the task runs something in its project's main checkout now, a deploy or an `in: project`
 * script: nothing may move it until the result is known (decision 43).
 */
export function runsInProject(task: { deploy?: { kind: string; state: string } | null; wrapup?: WrapupView | null }): boolean {
  if (task.deploy?.kind === "deploy" && task.deploy.state === "running") return true;
  return task.wrapup?.state === "running" && !!task.wrapup.inProject && task.wrapup.run?.state === "running";
}

export const HOOK_KINDS = ["agent", "script", "builtin"] as const;
export const HOOK_STATES = ["waiting", "running", "done", "needs_you", "held", "failed", "skipped", "stopped"] as const;

/** One hook of the task's current step, as the task detail lists it (decision 60). `current`: Done's action the list is at. */
export const hookRowSchema = z.object({
  name: z.string(),
  kind: z.enum(HOOK_KINDS),
  state: z.enum(HOOK_STATES),
  detail: z.string().nullable(),
  /** The hook's session, while it can still be opened. */
  agentId: z.string().nullable(),
  current: z.boolean(),
  /** The hook's other sessions in this step, from every visit, newest first. Done's actions have none. */
  earlier: z.array(
    z.object({
      agentId: z.string().nullable(),
      state: z.enum(HOOK_STATES),
      detail: z.string().nullable(),
      startedAt: z.string(),
    }),
  ),
});
export type HookRow = z.output<typeof hookRowSchema>;

/** How a Done action that the list has moved past ended, with the session of an agent action (decision 60). */
export interface WrapupResult {
  result: "done" | "skipped";
  agentId: string | null;
  /** A script hook's run, for its output. Absent on results recorded before runs were. */
  runId?: string | null;
}

export type HookAgent = Pick<TaskAgentView, "agentId" | "stepId" | "role" | "hook" | "state" | "startedAt" | "outcome" | "report" | "lastMessage">;

export interface TaskHooksInput {
  stepId: string;
  before: readonly HookSession[];
  agents: readonly HookAgent[];
  /** When the task entered its current step: only sessions started since count for this visit. */
  enteredAt: string;
  /** The task's current list, Done's or the step's hooks': when there is one, it decides the rows. */
  wrapup: {
    actions: readonly DoneAction[];
    position: number;
    state: WrapupState;
    detail: string | null;
    agentId: string | null;
    results: readonly WrapupResult[];
  } | null;
}

const NOT_STARTED = "Not started on this visit";

/**
 * The rows of the task's hook list: its current step's `before` hooks, in the track's order. While
 * the step has a list (it ran its hooks on entry), the list's hooks as frozen when it started; in
 * Done, after the snapshot.
 */
export function taskHooks(input: TaskHooksInput): HookRow[] {
  if (input.wrapup) {
    // An action's session may be gone since, e.g. archived with the workspace.
    const open = new Set(input.agents.filter((a) => a.state !== "archived").map((a) => a.agentId));
    return doneRows(input.wrapup, input.agents, input.stepId === DONE.id).map((row) => (row.agentId && !open.has(row.agentId) ? { ...row, agentId: null } : row));
  }
  return input.before.map((hook) => {
    const runs = input.agents
      .filter((a) => a.role === "hook" && a.stepId === input.stepId && a.hook === hook.name)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    // Only a session started on this visit is the latest run; older ones are still earlier runs.
    const session = runs[0] && runs[0].startedAt >= input.enteredAt ? runs[0] : null;
    const earlier = runs.filter((a) => a !== session).map((a) => ({ ...sessionState(a), agentId: openable(a), startedAt: a.startedAt }));
    const row = { name: hook.name, kind: hook.kind, current: false, earlier };
    if (!session) return { ...row, state: "skipped", detail: NOT_STARTED, agentId: null };
    return { ...row, ...sessionState(session), agentId: openable(session) };
  });
}

function doneRows(wrapup: NonNullable<TaskHooksInput["wrapup"]>, agents: readonly HookAgent[], done: boolean): HookRow[] {
  const snapshot: HookRow = { name: "Snapshot", kind: "builtin", state: "done", detail: null, agentId: null, current: false, earlier: [] };
  return [
    ...(done ? [snapshot] : []),
    ...wrapup.actions.map((action, i): HookRow => {
      const row = { name: actionName(action), kind: action.kind === "agent" ? "agent" : action.kind === "command" ? "script" : "builtin" } as const;
      const base = { ...row, earlier: [] };
      if (i < wrapup.position) {
        // Wrap-ups started before results were recorded have none for their earlier actions.
        const result = wrapup.results[i];
        // The wrap-up clears its detail when it moves on, so a past agent action's report lives on its session.
        const session = result?.agentId ? agents.find((a) => a.agentId === result.agentId) : undefined;
        const report = session ? sessionState(session).detail : null;
        return { ...base, state: result?.result ?? "done", detail: report, agentId: result?.agentId ?? null, current: false };
      }
      if (i === wrapup.position) return { ...base, state: wrapup.state, detail: wrapup.detail, agentId: wrapup.agentId, current: true };
      return { ...base, state: wrapup.state === "stopped" ? "stopped" : "waiting", detail: null, agentId: null, current: false };
    }),
  ];
}

function openable(agent: HookAgent): string | null {
  return agent.state === "archived" ? null : agent.agentId;
}

function sessionState(agent: HookAgent): Pick<HookRow, "state" | "detail"> {
  switch (agent.state) {
    case "working":
      return { state: "running", detail: null };
    case "permission":
      return { state: "needs_you", detail: null };
    case "failed":
      return { state: "failed", detail: null };
    case "canceled":
      return { state: "stopped", detail: null };
    case "archived":
      return { state: "done", detail: agent.report?.message ?? agent.lastMessage };
    case "finished": {
      // Only this turn's question waits on you; a report from before a chat still reads as its result.
      const waits = agent.outcome?.kind === "question" || agent.outcome?.kind === "blocked";
      return { state: waits ? "needs_you" : "done", detail: agent.report ? agent.report.message : agent.lastMessage };
    }
  }
}

/**
 * What Request changes starts from while one of the step's hooks has failed or waits on you: its name
 * and its report quoted (`report`: the hook agent's), or a script's last lines. Null otherwise.
 */
export function hookFailurePrefill(
  wrapup: Pick<WrapupView, "state" | "name" | "kind" | "detail" | "run"> | null,
  report: string | null,
): string | null {
  if (wrapup?.state !== "failed" && wrapup?.state !== "needs_you") return null;
  const output = wrapup.run?.outputTail?.trim();
  if (output) return `${wrapup.name} failed (${wrapup.detail ?? "it didn't finish"}):\n\n\`\`\`\n${output}\n\`\`\`\n`;
  const quoted = report?.trim();
  if (quoted) return `${wrapup.name} reported:\n\n${quoted.split("\n").map((line) => `> ${line}`).join("\n")}\n`;
  return `${wrapup.name} ${wrapup.state === "failed" ? "failed" : "needs you"}: ${wrapup.detail ?? "unknown error"}\n`;
}

/** One hook this entry has moved past, for `{hooks}`: what it found is an agent's report or a script's last lines. */
export interface HookFinding {
  name: string;
  result: "done" | "skipped";
  found: string | null;
}

/**
 * What `{hooks}` reads (FEAT-365): each hook of this entry that passed or was skipped, with what it
 * found indented below. `ran`: false when the step has hooks that didn't run on this entry.
 */
export function hooksFound(findings: readonly HookFinding[] | null): string {
  if (!findings) return "(the hooks didn't run on this entry)";
  if (!findings.length) return "(no hook has finished on this entry yet)";
  return findings
    .map((f) => {
      const found = f.result === "done" ? f.found?.trim() : undefined;
      const head = `- ${f.name}: ${f.result === "done" ? "passed" : "skipped"}`;
      return found ? `${head}\n${found.split("\n").map((line) => `  ${line}`).join("\n")}` : head;
    })
    .join("\n");
}
