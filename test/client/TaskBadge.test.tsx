import type { PluginClientContext } from "@getpaseo/plugin/client";
import { test } from "node:test";
import assert from "node:assert/strict";
import { liveSessions } from "../../client/live-sessions.ts";
import { addTaskBadges, TaskWorkspaceBadge } from "../../client/TaskBadge.tsx";
import type { LiveSessionView } from "../../shared/rpc.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { THEME } from "./fixtures.ts";
import { act, renderWithClient, screen } from "./render.tsx";
import { MULTITRACK_ICON } from "../../client/icon.ts";

const session = (over: Partial<LiveSessionView> = {}): LiveSessionView => ({
  agentId: "agent-1",
  workspaceId: "wks_1",
  taskId: "tsk_1",
  key: "FEAT-402",
  title: "Workspace row badges",
  ball: "working",
  step: "Build",
  hasPr: false,
  ...over,
});

/** Puts `sessions` in the client's live-sessions feed, as a `sessions.live` round would. */
async function seed(sessions: LiveSessionView[]) {
  const stop = liveSessions.start(fakeClientContext({ rpc: async () => ({ sessions }) }).client);
  await act(async () => {
    liveSessions.refresh();
    await new Promise((r) => setImmediate(r));
  });
  stop();
}

function renderBadge(workspaceId = "wks_1") {
  return renderWithClient(<TaskWorkspaceBadge workspaceId={workspaceId} theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} />);
}

const attr = (el: HTMLElement, name: string) => (el as unknown as { getAttribute(n: string): string | null }).getAttribute(name);

for (const [ball, label, tone, spoken] of [
  ["working", "FEAT-402", "info", "Task FEAT-402 in Build"],
  ["needs_me", "FEAT-402 · Needs you", "warning", "Task FEAT-402 in Build, needs you"],
  ["failed", "FEAT-402 · Failed", "danger", "Task FEAT-402 in Build, failed"],
  ["done", "FEAT-402", "success", "Task FEAT-402 in Build"],
  ["idle", "FEAT-402", "muted", "Task FEAT-402 in Build"],
] as const) {
  test(`a task's workspace row shows "${label}" in the ${tone} tone when its ball is ${ball}`, async () => {
    await seed([session({ ball })]);
    const { unmount } = renderBadge();
    const badge = screen.getByText(label);
    assert.equal(attr(badge, "data-tone"), tone);
    assert.equal(attr(badge, "aria-label"), spoken);
    unmount();
  });
}

test("a task with a PR gets a muted separator before its badge, after the host's PR and checks; without one, no separator", async () => {
  await seed([session({ hasPr: true })]);
  let { container, unmount } = renderBadge();
  const items = (container as unknown as { children: ArrayLike<{ textContent: string; getAttribute(n: string): string | null }> }).children;
  assert.equal(items.length, 2);
  assert.equal(items[0]!.textContent, "·");
  assert.equal(items[0]!.getAttribute("data-tone"), "muted");
  assert.equal(items[1]!.textContent, "FEAT-402");
  unmount();

  await seed([session({ hasPr: false })]);
  ({ container, unmount } = renderBadge());
  assert.ok(!screen.queryByText("·"));
  unmount();
});

test("a workspace with no live task session shows no badge", async () => {
  await seed([session({ workspaceId: "wks_other" })]);
  const { container, unmount } = renderBadge("wks_1");
  assert.ok((container as unknown as { childElementCount: number }).childElementCount === 0);
  unmount();
});

test("on a workspace shared by several tasks, the one that needs you wins whatever the order, failed included", async () => {
  for (const ball of ["needs_me", "failed"] as const) {
    await seed([session({ key: "RES-1", agentId: "a1" }), session({ key: "RES-2", agentId: "a2", ball })]);
    const { unmount } = renderBadge();
    assert.ok(screen.getByText(`RES-2 · ${ball === "failed" ? "Failed" : "Needs you"}`));
    unmount();
  }
});

test("on a workspace shared by tasks that don't need you, the first listed wins", async () => {
  await seed([session({ key: "RES-1", agentId: "a1", ball: "idle" }), session({ key: "RES-2", agentId: "a2" })]);
  const { unmount } = renderBadge();
  assert.ok(screen.getByText("RES-1"));
  assert.ok(!screen.queryByText("RES-2"));
  unmount();
});

test("addTaskBadges registers the badge once, as Task with Multitrack's icon, and its cleanup removes it", () => {
  const added: { id: string; title: unknown; icon: unknown; Component: unknown }[] = [];
  let removed = 0;
  const client = {
    addWorkspaceRowBadgeItem: (item: (typeof added)[number]) => (added.push(item), () => void removed++),
  } as unknown as PluginClientContext;
  const cleanup = addTaskBadges(client);
  assert.deepEqual(
    added.map(({ id, title, icon }) => ({ id, title, icon })),
    [{ id: "task", title: "Task", icon: MULTITRACK_ICON }],
  );
  assert.ok(added[0]!.Component === TaskWorkspaceBadge);
  cleanup();
  assert.equal(removed, 1);
});
