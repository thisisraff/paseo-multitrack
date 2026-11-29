import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { setHost } from "../../client/host.ts";
import { TaskPanel } from "../../client/TaskPanel.tsx";
import {
  eventDetailRpc,
  hookPrepareRpc,
  taskArchiveRpc,
  taskByWorkspaceRpc,
  taskDeleteRpc,
  taskGetRpc,
  taskMoveRpc,
  taskRequestChangesRpc,
  taskStartSessionRpc,
  taskUpdateRpc,
  tracksListRpc,
  taskModelsRpc,
  taskModelsSetRpc,
  sessionModelsRpc,
  sessionModesRpc,
  type DeployRunView,
  type TaskAgentView,
  type TaskEventView,
  type TaskView,
} from "../../shared/rpc.ts";
import type { HookRow } from "../../shared/hook-rows.ts";
import { BACKLOG, DONE, type Track } from "../../shared/tracks.ts";
import { THEME, doneTask, taskView } from "./fixtures.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";
import { act, assertPinnedTopRow, fireEvent, on, renderWithClient, screen, waitFor, within, type RpcFake } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

const PROPS = {
  context: "workspace",
  theme: THEME,
  host: { id: "local", label: "Local" },
  layout: { compact: false, platform: "web" },
  workspaceId: "wks_1",
} as PluginWorkspacePanelProps;

type Detail = { task: TaskView; agents: TaskAgentView[]; events: TaskEventView[]; attachments: []; snapshot: null; hooks: HookRow[]; suggestions: [] };
const detail = (task: Partial<TaskView> = {}, rest: Partial<Detail> = {}): Detail => ({
  task: taskView({ id: "tsk_1", title: "Playlist import", workspaceId: "wks_1", stepId: "build", ...task }),
  agents: [],
  events: [],
  attachments: [],
  snapshot: null,
  hooks: [],
  suggestions: [],
  ...rest,
});

const agent = (agentId: string, over: Partial<TaskAgentView> = {}): TaskAgentView => ({
  agentId,
  stepId: "build",
  role: "step",
  hook: null,
  title: null,
  state: "finished",
  stateAt: "2026-10-01T10:00:00.000Z",
  startedAt: "2026-10-01T10:00:00.000Z",
  lastMessage: null,
  outcome: null,
  report: null,
  reportAt: null,
  ...over,
});

const event = (summary: string, over: Partial<TaskEventView> = {}): TaskEventView => ({ id: 1, at: "2026-10-01T10:05:00.000Z", kind: "note", summary, link: null, detail: null, ...over });

function renderPanel(data: Detail | (() => Detail), { rpc = [], compact = false, navigation }: { rpc?: RpcFake[]; compact?: boolean; navigation?: PluginWorkspacePanelProps["navigation"] } = {}) {
  const get = typeof data === "function" ? data : () => data;
  return renderWithClient(<TaskPanel {...PROPS} layout={{ compact, platform: "web" }} navigation={navigation} />, {
    rpc: [on(taskByWorkspaceRpc, () => ({ taskId: "tsk_1" })), on(taskGetRpc, ({ id }) => (id === "tsk_1" ? get() : others(id))), ...rpc],
  });
}
const others = (id: string): Detail => detail({ id, key: "FEAT-0", title: "The origin task", workspaceId: null, stepId: "backlog", ball: { state: "backlog", reason: "In backlog", since: null, message: null, questions: [], replyTo: null } });

const yourMove = () => within(screen.getByTestId("your-move"));
const needsMe = (reason: string, over: Partial<TaskView["ball"]> = {}): TaskView["ball"] => ({ state: "needs_me", reason, since: null, message: null, questions: [], replyTo: null, ...over });
const fill = (label: string) => (screen.getByLabelText(label) as unknown as { style: { backgroundColor: string } }).style.backgroundColor;
const ACCENT = "rgba(0, 0, 255, 1.00)";

test("the Task panel shows the task its workspace belongs to, with the flow strip naming the step and the next", async () => {
  const { calls } = renderPanel(detail());
  assert.ok(await screen.findByText("Playlist import"));
  assert.ok(calls.some((c) => c.method === "task.by-workspace" && (c.input as { workspaceId: string }).workspaceId === "wks_1"));
  assert.ok(screen.getByTestId("flow-strip"));
  assert.ok(screen.getByText("· next Run tests"));
  assert.ok(screen.getByLabelText("build: current"));
  assert.ok(screen.getByLabelText("backlog: passed"));
  assert.ok(screen.getByLabelText("done: future"));
});

test("the Task panel says so when its workspace isn't part of a task", async () => {
  renderWithClient(<TaskPanel {...PROPS} />, { rpc: [on(taskByWorkspaceRpc, () => ({ taskId: null }))] });
  assert.ok(await screen.findByText("This workspace isn't part of a tracked task."));
});

// State 1: an agent working.
test("while an agent works, Your move's headline is the latest timeline event, with no buttons", async () => {
  renderPanel(detail({ ball: { state: "working", reason: "Build agent working", since: null, message: null, questions: [], replyTo: null } }, { agents: [agent("agt_1", { state: "working" })], events: [event("Build agent started")] }));
  assert.ok(await screen.findByText("Build agent started", { selector: "[data-testid=your-move] *" }));
  assert.equal(yourMove().queryAllByRole("button").length, 0);
});

test("nothing in the panel's cut list renders: no Open session icon, Step row, footer or split Start", async () => {
  const events = [event("PR opened", { link: { kind: "url", id: "https://github.com/o/r/pull/1", openable: true } })];
  renderPanel(detail({ stepId: "test", currentAgentId: "agt_2" }, { events, agents: [agent("agt_1"), agent("agt_2", { stepId: "test", role: "hook", hook: "QA" })] }));
  await screen.findByText("Playlist import");
  for (const label of ["Open session", "Session options", "New follow-up", "Archive", "Delete task", "Column"]) assert.ok(!screen.queryByLabelText(label), label);
  assert.ok(!screen.queryByText("Column"));
  fireEvent.click(screen.getByLabelText("Timeline"));
  assert.ok(!screen.queryByRole("link", { name: "PR opened" }), "timeline entries aren't links in the panel");
});

// State 2: questions.
test("questions the tracker can answer: Use recommended fills them, and Send reply is the one filled button", async () => {
  const questions = [{ text: "Which DB?", recommended: "Postgres", options: [{ label: "Postgres", description: null }, { label: "SQLite", description: null }] }];
  renderPanel(detail({ stepId: "define", ball: needsMe("Agent asked a question", { questions, replyTo: "message" }) }));
  assert.ok(await screen.findByLabelText("Send reply"));
  assert.ok(screen.getByLabelText("Postgres (recommended)"));
  fireEvent.click(screen.getByLabelText("Use the recommended answers"));
  assert.ok(!screen.queryByText(/Longer reply/));
  await waitFor(() => assert.equal(fill("Send reply"), ACCENT));
});

test("questions the tracker can't answer name the waiting session on the status line and mark its row in the rail", async () => {
  const questions = [{ text: "Which DB?", recommended: null, options: [] }];
  renderPanel(detail({ stepId: "define", currentAgentId: "agt_2", ball: needsMe("Agent asked a question", { questions }) }, { agents: [agent("agt_2", { stepId: "define" })] }));
  assert.ok(await screen.findByText("Define is waiting on you: answer it in its session."));
  assert.ok(screen.getByText("Which DB?"));
  assert.ok(yourMove().getByText("Define session"), "the status line names the session");
  assert.ok(yourMove().getByText("Question"));
  fireEvent.click(screen.getByLabelText("Define. Show 1 session"));
  assert.ok(within(screen.getByTestId("session-rail")).getByText("needs you"), "the session's row is marked");
  assert.ok(!screen.queryByLabelText("Send reply"));
});

// State 3: permission and plan.
test("a permission shows the command, with Allow filled and Deny beside it", async () => {
  const request = { requestId: "r", kind: "permission" as const, tool: "Bash", summary: "npm test", actions: [] };
  renderPanel(detail({ ball: needsMe("Agent needs permission", { request }) }));
  assert.ok(await screen.findByText("npm test"));
  assert.equal(fill("Allow"), ACCENT);
  assert.ok(screen.getByLabelText("Deny"));
});

test("a plan offers Approve plan, and Keep planning… opens the Request changes form", async () => {
  const request = { requestId: "r", kind: "plan" as const, tool: null, summary: null, actions: [] };
  renderPanel(detail({ stepId: "plan", ball: needsMe("Agent wants plan approval", { request, message: "1. Do it" }) }));
  assert.equal(fill(await screen.findByLabelText("Approve plan").then(() => "Approve plan")), ACCENT);
  fireEvent.click(screen.getByLabelText("Keep planning…"));
  assert.ok(screen.getByText("Request changes"));
  assert.ok(screen.getByLabelText("Keep planning"));
});

test("a failed poll keeps the page and what you've typed, with the error and Try again inline", async () => {
  const request = { requestId: "r", kind: "plan" as const, tool: null, summary: null, actions: [] };
  let fail = false;
  const { client } = renderPanel(() => {
    if (fail) throw new Error("daemon restarting");
    return detail({ stepId: "plan", ball: needsMe("Agent wants plan approval", { request, message: "1. Do it" }) });
  });
  fireEvent.click(await screen.findByLabelText("Keep planning…"));
  fireEvent.change(screen.getByPlaceholderText("What to change (optional)"), { target: { value: "Split step 2" } });
  fail = true;
  await act(() => client.refetchQueries().catch(() => undefined));
  assert.ok(await screen.findByText("daemon restarting"));
  assert.ok(screen.getByLabelText("Try again"));
  assert.ok((screen.getByPlaceholderText("What to change (optional)") as unknown as { value: string }).value === "Split step 2");
});

test("a plan's provider actions keep every allow choice and drop the refusing ones", async () => {
  const actions = [
    { id: "implement", label: "Implement", behavior: "allow" as const, variant: "primary" as const },
    { id: "plain", label: "Approve, no auto-accept", behavior: "allow" as const, variant: "secondary" as const },
    { id: "reject", label: "Reject", behavior: "deny" as const, variant: "danger" as const },
  ];
  const request = { requestId: "r", kind: "plan" as const, tool: null, summary: null, actions };
  renderPanel(detail({ stepId: "plan", ball: needsMe("Agent wants plan approval", { request, message: "1. Do it" }) }));
  assert.ok(await screen.findByLabelText("Implement"));
  assert.ok(screen.getByLabelText("Approve, no auto-accept"));
  assert.ok(!screen.queryByLabelText("Reject"));
  assert.ok(screen.getByLabelText("Keep planning…"));
});

// State 4: QA with an open PR.
test("QA with an open PR: Merge PR is the primary, with Done without merging and Request changes… beside it", async () => {
  renderPanel(detail({ stepId: "test", ball: needsMe("Your turn: Tests & QA"), pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "open" } }));
  assert.ok(await screen.findByText("PR #42 is open: merge it to move on."));
  assert.equal(fill("Merge PR #42"), ACCENT);
  assert.ok(screen.getByLabelText("Done without merging"));
  fireEvent.click(screen.getByLabelText("Request changes…"));
  assert.ok(screen.getByLabelText("Send to Build"));
});

// State 5: deploy.
const run = (over: Partial<DeployRunView>): DeployRunView => ({ id: "d", kind: "deploy", state: "running", command: "./deploy.sh", startedAt: "2026-10-07T10:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: null, ...over });

// State 6: Done.
test("Done held: Skip this action and Clean up anyway… in Your move", async () => {
  renderPanel({ ...detail(), task: doneTask({ state: "held", detail: "3 uncommitted files" }, { id: "tsk_1", workspaceId: "wks_1" }) });
  assert.ok(await screen.findByText("Wrap-up is held: 3 uncommitted files."));
  assert.ok(yourMove().getByLabelText("Skip this action"));
  assert.ok(yourMove().getByLabelText("Clean up anyway…"));
});

test("Done failed: Retry wrap-up is the primary", async () => {
  renderPanel({ ...detail(), task: doneTask({ kind: "command", name: "Changelog", state: "failed", detail: "exit 3" }, { id: "tsk_1", workspaceId: "wks_1" }) });
  assert.ok(await screen.findByText("Changelog failed: retry it, or skip this action."));
  assert.equal(fill("Retry wrap-up"), ACCENT);
});

test("Done clean is Delivered, with no buttons and no PR link, the PR staying in the header chip", async () => {
  const snapshot = { at: "2026-10-01T10:00:00.000Z", branch: "task/x", head: "0123456789abcdef", base: "main", pr: { number: 7, url: "https://github.com/o/r/pull/7", state: "merged" as const }, diff: null, notes: [] };
  renderPanel({ ...detail(), task: doneTask({ state: "done" }, { id: "tsk_1", workspaceId: null }), snapshot } as unknown as Detail);
  assert.ok(await screen.findByText("Delivered."));
  assert.ok(screen.getByText(/task\/x @ 0123456/));
  assert.equal(yourMove().queryAllByRole("button").length, 0);
  assert.ok(!screen.queryByLabelText(/Open the PR/));
  // Cleanup cleared the worktree, yet the header's chip keeps the snapshot's PR.
  assert.ok(screen.getByLabelText("PR #7 · merged, open on GitHub"));
});

test("Done with a kept workspace shows what was delivered above Clean up anyway…, with no PR link", async () => {
  const snapshot = { at: "2026-10-01T10:00:00.000Z", branch: "task/x", head: "0123456789abcdef", base: "main", pr: { number: 7, url: "https://github.com/o/r/pull/7", state: "merged" as const }, diff: null, notes: [] };
  renderPanel({ ...detail(), task: doneTask({ state: "done" }, { id: "tsk_1", workspaceId: "wks_1" }), snapshot } as unknown as Detail);
  assert.ok(await screen.findByText("Delivered. The workspace is kept."));
  assert.ok(yourMove().getByText(/task\/x @ 0123456/));
  assert.ok(yourMove().getByText("Workspace kept"));
  assert.ok(yourMove().getByLabelText("Clean up anyway…"));
  assert.ok(!screen.queryByLabelText(/Open the PR/));
});

test("a held wrap-up still shows what was delivered, without claiming the workspace is kept", async () => {
  const snapshot = { at: "2026-10-01T10:00:00.000Z", branch: "task/x", head: "0123456789abcdef", base: "main", pr: null, diff: null, notes: [] };
  renderPanel({ ...detail(), task: doneTask({ state: "held", detail: "3 uncommitted files" }, { id: "tsk_1", workspaceId: "wks_1" }), snapshot } as unknown as Detail);
  assert.ok(await yourMoveFound("Skip this action"));
  assert.ok(yourMove().getByText(/task\/x @ 0123456/));
  assert.ok(!yourMove().queryByText("Workspace kept"));
});

// State 7: archived.
test("an archived task offers only Unarchive, and More holds only Delete task…", async () => {
  renderPanel(detail({ archivedAt: "2026-10-02T10:00:00.000Z" }));
  assert.ok(await screen.findByLabelText("Unarchive"));
  assert.equal(yourMove().getAllByRole("button").length, 1);
  fireEvent.click(screen.getByLabelText("More"));
  const menu = within(screen.getByRole("menu"));
  assert.deepEqual(menu.getAllByRole("menuitem").map(ariaLabel), ["Delete task…"]);
});

// State 8: tools.
test("More lists New session…, Move to step…, New follow-up…, Archive and Delete task…", async () => {
  renderPanel(detail());
  const attr = (n: string) => (screen.getByLabelText("More") as unknown as { getAttribute(n: string): string | null }).getAttribute(n);
  fireEvent.click(await screen.findByLabelText("More"));
  // More says it opens a menu, and that it's open.
  assert.ok(attr("aria-haspopup") === "menu");
  assert.ok(attr("aria-expanded") === "true");
  const menu = within(screen.getByRole("menu"));
  assert.deepEqual(menu.getAllByRole("menuitem").map(ariaLabel), ["New session…", "Move to step…", "New follow-up…", "Archive", "Delete task…"]);
});

test("on a script step More offers no New session…, which would only run the script again", async () => {
  renderPanel(detail({ stepId: "run-tests" }));
  fireEvent.click(await screen.findByLabelText("More"));
  assert.deepEqual(within(screen.getByRole("menu")).getAllByRole("menuitem").map(ariaLabel), ["Move to step…", "New follow-up…", "Archive", "Delete task…"]);
});

test("New session opens as a sub-view with ‹ KEY back, and its Start starts the session with what you picked", async () => {
  const { calls } = renderPanel(detail({ ball: { state: "working", reason: "Working", since: null, message: null, questions: [], replyTo: null } }), {
    rpc: [on(taskStartSessionRpc, () => ({ task: taskView(), agentId: "agt_9", workspaceId: "wks_1" }))],
  });
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("New session…"));
  assert.ok(screen.getByLabelText("Back to FEAT-1"));
  assert.ok(!screen.queryByTestId("your-move"), "no decision on screen in a sub-view");
  fireEvent.change(screen.getByLabelText("Prompt addition"), { target: { value: "Look at the pager" } });
  fireEvent.click(screen.getByLabelText("Start session"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.start-session")));
  const input = calls.find((c) => c.method === "task.start-session")!.input as { id: string; append?: string; prompt?: string };
  assert.equal(input.append, "Look at the pager");
  assert.equal(input.prompt, undefined);
});

test("Move to step keeps its three toggles and moves with them", async () => {
  const { calls } = renderPanel(detail({}, { agents: [agent("agt_1", { state: "working" })] }), { rpc: [on(taskMoveRpc, () => ({ task: taskView({ stepId: "done" }) }))] });
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Move to step…"));
  fireEvent.click(screen.getByRole("radio", { name: "Done" }));
  for (const label of ["Start the step's work when moving", "Stop the running agent when moving", "Run Done's actions when moving to Done"]) assert.ok(screen.getByText(label), label);
  assert.equal(fill("Move to Done"), ACCENT, "the sub-view's own primary");
  fireEvent.click(screen.getByLabelText("Move to Done"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.move")));
});

test("the Definition row drills into its sub-view, which edits and saves", async () => {
  const { calls } = renderPanel(detail({ description: "Import playlists" }), { rpc: [on(taskUpdateRpc, () => ({ task: taskView() }))] });
  fireEvent.click(await screen.findByLabelText("Definition"));
  assert.ok(await screen.findByLabelText("Back to FEAT-1"));
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Playlist import v2" } });
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.update")));
});

test("Archive is one click, and the panel then shows the archived task", async () => {
  let archived: string | null = null;
  const { calls } = renderPanel(() => detail({ archivedAt: archived }), { rpc: [on(taskArchiveRpc, () => ((archived = "2026-10-02T10:00:00.000Z"), { task: taskView({ archivedAt: archived }) }))] });
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Archive"));
  assert.ok(await screen.findByLabelText("Unarchive"));
  assert.ok(calls.some((c) => c.method === "task.archive"));
});

test("Delete task… confirms in place, then the panel says the workspace isn't part of a tracked task", async () => {
  let deleted = false;
  renderWithClient(<TaskPanel {...PROPS} />, {
    rpc: [
      on(taskByWorkspaceRpc, () => ({ taskId: deleted ? null : "tsk_1" })),
      on(taskGetRpc, () => detail()),
      on(taskDeleteRpc, () => ((deleted = true), { ok: true as const })),
    ],
  });
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Delete task…"));
  assert.ok(screen.getByText("Sessions and workspace stay in Paseo."));
  fireEvent.click(screen.getByLabelText("Delete task"));
  assert.ok(await screen.findByText("This workspace isn't part of a tracked task."));
});

test("a linked task opens in the panel, and its back reads this workspace's task key", async () => {
  renderPanel(detail({ origin: { agentId: null, taskId: "tsk_0", taskKey: "FEAT-0", title: "The origin task" } }));
  fireEvent.click(await screen.findByText("Follow-up of FEAT-0"));
  assert.ok(await screen.findByText("The origin task"));
  await waitFor(() => assert.ok(within(screen.getByLabelText("Back to this workspace's task")).queryByText("FEAT-1")));
  fireEvent.click(screen.getByLabelText("Back to this workspace's task"));
  assert.ok(await screen.findByText("Playlist import"));
});

const reportBy = (agentId: string) => agent(agentId, { report: { kind: "done", message: "All built" }, reportAt: "2026-10-01T10:00:00.000Z" });

for (const compact of [false, true]) {
  test(`${compact ? "on a phone" : "beside a session"}, See more opens the doc screen from this workspace, and no panel`, async (t) => {
    const fake = fakeClientContext();
    t.after(setHost(fake.client));
    renderPanel(detail({ key: "FEAT-1" }, { agents: [reportBy("agt_1")] }), { compact });
    fireEvent.click(await screen.findByLabelText("Read the full report"));
    assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-1", doc: "report", workspaceId: "wks_1" } }]);
    assert.ok(fake.panels.length === 0);
    assert.ok(screen.getByText("Playlist import"), "the panel stays as it was");
  });
}

test("a linked task shown in the panel opens its doc screen without this workspace", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const origin = { ...others("tsk_0"), agents: [reportBy("agt_0")] };
  renderWithClient(<TaskPanel {...PROPS} />, {
    rpc: [on(taskByWorkspaceRpc, () => ({ taskId: "tsk_1" })), on(taskGetRpc, ({ id }) => (id === "tsk_1" ? detail({ origin: { agentId: null, taskId: "tsk_0", taskKey: "FEAT-0", title: "The origin task" } }) : origin))],
  });
  fireEvent.click(await screen.findByText("Follow-up of FEAT-0"));
  fireEvent.click(await screen.findByLabelText("Read the full report"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_0", key: "FEAT-0", doc: "report" } }]);
});

test("an agent step with nothing running offers Start Build agent", async () => {
  const { calls } = renderPanel(detail({ ball: { state: "idle", reason: "Idle", since: null, message: null, questions: [], replyTo: null } }), {
    rpc: [on(taskStartSessionRpc, () => ({ task: taskView(), agentId: "agt_9", workspaceId: "wks_1" }))],
  });
  fireEvent.click(await screen.findByLabelText("Start Build agent"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "task.start-session")?.input, { id: "tsk_1" }));
});

function recordingNavigation() {
  const opened: string[] = [];
  const navigation = { openAgent: ({ agentId }: { agentId: string }) => void opened.push(agentId), openWorkspace: () => {} } as PluginWorkspacePanelProps["navigation"];
  return { navigation, opened };
}
const IDLE: TaskView["ball"] = { state: "idle", reason: "Idle", since: null, message: null, questions: [], replyTo: null };

test("Start Build agent stays on the page: a toast, and no session opens", async () => {
  resetToasts();
  const { navigation, opened } = recordingNavigation();
  renderPanel(detail({ ball: IDLE }), { navigation, rpc: [on(taskStartSessionRpc, () => ({ task: taskView(), agentId: "agt_9", workspaceId: "wks_1" }))] });
  fireEvent.click(await screen.findByLabelText("Start Build agent"));
  await waitFor(() => assert.deepEqual(toasts, ["Session started"]));
  assert.deepEqual(opened, []);
});

test("New session… comes back to the page: a toast, and no session opens", async () => {
  resetToasts();
  const { navigation, opened } = recordingNavigation();
  renderPanel(detail({ ball: IDLE }), { navigation, rpc: [on(taskStartSessionRpc, () => ({ task: taskView(), agentId: "agt_9", workspaceId: "wks_1" }))] });
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("New session…"));
  fireEvent.click(screen.getByLabelText("Start session"));
  await waitFor(() => assert.deepEqual(toasts, ["Session started"]));
  assert.ok(await screen.findByTestId("your-move"));
  assert.deepEqual(opened, []);
});

test("the strip opens into the rail, where a session row still opens the session", async () => {
  const { navigation, opened } = recordingNavigation();
  renderPanel(detail({ ball: IDLE }, { agents: [agent("agt_7"), agent("agt_8", { stepId: "define", startedAt: "2026-10-01T09:00:00.000Z" })] }), { navigation, rpc: [] });
  await screen.findByLabelText("Build. Show 2 sessions");
  assert.ok(!screen.queryByTestId("session-rail"), "closed until pressed");
  assert.ok(!screen.queryByText("Sessions"), "the Sessions section is gone");
  fireEvent.click(screen.getByLabelText("Build. Show 2 sessions"));
  const rail = within(screen.getByTestId("session-rail"));
  assert.ok(rail.getByText("Define") && rail.getByText("Build"), "each session sits on its step's line");
  assert.ok(rail.getByText("Backlog") && rail.getByText("Plan"), "steps that ran none are muted lines");
  assert.ok(screen.getByLabelText("Open workspace"), "Workspace under the rail");
  fireEvent.click(rail.getByRole("button", { name: /^Open Build session/ }));
  assert.deepEqual(opened, ["agt_7"]);
  fireEvent.click(screen.getByLabelText("Hide sessions"));
  assert.ok(!screen.queryByTestId("session-rail"));
});

test("a task with no sessions keeps a plain strip that can't be pressed", async () => {
  renderPanel(detail({ ball: IDLE }));
  assert.ok(await screen.findByText("No sessions yet"));
  assert.ok(!screen.queryByLabelText(/Show \d+ session/));
});

test("Your move's Open opens the session behind the status", async () => {
  const working: TaskView["ball"] = { state: "working", reason: "Build agent working", since: null, message: null, questions: [], replyTo: null };
  const { navigation, opened } = recordingNavigation();
  const view = renderPanel(detail({ currentAgentId: "agt_7", ball: working }, { agents: [agent("agt_7", { state: "working", title: "Rework the Open button" })] }), { navigation });
  assert.ok((await screen.findByTestId("your-move"), yourMove()).getByText("Build session"), "the status line names the working session");
  assert.ok(yourMove().getByText("Rework the Open button"), "and what it's doing");
  assert.ok(!yourMove().queryByText("This session"));
  fireEvent.click(screen.getByLabelText("Open session"));
  assert.deepEqual(opened, ["agt_7"]);
  view.unmount();
});

test("with no session behind the status, Open opens the task's current session; with none there is no Open", async () => {
  const { navigation, opened } = recordingNavigation();
  const view = renderPanel(detail({ stepId: "test", currentAgentId: "agt_7", ball: needsMe("Your step") }, { agents: [agent("agt_7")] }), { navigation });
  fireEvent.click(await screen.findByLabelText("Open session"));
  assert.deepEqual(opened, ["agt_7"], "the session, with the Task panel beside it, not the bare workspace");
  assert.ok(yourMove().getByText("Your step"), "the status stays the task's own");
  view.unmount();

  renderPanel(detail({ stepId: "done", currentAgentId: null, ball: IDLE }, { agents: [agent("agt_7", { state: "archived" })] }), { navigation });
  await screen.findByTestId("your-move");
  assert.ok(!yourMove().queryByLabelText("Open session") && !yourMove().queryByLabelText("Open workspace"), "Done with no live session: nothing to open");
});

test("a start that fails refreshes the task, since it may have left its step", async () => {
  const { calls } = renderPanel(detail({ ball: IDLE }), { rpc: [on(taskStartSessionRpc, () => Promise.reject(new Error("provider offline")))] });
  fireEvent.click(await screen.findByLabelText("Start Build agent"));
  await screen.findByText("provider offline");
  const reads = calls.filter((c) => c.method === "task.get").length;
  assert.ok(reads >= 2, `task.get read ${reads} times`);
});

const BACKLOG_BALL: TaskView["ball"] = { state: "backlog", reason: "In backlog", since: null, message: null, questions: [], replyTo: null };
const inBacklog = (over: Partial<TaskView> = {}) => detail({ trackId: "feature", stepId: "backlog", workspaceId: null, ball: BACKLOG_BALL, ...over });
const inDefine = () => detail({ trackId: "feature", stepId: "define", workspaceId: null, ball: { ...BACKLOG_BALL, state: "idle", reason: "Idle" } });
const started = { task: taskView(), agentId: "agt_9", workspaceId: "wks_1" };
const tracksWith = (...steps: Track["steps"]) => on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, { id: "custom", name: "Custom", description: "", workspace: "main" as const, steps: [...steps], template: "custom" }], errors: [], templates: [] }));
const DECIDE = { id: "decide", name: "Decide", agent: false };

test("a Backlog task offers one Start <first step>, and one click starts it, toasts and opens nothing", async () => {
  resetToasts();
  const { navigation, opened } = recordingNavigation();
  const { calls } = renderPanel(inBacklog(), { navigation, rpc: [on(taskStartSessionRpc, () => started)] });
  const button = await screen.findByLabelText("Start Define");
  assert.ok(screen.getByText("In Backlog: nothing runs until you start it."));
  assert.ok(within(screen.getByTestId("your-move")).getAllByRole("button").length === 1, "one button");
  fireEvent.click(button);
  await waitFor(() => assert.deepEqual(toasts, ["Started Define"]));
  assert.deepEqual(calls.find((c) => c.method === "task.start-session")?.input, { id: "tsk_1" });
  assert.deepEqual(opened, []);
});

test("a Backlog task on a track that opens with a human step offers Advance, which moves it with a drag's options", async () => {
  resetToasts();
  const { calls } = renderPanel(inBacklog({ trackId: "custom" }), { rpc: [tracksWith(BACKLOG, DECIDE, DONE), on(taskMoveRpc, () => ({ task: taskView() }))] });
  fireEvent.click(await screen.findByLabelText("Advance to Decide"));
  assert.ok(screen.getByText("In Backlog: nothing runs until it moves."));
  await waitFor(() => assert.deepEqual(toasts, ["Moved to Decide"]));
  assert.deepEqual(calls.find((c) => c.method === "task.move")?.input, { id: "tsk_1", stepId: "decide", stopRunning: true, runAutomation: true, doneActions: true });
  assert.ok(!calls.some((c) => c.method === "task.start-session"));
});

test("a track of only Backlog and Done offers Advance to Done", async () => {
  renderPanel(inBacklog({ trackId: "custom" }), { rpc: [tracksWith(BACKLOG, DONE)] });
  assert.ok(await screen.findByLabelText("Advance to Done"));
});

test("an archived Backlog task offers Unarchive, and one on an unknown track offers nothing", async () => {
  const { unmount } = renderPanel(inBacklog({ archivedAt: "2026-10-01T10:00:00.000Z" }));
  assert.ok(await screen.findByLabelText("Unarchive"));
  assert.ok(!screen.queryByLabelText("Start Define"));
  unmount();
  renderPanel(inBacklog({ trackId: "gone" }));
  assert.ok(await screen.findByText("In Backlog: nothing runs until it moves."));
  assert.ok(within(screen.getByTestId("your-move")).queryAllByRole("button").length === 0, "no button");
});

test("the error from the first failed Start is still there after the task moves to its new step", async () => {
  let current = inBacklog();
  renderPanel(() => current, {
    rpc: [
      on(taskStartSessionRpc, () => {
        current = inDefine();
        return Promise.reject(new Error("provider offline"));
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Start Define"));
  assert.ok(await screen.findByLabelText("Start Define agent"));
  assert.ok(await screen.findByText("provider offline"));
});

test("the retry on Start <step> agent says Session started", async () => {
  resetToasts();
  let current = inBacklog();
  let refuse = true;
  renderPanel(() => current, {
    rpc: [
      on(taskStartSessionRpc, () => {
        if (!refuse) return started;
        current = inDefine();
        refuse = false;
        return Promise.reject(new Error("provider offline"));
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Start Define"));
  fireEvent.click(await screen.findByLabelText("Start Define agent"));
  await waitFor(() => assert.deepEqual(toasts, ["Session started"]));
});

test("an Advance that fails says why under the button, with the task still in Backlog", async () => {
  renderPanel(inBacklog({ trackId: "custom" }), { rpc: [tracksWith(BACKLOG, DECIDE, DONE), on(taskMoveRpc, () => Promise.reject(new Error("worktree is busy")))] });
  fireEvent.click(await screen.findByLabelText("Advance to Decide"));
  assert.ok(await screen.findByText("worktree is busy"));
  assert.ok(await screen.findByLabelText("Advance to Decide"));
});

test("a Start still says Started <step> when a refresh shows the task in that step before the start answers", async () => {
  resetToasts();
  let current = inBacklog();
  let answer!: (value: typeof started) => void;
  const { client } = renderPanel(() => current, { rpc: [on(taskStartSessionRpc, () => new Promise<typeof started>((resolve) => (answer = resolve)))] });
  fireEvent.click(await screen.findByLabelText("Start Define"));
  await waitFor(() => assert.ok(answer));
  current = inDefine();
  await act(() => client.invalidateQueries());
  await screen.findByText("Nothing is running in Define.");
  await act(async () => answer(started));
  await waitFor(() => assert.deepEqual(toasts, ["Started Define"]));
});

// State 9: loading and errors.
test("the panel loads as a skeleton in its real shape", async () => {
  renderWithClient(<TaskPanel {...PROPS} />, { rpc: [on(taskByWorkspaceRpc, () => new Promise(() => {}))] });
  assert.ok(screen.getByLabelText("Loading the task"));
});

test("a panel that can't load its task says so, with Try again", async () => {
  let attempts = 0;
  renderWithClient(<TaskPanel {...PROPS} />, {
    rpc: [
      on(taskByWorkspaceRpc, () => ({ taskId: "tsk_1" })),
      on(taskGetRpc, () => {
        attempts++;
        throw new Error("daemon unreachable");
      }),
    ],
  });
  assert.ok(await screen.findByText("Couldn't load the task"));
  assert.ok(screen.getByText(/daemon unreachable/));
  fireEvent.click(screen.getByLabelText("Try again"));
  await waitFor(() => assert.ok(attempts > 1));
});

// The phone dock (slice 7).
test("on a phone the decision's buttons dock below the scroll", async () => {
  renderPanel(detail({ stepId: "test", ball: needsMe("Your turn: Tests & QA"), pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "open" } }), { compact: true });
  const dock = await screen.findByTestId("dock");
  assert.ok(within(dock).getByLabelText("Merge PR #42"));
  assert.ok(!within(screen.getByTestId("your-move")).queryByLabelText("Merge PR #42"), "not inline as well");
});

test("opening the Request changes form on a phone swaps the dock to its Send, and its header's Cancel swaps it back", async () => {
  renderPanel(detail({ stepId: "test", ball: needsMe("Your turn: Tests & QA") }), { compact: true, rpc: [on(taskRequestChangesRpc, () => ({ task: taskView() }))] });
  fireEvent.click(await within(await screen.findByTestId("dock")).findByLabelText("Request changes…"));
  await waitFor(() => assert.ok(within(screen.getByTestId("dock")).getByLabelText("Send to Build")));
  fireEvent.click(screen.getByLabelText("Cancel"));
  await waitFor(() => assert.ok(within(screen.getByTestId("dock")).getByLabelText("Request changes…")));
});

test("a docked button's pending label updates in the dock", async () => {
  const wrapup = { position: 2, total: 2, name: "Deploy", kind: "command" as const, state: "held" as const, detail: "Waiting for you to run it", agentId: null, run: null, confirm: true as const, inProject: true as const };
  renderPanel(detail({ stepId: "deploy", ball: needsMe("Deploy: waiting for you to run it"), wrapup }), { compact: true, rpc: [on(hookPrepareRpc, () => new Promise<null>(() => {}))] });
  fireEvent.click(await within(await screen.findByTestId("dock")).findByLabelText("Run Deploy…"));
  await waitFor(() => assert.ok(within(screen.getByTestId("dock")).getByText("Checking…")));
});

test("a working task on a phone has no dock", async () => {
  renderPanel(detail({ ball: { state: "working", reason: "Working", since: null, message: null, questions: [], replyTo: null } }, { agents: [agent("agt_1", { state: "working" })] }), { compact: true });
  await screen.findByText("Playlist import");
  assert.ok(!screen.queryByTestId("dock"));
});

test("a sub-view on a phone has no dock", async () => {
  renderPanel(detail({ stepId: "test", ball: needsMe("Your turn: Tests & QA") }), { compact: true });
  await screen.findByTestId("dock");
  fireEvent.click(screen.getByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Move to step…"));
  await waitFor(() => assert.ok(!screen.queryByTestId("dock")));
});

test("on desktop the decision's buttons stay inline", async () => {
  renderPanel(detail({ stepId: "test", ball: needsMe("Your turn: Tests & QA") }));
  assert.ok(await yourMoveFound("Done with Tests & QA"));
  assert.ok(!screen.queryByTestId("dock"));
});

async function yourMoveFound(label: string) {
  await screen.findByTestId("your-move");
  return yourMove().findByLabelText(label);
}

function ariaLabel(node: unknown): string | null {
  return (node as { getAttribute(n: string): string | null }).getAttribute("aria-label");
}

test("a plan reads in Your move, with See more, and the page leaves out its Latest report", async () => {
  const request = { requestId: "r", kind: "plan" as const, tool: null, summary: null, actions: [] };
  renderPanel(detail({ stepId: "plan", ball: needsMe("Agent wants plan approval", { request, message: "1. Split the importer" }) }));
  assert.ok(await yourMoveFound("Approve plan"));
  assert.ok(yourMove().getByText("Split the importer"));
  assert.ok(yourMove().getByLabelText("Read the whole plan"));
  assert.ok(yourMove().getByText("See more"));
  assert.ok(!screen.queryByText("Latest report"));
});

test("a held wrap-up lists its steps in Your move instead of under Checks", async () => {
  const step = (name: string, state: HookRow["state"]): HookRow => ({ name, kind: "builtin", state, detail: null, agentId: null, current: state === "held", earlier: [] });
  renderPanel({ ...detail({}, { hooks: [step("Snapshot", "done"), step("Archive the workspace", "held")] }), task: doneTask({ state: "held", detail: "3 uncommitted files" }, { id: "tsk_1", workspaceId: "wks_1" }) });
  assert.ok(await yourMoveFound("Skip this action"));
  assert.ok(yourMove().getByText("Archive the workspace"));
  assert.ok(yourMove().getByText("held"));
  assert.ok(!screen.queryByText("Checks"));
});

test("a Done task that kept its workspace lists its steps under Checks when no wrap-up is unfinished", async () => {
  const hooks: HookRow[] = [{ name: "Snapshot", kind: "builtin", state: "done", detail: null, agentId: null, current: false, earlier: [] }];
  for (const wrapup of ["finished", "never ran"]) {
    const task = doneTask({ state: "done" }, { id: "tsk_1", workspaceId: "wks_1", ...(wrapup === "never ran" ? { wrapup: null } : {}) });
    const { unmount } = renderPanel({ ...detail({}, { hooks }), task });
    assert.ok(await yourMoveFound("Clean up anyway…"));
    assert.ok(screen.getByText("Checks"), wrapup);
    assert.ok(screen.getByText("Snapshot"), wrapup);
    unmount();
  }
});

test("Checks sums up its rows: all passed, or how many failed", async () => {
  const hook = (name: string, state: HookRow["state"]): HookRow => ({ name, kind: "agent", state, detail: null, agentId: null, current: false, earlier: [] });
  const task = doneTask({ state: "done" }, { id: "tsk_1", workspaceId: "wks_1" });
  const { unmount } = renderPanel({ ...detail({}, { hooks: [hook("QA", "done"), hook("Lint", "done")] }), task });
  assert.ok(await screen.findByText("2 passed"));
  unmount();
  renderPanel({ ...detail({}, { hooks: [hook("QA", "done"), hook("Lint", "failed")] }), task });
  assert.ok(await screen.findByText("1 failed"));
});

test("Checks is hidden outside Done, whatever state its rows are in", async () => {
  const hooks: HookRow[] = [
    { name: "QA", kind: "agent", state: "done", detail: "Recorded", agentId: "agt_2", current: false, earlier: [] },
    { name: "Lint", kind: "script", state: "failed", detail: "exit 1", agentId: null, current: false, earlier: [] },
  ];
  renderPanel(detail({ stepId: "test" }, { hooks }));
  await screen.findByText("Playlist import");
  assert.ok(!screen.queryByText("Checks"));
  assert.ok(!screen.queryByText("QA"));
  assert.ok(!screen.queryByText("1 failed"));
});

test("the top row stays pinned above the page's scroll, on the panel and on a phone, and More opens outside the scroll", async () => {
  for (const compact of [false, true]) {
    const { unmount } = renderPanel(detail(), { compact, navigation: { openWorkspace() {} } as unknown as PluginWorkspacePanelProps["navigation"] });
    assertPinnedTopRow(await screen.findByLabelText("More"), "Playlist import");
    unmount();
  }
});

test("More opens as a menu named after the task with focus on its first item, and Escape closes it, focus back on More", async () => {
  renderPanel(detail());
  const more = await screen.findByLabelText("More");
  (more as unknown as { focus(): void }).focus();
  fireEvent.click(more);
  assert.ok(screen.getByRole("menu", { name: "FEAT-1 actions" }));
  const dom = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
  await waitFor(() => assert.ok(dom.document.activeElement === screen.getByRole("menuitem", { name: "New session…" })));
  act(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await waitFor(() => assert.ok(!screen.queryByRole("menu")));
  assert.ok(dom.document.activeElement === screen.getByLabelText("More"));
});

test("Delete task… in More asks in place, inside the menu", async () => {
  renderPanel(detail());
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete task…" }));
  const menu = within(screen.getByRole("menu", { name: "FEAT-1 actions" }));
  assert.ok(menu.getByText("Delete FEAT-1?"));
});

test("the timeline shows the newest five, with Show N earlier, and Output unfolds an event's text", async () => {
  const events = Array.from({ length: 7 }, (_, i) => event(`Event ${i + 1}`, { id: i + 1, detail: i === 0 ? "deploy output here" : null }));
  renderPanel(detail({}, { events }));
  fireEvent.click(await screen.findByLabelText("Timeline"));
  assert.ok(screen.getByText("Event 5"));
  assert.ok(!screen.queryByText("Event 6"));
  fireEvent.click(screen.getByLabelText("Show 2 earlier"));
  assert.ok(screen.getByText("Event 7"));
  assert.ok(!screen.queryByText("deploy output here"));
  fireEvent.click(screen.getByLabelText("Show output"));
  assert.ok(screen.getByText("deploy output here"));
});

test("Output on an event whose long text task.get left out fetches it when the row is opened", async () => {
  const fetched: number[] = [];
  const events = [event("Deployed", { id: 4, detail: null, longDetail: true })];
  renderPanel(detail({}, { events }), { rpc: [on(eventDetailRpc, ({ id }) => (fetched.push(id), { detail: "the whole deploy log" }))] });
  fireEvent.click(await screen.findByLabelText("Timeline"));
  assert.deepEqual(fetched, [], "nothing is fetched while the row is folded");
  fireEvent.click(screen.getByLabelText("Show output"));
  assert.ok(await screen.findByText("the whole deploy log"));
  assert.deepEqual(fetched, [4]);
});

test("the panel's bar has ‹ Tasks and More, no Needs you list, and the panel never fetches the board", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const { calls } = renderPanel(detail());
  await screen.findByText("Playlist import");
  assert.ok(screen.getByText("Tasks"));
  assert.ok(screen.getByLabelText("More"));
  assert.ok(!screen.queryByText(/^Needs you/));
  assert.ok(!calls.some((c) => c.method === "board.get"));
});

test("a script step's failed run shows its output in Your move, and Latest report doesn't repeat it", async () => {
  const tests = { id: "tests", name: "Tests", agent: false, script: { command: "npm test" } };
  const run: DeployRunView = { id: "dpl_1", kind: "script", state: "failed", command: "npm test", startedAt: "2026-10-01T10:00:00.000Z", finishedAt: "2026-10-01T10:01:00.000Z", exitCode: 1, reason: "Tests failed (exit 1)", outputTail: "ok 1\nFAIL board renders" };
  renderPanel(detail({ trackId: "custom", stepId: "tests", deploy: run, ball: needsMe("Tests failed (exit 1)", { message: "`npm test` failed (exit 1)\n\n```\nok 1\nFAIL board renders\n```" }) }), { rpc: [tracksWith(BACKLOG, tests, DONE)] });
  assert.ok(await screen.findByLabelText("Retry"));
  assert.equal(screen.getAllByText("FAIL board renders").length, 1);
  assert.ok(!screen.queryByText("Latest report"));
});

for (const [when, deploy] of [
  ["hasn't run", null],
  ["is running", { id: "dpl_1", kind: "script", state: "running", command: "npm test", startedAt: "2026-10-01T10:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: "" }],
] as const) {
  test(`a script step that ${when} still shows the earlier step's Latest report`, async () => {
    const tests = { id: "tests", name: "Tests", agent: false, script: { command: "npm test" } };
    renderPanel(detail({ trackId: "custom", stepId: "tests", deploy: deploy as DeployRunView | null, ball: needsMe("Build reported done", { message: "Built the importer" }) }), { rpc: [tracksWith(BACKLOG, tests, DONE)] });
    assert.ok(await screen.findByText("Latest report"));
    assert.ok(screen.queryByText("Built the importer"));
  });
}

// --- The Models section (FEAT-468) ---

const modelsRpc = (models: { all?: { provider: string; model?: string } } | null = null) =>
  on(taskModelsRpc, () => ({ models, uses: { define: { provider: "claude", model: "sonnet", mode: "auto" }, review: { error: "Paseo is offline" } } }));

const sessionModels = on(sessionModelsRpc, ({ provider }) => ({
  provider: provider ?? "claude",
  models: [
    { id: "sonnet", label: "Sonnet", thinking: [{ id: "medium", label: "MEDIUM" }], defaultThinkingId: "medium" },
    { id: "opus", label: "Opus", thinking: [{ id: "high", label: "HIGH" }], defaultThinkingId: "high" },
  ],
  defaultModelId: "sonnet",
  error: null,
}));
const pick = async (select: RegExp, item: string) => {
  fireEvent.click(await screen.findByLabelText(select));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
};

test("the Models section lists All steps and the track's agent steps in order; a row says what the step uses, and All steps saves", async () => {
  const { calls } = renderPanel(detail(), { rpc: [modelsRpc(), on(taskModelsSetRpc, () => ({ task: taskView() }))] });
  assert.ok(!calls.some((c) => c.method === "task.models"), "not fetched while closed");
  fireEvent.click(await screen.findByLabelText("Models"));
  assert.ok(await screen.findByText("claude/sonnet · auto"));
  assert.ok(screen.getByText("Couldn't tell what it uses: Paseo is offline"));
  const section = within(screen.getByTestId("task-models"));
  const text = (screen.getByTestId("task-models") as unknown as { textContent: string }).textContent;
  const at = ["All steps", "Define", "Plan", "Build", "Review", "QA"].map((l) => (section.getByText(l), text.indexOf(l)));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "in track order");
  assert.ok(!section.queryByText("Run tests"), "a script step gets no row");
  assert.equal(section.getAllByText("From track settings").length, 5);
  await pick(/^All steps provider/, "Claude");
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.models-set")));
  const set = calls.find((c) => c.method === "task.models-set")!;
  assert.deepEqual(set.input, { id: "tsk_1", step: null, settings: { provider: "claude" } });
});

test("a second edit to a Models row before the first save lands builds on the first", async () => {
  const modes = on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? "claude", modes: [{ id: "plan", label: "Plan" }], defaultModeId: "auto", staleDefaultModeId: null, error: null }));
  const { calls } = renderPanel(detail(), { rpc: [modelsRpc(), modes, on(taskModelsSetRpc, () => new Promise<never>(() => {}))] });
  fireEvent.click(await screen.findByLabelText("Models"));
  await pick(/^All steps provider/, "Claude");
  await pick(/^All steps mode:/, "Plan");
  await waitFor(() => assert.equal(calls.filter((c) => c.method === "task.models-set").length, 2));
  const second = calls.filter((c) => c.method === "task.models-set")[1]!;
  assert.deepEqual(second.input, { id: "tsk_1", step: null, settings: { provider: "claude", mode: "plan" } });
});

test("a step row that sets a provider but no model offers the efforts of the model it inherits", async () => {
  const models = on(taskModelsRpc, () => ({ models: { all: { provider: "claude", model: "opus" }, steps: { define: { provider: "claude" } } }, uses: { define: { provider: "claude", model: "opus" } } }));
  renderPanel(detail(), { rpc: [models, sessionModels] });
  fireEvent.click(await screen.findByLabelText("Models"));
  fireEvent.click(await screen.findByLabelText("Define settings"));
  assert.ok(screen.getByText("Own settings"));
  // Define takes opus from All steps: its menu shows that model and offers opus's efforts, not sonnet's.
  fireEvent.click(await screen.findByLabelText("Define model: Opus"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Opus" }));
  fireEvent.click(await screen.findByLabelText(/^Define effort/));
  assert.ok(await screen.findByRole("menuitem", { name: "HIGH" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "MEDIUM" }));
});

test("a step without settings of its own changes one field of what it inherits, and Reset clears its own", async () => {
  let steps: Record<string, { provider: string; model?: string }> = {};
  const models = on(taskModelsRpc, () => ({ models: { all: { provider: "claude" }, steps }, uses: { define: { provider: "claude", model: "sonnet" } } }));
  const { calls } = renderPanel(detail(), { rpc: [models, sessionModels, on(taskModelsSetRpc, ({ settings }) => ((steps = settings ? { define: settings as { provider: string } } : {}), { task: taskView() }))] });
  fireEvent.click(await screen.findByLabelText("Models"));
  fireEvent.click(await screen.findByLabelText("Define settings"));
  assert.ok(screen.getByText("Change a field to give Define its own settings."));
  // No provider picked on the step: the model menu still lists the inherited provider's models, and the pick carries that provider.
  await pick(/^Define model: Sonnet/, "Opus");
  const sets = () => calls.filter((c) => c.method === "task.models-set").map((c) => c.input);
  await waitFor(() => assert.deepEqual(sets(), [{ id: "tsk_1", step: "define", settings: { provider: "claude", model: "opus" } }]));
  fireEvent.click(await screen.findByLabelText("Reset Define to All steps"));
  await waitFor(() => assert.deepEqual(sets()[1], { id: "tsk_1", step: "define", settings: null }));
});

test("the Models section shows no editor until the task's models have loaded, nor when they fail to load", async () => {
  renderPanel(detail(), { rpc: [on(taskModelsRpc, () => new Promise<never>(() => {}))] });
  fireEvent.click(await screen.findByLabelText("Models"));
  assert.ok(await within(screen.getByTestId("task-models")).findByText("Loading…"));
  assert.ok(!screen.queryByLabelText(/^All steps provider/), "nothing to pick that would overwrite the saved settings");
});

test("a Models section whose models fail to load shows the error and no editor", async () => {
  renderPanel(detail(), { rpc: [on(taskModelsRpc, () => Promise.reject(new Error("Paseo is offline")))] });
  fireEvent.click(await screen.findByLabelText("Models"));
  assert.ok(await screen.findByText(/Paseo is offline/));
  assert.ok(!screen.queryByLabelText(/^All steps provider/));
});

test("the Models section is read-only on a Done task", async () => {
  const { calls } = renderPanel(detail({ stepId: DONE.id }), { rpc: [modelsRpc({ all: { provider: "claude", model: "opus" } })] });
  fireEvent.click(await screen.findByLabelText("Models"));
  fireEvent.click(await screen.findByLabelText(/^All steps provider/));
  fireEvent.click(await screen.findByLabelText("Define settings"));
  assert.ok(!screen.queryByRole("menuitem"));
  assert.ok(!screen.queryByLabelText(/^Reset/));
  assert.ok(!calls.some((c) => c.method === "task.models-set"));
});

// Cleanup archived the workspace on screen (FEAT-477): the panel unmounts, then sends you to the board.
const unbound = (stepId: string, summary: string) => detail({ workspaceId: null, stepId }, { events: [event(summary, { kind: "cleanup" })] });
/** The app's route, as Paseo would show it. The test page starts on about:blank, which has no path to change. */
const setUrl = (path: string) => (globalThis as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(path === "about:blank" ? path : `http://localhost${path}`);
const atDone = (workspaceId: string) => detail({ workspaceId, stepId: "done" });

/** The panel on its workspace's page, then archived: `answers` are what `task.get` says after the unmount, the last one repeated. */
async function archiveUnder(t: { after(fn: () => void): void }, workspaceId: string, answers: (Detail | (() => Detail))[], path = `/h/srv/workspace/${workspaceId}`) {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  t.after(() => setUrl("about:blank"));
  setUrl(path);
  let gone = false;
  const after = [...answers];
  const answer = (a: Detail | (() => Detail)) => (typeof a === "function" ? a() : a);
  const view = renderWithClient(<TaskPanel {...PROPS} workspaceId={workspaceId} />, {
    rpc: [on(taskByWorkspaceRpc, () => ({ taskId: "tsk_1" })), on(taskGetRpc, ({ id }) => (id !== "tsk_1" ? others(id) : !gone ? atDone(workspaceId) : answer(after.length > 1 ? after.shift()! : after[0]!)))],
  });
  await screen.findByText("Playlist import");
  const before = view.calls.length;
  gone = true;
  view.unmount();
  const polls = () => view.calls.slice(before).filter((c) => c.method === "task.get");
  return { fake, polls };
}

test("when Cleanup archives the workspace on screen at Done, the panel's unmount opens the board, with no task selected", async (t) => {
  const { fake } = await archiveUnder(t, "wks_cleaned", [unbound("done", "Workspace cleaned up")]);
  await waitFor(() => assert.deepEqual(fake.surfaces, ["board"]));
  assert.ok(fake.screens.length === 0 && fake.panels.length === 0);
});

test("a workspace archived in Paseo by hand doesn't move you", async (t) => {
  const { fake, polls } = await archiveUnder(t, "wks_by_hand", [unbound("done", "Workspace archived in Paseo")]);
  await waitFor(() => assert.ok(polls().length > 0));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fake.surfaces.length === 0);
});

test("a task not at Done doesn't move you when its panel goes", async (t) => {
  const { fake, polls } = await archiveUnder(t, "wks_build", [unbound("build", "Workspace cleaned up")]);
  await waitFor(() => assert.ok(polls().length > 0));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fake.surfaces.length === 0);
});

test("a workspace still bound when the panel goes is checked again, and the board opens once Cleanup records it", async (t) => {
  const { fake, polls } = await archiveUnder(t, "wks_late", [atDone("wks_late"), unbound("done", "Workspace cleaned up")]);
  await waitFor(() => assert.deepEqual(fake.surfaces, ["board"]), { timeout: 2000 });
  assert.ok(polls().length === 2);
});

test("a panel that goes while you're on another page asks nothing and moves nothing", async (t) => {
  const { fake, polls } = await archiveUnder(t, "wks_offscreen", [unbound("done", "Workspace cleaned up")], "/h/srv/plugin/multitrack/board");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(polls().length === 0);
  assert.ok(fake.surfaces.length === 0);
});

test("a panel whose page you leave while it asks the server moves nothing", async (t) => {
  const { fake, polls } = await archiveUnder(t, "wks_moved", [() => (setUrl("/h/srv/plugin/multitrack/board"), unbound("done", "Workspace cleaned up"))]);
  await waitFor(() => assert.ok(polls().length > 0));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fake.surfaces.length === 0);
});
