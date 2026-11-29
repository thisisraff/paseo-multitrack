import type { PluginTheme } from "@getpaseo/plugin";
import type { z } from "zod";
import { boardGetRpc, cardSchema, taskSchema, type ProviderInfo, type CardView, type SettledGroup, type SettledQuery, type TaskView } from "../../shared/rpc.ts";

/** A schema-valid task in Feature's Backlog; `overrides` replace whole fields. */
export function taskView(overrides: Partial<TaskView> = {}): TaskView {
  return taskSchema.parse({
    id: "tsk_1",
    key: "FEAT-1",
    title: "A task",
    description: "",
    trackId: "feature",
    stepId: "backlog",
    projectPath: "/repo",
    projectName: "repo",
    workspaceId: null,
    gate: null,
    origin: null,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:00:00.000Z",
    ball: { state: "backlog", reason: "In backlog", since: null, message: null, questions: [], replyTo: null },
    currentAgentId: null,
    versionId: 1,
    definitionAuthor: "you",
    definitionAt: "2026-10-01T10:00:00.000Z",
    attachmentCount: 0,
    suggestedCount: 0,
    pr: null,
    prSize: null,
    prChecks: [],
    prConflictsWith: null,
    wrapup: null,
    deploy: null,
    archivedAt: null,
    parked: false,
    ...overrides,
  });
}

/** A Done task whose wrap-up stands at `state`, at its second of two actions (the snapshot is the first). */
export function doneTask(wrapup: Partial<NonNullable<TaskView["wrapup"]>> & Pick<NonNullable<TaskView["wrapup"]>, "state">, overrides: Partial<TaskView> = {}): TaskView {
  const reason =
    wrapup.state === "held" ? `Cleanup held: ${wrapup.detail ?? ""}` : wrapup.state === "failed" ? `${wrapup.name ?? "Archive the workspace"} failed` : "Done";
  return taskView({
    id: "tsk_9",
    title: "Wrap me up",
    stepId: "done",
    workspaceId: "wks_9",
    ball: { state: wrapup.state === "held" || wrapup.state === "needs_you" ? "needs_me" : "done", reason, since: null, message: null, questions: [], replyTo: null },
    wrapup: { position: 2, total: 2, name: "Archive the workspace", kind: "archive-workspace", detail: null, agentId: null, run: null, ...wrapup },
    ...overrides,
  });
}

/** A board card: `taskView` without the definition. */
export function card(overrides: Partial<TaskView> = {}): CardView {
  return cardSchema.parse(taskView(overrides));
}

/**
 * A live task (CONTEXT.md), as the daemon tells them apart: unarchived and not in Done, or in Done with its
 * wrap-up still running, held, waiting on you or failed.
 */
export function isLive(t: Pick<CardView, "archivedAt" | "stepId" | "wrapup">): boolean {
  return !t.archivedAt && (t.stepId !== "done" || ["running", "held", "needs_you", "failed"].includes(t.wrapup?.state ?? ""));
}

/** A board.get result holding `tasks` as cards (definitions dropped, as the server does), with no PR notice or recipe errors. */
export function board(tasks: CardView[], { settled = [], settledVersion = "0:" }: { settled?: SettledGroup[]; settledVersion?: string } = {}): z.output<typeof boardGetRpc.output> {
  return { tasks: tasks.map((t) => cardSchema.parse(t)), settled, settledVersion, prNotice: null, recipeErrors: [] };
}

/** board.get as the daemon answers it over every task in `all`: the live ones as cards, the settled ones as counts. */
export function polled(all: CardView[]): z.output<typeof boardGetRpc.output> {
  const settled = all.filter((t) => !isLive(t));
  const groups = new Map<string, SettledGroup>();
  for (const t of settled) {
    const key = `${t.projectPath}\n${t.trackId}`;
    const group = groups.get(key) ?? { projectPath: t.projectPath, projectName: t.projectName, trackId: t.trackId, done: 0, archived: 0 };
    if (t.archivedAt) group.archived++;
    else group.done++;
    groups.set(key, group);
  }
  // Exact, where the daemon's is a count and a time: a fake's tasks change without their times.
  const version = settled.map((t) => `${t.id}:${t.stepId}:${t.archivedAt}:${t.updatedAt}`).sort().join(",");
  return board(all.filter(isLive), { settled: [...groups.values()], settledVersion: version });
}

/** board.settled as the daemon answers `query` over every task in `all`. */
export function settledFor(all: CardView[], query: SettledQuery): { tasks: CardView[] } {
  const newest = [...all].filter((t) => !isLive(t)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (query.kind === "archived") return { tasks: newest.filter((t) => t.archivedAt).map((t) => cardSchema.parse(t)) };
  const done = newest.filter((t) => !t.archivedAt && (query.trackId === undefined || t.trackId === query.trackId));
  const seen = new Map<string, number>();
  const picked = query.trackId !== undefined ? done : done.filter((t) => {
    const key = `${t.projectPath}\n${t.trackId}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    return seen.get(key)! <= 3;
  });
  return { tasks: picked.map((t) => cardSchema.parse(t)) };
}

export const THEME: PluginTheme = {
  colors: {
    surface0: "#000000",
    surface1: "#111111",
    surface2: "#222222",
    border: "#333333",
    foreground: "#eeeeee",
    foregroundMuted: "#999999",
    accent: "#0000ff",
    accentForeground: "#ffffff",
    statusSuccess: "#00ff00",
    statusWarning: "#ffff00",
    statusDanger: "#ff0000",
  },
};

/** The `session.providers` list every client test gets unless it fakes its own. */
export const CLAUDE_AND_CODEX: ProviderInfo[] = [
  { id: "claude", label: "Claude", status: "ready", defaultMode: null },
  { id: "codex", label: "Codex", status: "ready", defaultMode: null },
];
