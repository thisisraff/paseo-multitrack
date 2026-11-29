import { test } from "node:test";
import assert from "node:assert/strict";
import { boardView } from "../../client/board-state.ts";
import { NeedsYouList, TasksSidebarItem } from "../../client/NeedsYouSidebar.tsx";
import { cardSchema, needsYouCountRpc, needsYouListRpc, type TaskView } from "../../shared/rpc.ts";
import { fakeSidebarItemProps } from "./fake-plugin/context.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

function renderItem(count: number, currentScreen: { screenId: string; params: Record<string, string> } | null = null) {
  const fake = fakeSidebarItemProps(THEME, currentScreen);
  const result = renderWithClient(<TasksSidebarItem {...fake.props} />, { rpc: [on(needsYouCountRpc, () => ({ count }))] });
  return { ...fake, ...result };
}

test("the Tasks row shows the count of what needs you, and the count opens the list", async () => {
  const { popovers, screens } = renderItem(3);
  assert.ok(await screen.findByText("3"));
  fireEvent.click(screen.getByText("3"));
  assert.ok(popovers[0] === NeedsYouList);
  assert.deepEqual(screens, [], "the count doesn't open the board");
  assert.ok(screen.getByRole("button", { name: "3 tasks need you, show them" }));
});

test("the Tasks row shows no pill and no chevron when nothing needs you", async () => {
  const { calls } = renderItem(0);
  await waitFor(() => assert.ok(calls.some((c) => c.method === "needs-you.count")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(!screen.queryByText("0"));
  assert.ok(!screen.queryByRole("button", { name: /need you/ }));
});

test("pressing the Tasks row opens the board, and the row is highlighted while it's open", async () => {
  const { screens } = renderItem(1, { screenId: "board", params: {} });
  const row = screen.getByRole("button", { name: "Tasks" });
  assert.equal((row as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected"), "true");
  fireEvent.click(row);
  assert.deepEqual(screens, [{ screenId: "board" }]);
});

test("the row stays highlighted on a task screen", () => {
  renderItem(1, { screenId: "task", params: { taskId: "tsk_1" } });
  assert.equal((screen.getByRole("button", { name: "Tasks" }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected"), "true");
});

/** What `needs-you.list` answers: the tasks as cards. */
const cards = (tasks: TaskView[]) => ({ tasks: tasks.map((t) => cardSchema.parse(t)) });

function waiting(id: string, extra: Partial<TaskView> = {}) {
  return taskView({ id, key: `FEAT-${id}`, title: `Task ${id}`, stepId: "build", ball: { state: "needs_me", reason: "Agent finished, your turn", since: "2026-10-02T00:00:00.000Z", message: null, questions: [], replyTo: null }, ...extra });
}

test("the list shows the Needs you rows, and a row's title opens the board on its task", async () => {
  const screens: unknown[] = [];
  let closed = 0;
  try {
    boardView.reset();
    renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} close={() => closed++} openScreen={(input) => void screens.push(input)} />, {
      rpc: [on(needsYouListRpc, () => cards([waiting("1"), waiting("2", { gate: "approval" }), taskView({ id: "3", title: "Task 3", stepId: "build", ball: { state: "working", reason: "Agent is working", since: null, message: null, questions: [], replyTo: null } })]))],
    });
    assert.ok(await screen.findByText("Task 1"));
    assert.ok(screen.getByText("Task 2"));
    assert.ok(!screen.queryByText("Task 3"));
    assert.ok(screen.getByRole("button", { name: "Approve" }), "an approval is approved in place");
    assert.ok(!screen.queryByRole("button", { name: "Review" }), "the row itself opens the task, so it has no Review button");
    assert.ok(screen.getAllByText((_, el) => /^Your turn · FEAT-1 · Feature › Build · /.test((el as unknown as { textContent: string | null } | null)?.textContent ?? "")).length > 0, "the reason, key, place and time sit under the title");
    fireEvent.click(screen.getByRole("button", { name: "Task 1, Agent finished, your turn" }));
    assert.equal(closed, 1);
    assert.equal(boardView.get().task, "1");
    assert.deepEqual(screens, [{ screenId: "board" }]);
  } finally {
    boardView.reset();
  }
});

test("the list leaves parked items out, and its rows have no Park button", async () => {
  renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} close={() => {}} openScreen={() => {}} />, {
    rpc: [on(needsYouListRpc, () => cards([waiting("1"), waiting("2", { parked: true })]))],
  });
  assert.ok(await screen.findByText("Task 1"));
  assert.ok(!screen.queryByText("Task 2"));
  assert.ok(!screen.queryByRole("button", { name: "Park" }));
});

test("the list says so when nothing needs you", async () => {
  renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: true, platform: "ios" }} close={() => {}} openScreen={() => {}} />, {
    rpc: [on(needsYouListRpc, () => cards([]))],
  });
  assert.ok(await screen.findByText("You're all caught up."));
});

type Padded = { style: { paddingTop: string; paddingBottom: string } };
const padding = (el: unknown) => (el as Padded).style;

function renderList(compact: boolean, tasks: TaskView[]) {
  return renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={compact ? { compact: true, platform: "ios" } : { compact: false, platform: "web" }} close={() => {}} openScreen={() => {}} />, {
    rpc: [on(needsYouListRpc, () => cards(tasks))],
  });
}

test("on desktop the popover's own padding is the only space above the heading and under the last row", async () => {
  renderList(false, [waiting("1"), waiting("2")]);
  await screen.findByText("Task 2");
  assert.equal(padding(screen.getByText("Needs you")).paddingTop, "0px");
  assert.equal(padding(screen.getByTestId("inbox-row-1")).paddingBottom, "8px", "rows keep their spacing between them");
  assert.equal(padding(screen.getByTestId("inbox-row-2")).paddingBottom, "0px");
});

test("on desktop nothing pads under the empty list either", async () => {
  renderList(false, []);
  assert.equal(padding(await screen.findByText("You're all caught up.")).paddingBottom, "0px");
});

test("in the phone sheet the list is an inset box, so it keeps its padding above and below", async () => {
  renderList(true, [waiting("1")]);
  await screen.findByText("Task 1");
  assert.equal(padding(screen.getByText("Needs you")).paddingTop, "12px");
  assert.equal(padding(screen.getByTestId("inbox-row-1")).paddingBottom, "12px");
});

test("in the list a long permission request has no answer buttons, and pressing its row opens the task", async () => {
  const request = { requestId: "req_1", kind: "permission" as const, tool: "Bash", summary: "x".repeat(301), actions: [] };
  const opened: unknown[] = [];
  renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} close={() => {}} openScreen={(...args: unknown[]) => opened.push(args)} />, {
    rpc: [on(needsYouListRpc, () => cards([waiting("1", { ball: { state: "needs_me", reason: "Agent needs permission", since: null, message: null, questions: [], replyTo: null, request } })]))],
  });
  fireEvent.click(await screen.findByText("Task 1"));
  assert.equal(opened.length, 1);
  assert.ok(!screen.queryByRole("button", { name: "Allow" }));
  assert.ok(!screen.queryByRole("button", { name: "Deny" }));
  assert.ok(!screen.queryByRole("button", { name: "Review request" }));
  boardView.reset();
});

test("in the list a permission request is answered in place, and a plan approval has no Review plan, since the row opens the task", async () => {
  const request = (kind: "permission" | "plan") => ({ requestId: "req_1", kind, tool: "Bash", summary: "npm test", actions: [] });
  const asking = (id: string, kind: "permission" | "plan") =>
    waiting(id, { ball: { state: "needs_me", reason: kind === "plan" ? "Agent wants plan approval" : "Agent needs permission", since: null, message: null, questions: [], replyTo: null, request: request(kind) } });
  renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} close={() => {}} openScreen={() => {}} />, {
    rpc: [on(needsYouListRpc, () => cards([asking("1", "permission"), asking("2", "plan")]))],
  });
  assert.ok(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(screen.getByRole("button", { name: "Deny" }));
  assert.ok(screen.getByText("Task 2"));
  assert.ok(!screen.queryByRole("button", { name: "Review plan" }));
});

test("on a compact layout a row opens the task's screen, not the board", async () => {
  const screens: unknown[] = [];
  let closed = 0;
  renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: true, platform: "ios" }} close={() => closed++} openScreen={(input) => void screens.push(input)} />, {
    rpc: [on(needsYouListRpc, () => cards([waiting("1")]))],
  });
  fireEvent.click(await screen.findByRole("button", { name: "Task 1, Agent finished, your turn" }));
  assert.equal(closed, 1);
  assert.deepEqual(screens, [{ screenId: "task", params: { taskId: "1", key: "FEAT-1" } }]);
  assert.equal(boardView.get().task, null);
});

test("a row names its project only when the rows come from several projects", async () => {
  const list = (tasks: TaskView[]) =>
    renderWithClient(<NeedsYouList theme={THEME} host={{ id: "local", label: "Local" }} layout={{ compact: false, platform: "web" }} close={() => {}} openScreen={() => {}} />, {
      rpc: [on(needsYouListRpc, () => cards(tasks))],
    });
  const one = list([waiting("1", { projectName: "player" }), waiting("2", { projectName: "player" })]);
  await screen.findByText("Task 2");
  assert.ok(!screen.queryByText(/player/));
  one.unmount();
  list([waiting("1", { projectName: "player" }), waiting("2", { projectPath: "/site", projectName: "site" })]);
  await screen.findByText("Task 2");
  assert.ok(screen.queryAllByText(/player/).length > 0);
  assert.ok(screen.queryAllByText(/site/).length > 0);
});
