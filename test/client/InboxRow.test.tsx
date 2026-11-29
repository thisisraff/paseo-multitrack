import { test } from "node:test";
import assert from "node:assert/strict";
import { useBoard } from "../../client/hooks.ts";
import { InboxRow, inboxPreview } from "../../client/InboxRow.tsx";
import { deriveBall } from "../../shared/ball.ts";
import { PermissionMove } from "../../client/RequestAnswer.tsx";
import { Compact } from "../../client/ui.tsx";
import { boardGetRpc, taskApproveRpc, taskDoneActionsRpc, taskRespondPermissionRpc, type TaskView } from "../../shared/rpc.ts";
import { THEME, board, doneTask, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor, type RpcFake } from "./render.tsx";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";

// react-native-web writes THEME's colours as rgba.
const ACCENT = "rgba(0, 0, 255, 1.00)";
const SURFACE2 = "rgba(34, 34, 34, 1.00)";
type Styled = { style: { backgroundColor: string; width: string; height: string } };
const fill = (label: string) => (screen.getByLabelText(label) as unknown as Styled).style.backgroundColor;
const isAccent = (color: string) => color === ACCENT;

const question = (replyTo: "message" | null): TaskView["ball"] => ({
  state: "needs_me",
  reason: "Agent asked a question",
  since: "2026-10-01T10:00:00.000Z",
  message: "Some intro",
  questions: [
    { text: "Should failing checks put the task in **Needs you**?", recommended: null, options: [] },
    { text: "Which checks count?", recommended: null, options: [] },
  ],
  replyTo,
});

const waiting = (overrides: Partial<TaskView> = {}) =>
  taskView({
    id: "tsk_7",
    key: "FEAT-7",
    title: "Ship the board",
    stepId: "build",
    workspaceId: "wks_7",
    currentAgentId: "agt_7",
    ball: { state: "needs_me", reason: "Agent finished, your turn", since: null, message: "Implemented the **retry**.\nSecond line.", questions: [], replyTo: null },
    ...overrides,
  });

function row(task: TaskView, opts: { open?: boolean; compact?: boolean; session?: boolean; workspace?: boolean; rpc?: RpcFake[]; showProject?: boolean; park?: boolean; stacked?: boolean } = {}) {
  const events: string[] = [];
  function OnBoard() {
    useBoard();
    return (
      <Compact.Provider value={opts.compact ?? false}>
        <InboxRow
          task={task}
          theme={THEME}
          open={opts.open ?? false}
          onOpen={() => events.push("open")}
          onAnswer={() => events.push("answer")}
          onOpenSession={opts.session === false ? undefined : () => events.push("session")}
          onOpenWorkspace={opts.workspace ? () => events.push("workspace") : undefined}
          onTogglePark={opts.park ? (t) => events.push(t.parked ? "unpark" : "park") : undefined}
          showProject={opts.showProject}
          stacked={opts.stacked}
        />
      </Compact.Provider>
    );
  }
  const result = renderWithClient(<OnBoard />, {
    rpc: [on(boardGetRpc, () => board([task])), on(taskApproveRpc, () => ({ task })), on(taskDoneActionsRpc, () => ({ task })), ...(opts.rpc ?? [])],
  });
  return { ...result, events };
}

test("a row shows the reason label, the title, the key, where the task is and the message's first line", async () => {
  row(waiting());
  assert.ok(screen.getByText("Ship the board"));
  assert.ok(screen.getByText("FEAT-7"));
  assert.ok(await screen.findByText("Your turn"));
  assert.ok(screen.getByText("Feature › Build · Implemented the retry."));
});

test("with several projects on the board, a row names its project after where the task is", async () => {
  row(waiting({ projectName: "tunebox" }), { showProject: true });
  assert.ok(await screen.findByText("Feature › Build · tunebox · Implemented the retry."));
});

test("a row waiting on questions previews the first one with how many more", async () => {
  row(waiting({ stepId: "define", ball: question("message") }));
  assert.ok(await screen.findByText("Feature › Define · Should failing checks put the task in Needs you? (+1)"));
  assert.ok(screen.getByText("Question"));
});

test("an approval offers Approve, filled, and Review; Approve calls task.approve", async () => {
  const task = waiting({ stepId: "plan", gate: "approval", ball: { state: "needs_me", reason: "Plan ready for approval", since: null, message: null, questions: [], replyTo: null } });
  const { calls, events } = row(task);
  assert.ok(await screen.findByText("Approval"));
  assert.ok(isAccent(fill("Approve")));
  fireEvent.click(screen.getByLabelText("Review"));
  assert.deepEqual(events, ["open"]);
  fireEvent.click(screen.getByLabelText("Approve"));
  await waitFor(() => assert.deepEqual(calls.filter((c) => c.method === "task.approve").map((c) => c.input), [{ id: "tsk_7" }]));
});

test("a gated task whose agent waits on a question again gets Answer, not Approve", async () => {
  row(waiting({ stepId: "plan", gate: "approval", ball: question("message") }));
  assert.ok(await screen.findByLabelText("Answer"));
  assert.ok(!screen.queryByLabelText("Approve"));
});

test("questions the tracker can answer get Answer, filled; others keep Open session", async () => {
  const answerable = row(waiting({ stepId: "define", ball: question("message") }));
  fireEvent.click(await screen.findByLabelText("Answer"));
  assert.deepEqual(answerable.events, ["answer"]);
  assert.ok(isAccent(fill("Answer")));
  assert.ok(screen.getByLabelText("Open the session for Ship the board"), "the Open session icon beside it");
  answerable.unmount();

  row(waiting({ stepId: "define", ball: question(null) }));
  await screen.findByText("Question");
  assert.ok(!screen.queryByLabelText("Answer"));
  assert.ok(isAccent(fill("Open session")));
});

test("Tests & QA and other human steps get Review, filled, and the Open session icon", async () => {
  const { events } = row(waiting({ stepId: "test", ball: { state: "needs_me", reason: "Ready for you: Tests & QA", since: null, message: null, questions: [], replyTo: null } }));
  assert.ok(await screen.findByText("Tests & QA"));
  assert.ok(isAccent(fill("Review")));
  fireEvent.click(screen.getByLabelText("Open the session for Ship the board"));
  assert.deepEqual(events, ["session"]);
});

test("a finished agent step opens its session, filled; without a session it's Review", async () => {
  const withSession = row(waiting());
  await screen.findByText("Your turn");
  assert.ok(isAccent(fill("Open session")));
  fireEvent.click(screen.getByLabelText("Open session"));
  assert.deepEqual(withSession.events, ["session"]);
  withSession.unmount();
  row(waiting(), { session: false });
  await screen.findByText("Your turn");
  assert.ok(isAccent(fill("Review")));
  assert.ok(!screen.queryByLabelText("Open session"));
});

test("pressing the row opens the task", () => {
  const { events } = row(waiting());
  fireEvent.click(screen.getByLabelText("Ship the board, Agent finished, your turn"));
  assert.deepEqual(events, ["open"]);
});

test("the open task's row is highlighted", () => {
  const rowFill = () => (screen.getByTestId("inbox-row-tsk_7") as unknown as Styled).style.backgroundColor;
  const closed = row(waiting());
  assert.ok(rowFill() !== SURFACE2);
  closed.unmount();
  row(waiting(), { open: true });
  assert.equal(rowFill(), SURFACE2);
});

test("a held cleanup's row offers Open workspace, Clean up anyway and Skip", async () => {
  const task = doneTask({ state: "held", detail: "3 uncommitted files" });
  const { calls, events } = row(task, { workspace: true });
  assert.ok(await screen.findByText("Cleanup"));
  fireEvent.click(screen.getByLabelText("Open workspace"));
  assert.deepEqual(events, ["workspace"]);
  fireEvent.click(screen.getByLabelText("Clean up anyway"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.done-actions")));
});

test("on a phone the row's Open session icon is a 44×40 target", async () => {
  row(waiting({ stepId: "test", ball: { state: "needs_me", reason: "Ready for you: Tests & QA", since: null, message: null, questions: [], replyTo: null } }), { compact: true });
  await screen.findAllByText(/Tests & QA/);
  const icon = (screen.getByLabelText("Open the session for Ship the board") as unknown as Styled).style;
  assert.equal(icon.width, "44px");
  assert.equal(icon.height, "40px");
});

const asking = (request?: NonNullable<TaskView["ball"]["request"]>): TaskView["ball"] => ({
  state: "needs_me",
  reason: "Agent needs permission",
  since: "2026-10-01T10:00:00.000Z",
  message: null,
  questions: [],
  replyTo: null,
  ...(request ? { request } : {}),
});
const bash = { requestId: "req_1", kind: "permission" as const, tool: "Bash", summary: "npm test", actions: [] };

test("a permission request previews its tool and summary, with Allow filled, Deny beside it and the Open session icon", async () => {
  row(waiting({ ball: asking(bash) }));
  assert.ok(await screen.findByText("Feature › Build"));
  assert.ok(screen.getByText("Bash · npm test"), "on its own line, where it can wrap");
  assert.ok(isAccent(fill("Allow")));
  assert.ok(!isAccent(fill("Deny")));
  assert.ok(screen.getByLabelText("Open the session for Ship the board"));
  assert.ok(!screen.queryByLabelText("Open session"));
});

test("a row shows a request on one line, each break marked, with its inner spacing kept", async () => {
  assert.equal(inboxPreview(waiting({ ball: asking({ ...bash, summary: "echo  ok\n  rm -rf ~" }) })), "Bash · echo  ok ⏎ rm -rf ~");
});

test("Your move shows a request's text as stored: its real lines and spacing, never markdown", async () => {
  const summary = "echo  **ok**\n  rm -rf `x`";
  renderWithClient(<PermissionMove task={waiting({ ball: asking({ ...bash, summary }) })} theme={THEME} />);
  // The default normalizer would squeeze the very spacing this checks.
  assert.ok(await screen.findByText(summary, { normalizer: (text) => text }));
});

const CUT_NOTE = "This request is too long for Multitrack to hold, so only its start is shown. To allow it, answer in the session.";

test("a cut request's Your move shows its start and the note, with Deny and no Allow", async () => {
  const task = waiting({ ball: asking({ ...bash, summary: "curl start", cut: true }) });
  const { calls } = renderWithClient(<PermissionMove task={task} theme={THEME} />, { rpc: [on(taskRespondPermissionRpc, () => ({ task }))] });
  assert.ok(await screen.findByText("curl start"));
  assert.ok(screen.getByText(CUT_NOTE));
  assert.ok(!screen.queryByLabelText("Allow"));
  fireEvent.click(screen.getByLabelText("Deny"));
  await waitFor(() => assert.deepEqual(calls.filter((c) => c.method === taskRespondPermissionRpc.name).map((c) => c.input), [{ id: "tsk_7", requestId: "req_1", choice: "deny" }]));
});

test("a cut request's Your move offers the provider's refusing choices only", async () => {
  const actions = [
    { id: "once", label: "Allow once", behavior: "allow" as const, variant: "primary" as const },
    { id: "no", label: "No", behavior: "deny" as const },
    { id: "never", label: "Never", behavior: "deny" as const, variant: "danger" as const },
  ];
  renderWithClient(<PermissionMove task={waiting({ ball: asking({ ...bash, cut: true, actions }) })} theme={THEME} />);
  assert.ok(await screen.findByLabelText("No"));
  assert.ok(screen.getByLabelText("Never"));
  assert.ok(!screen.queryByLabelText("Allow once"));
  assert.ok(!screen.queryByLabelText("Deny"));
});

test("an uncut request's Your move has no note about being cut", async () => {
  renderWithClient(<PermissionMove task={waiting({ ball: asking(bash) })} theme={THEME} />);
  assert.ok(await screen.findByLabelText("Allow"));
  assert.ok(!screen.queryByText(CUT_NOTE));
});

const longest = { ...bash, tool: null, summary: "x".repeat(300) };
const tooLong = { ...bash, tool: null, summary: "x".repeat(301) };
const isClipped = (text: string) => (screen.getByText(text) as unknown as { className: string }).className.includes("textOverflow");

test("a request of exactly 300 characters shows whole with one-click Allow, on every kind of row", async () => {
  for (const opts of [{}, { compact: true }, { stacked: true }]) {
    const { unmount } = row(waiting({ ball: asking(longest) }), opts);
    assert.ok(await screen.findByLabelText("Allow"));
    assert.ok(screen.getByLabelText("Deny"));
    assert.ok(!screen.queryByLabelText("Review request"));
    assert.ok(!isClipped(longest.summary));
    unmount();
  }
});

test("a request over 300 characters offers Review request and no answers, and its preview is clipped", async () => {
  for (const opts of [{}, { compact: true }]) {
    const { events, unmount } = row(waiting({ ball: asking(tooLong) }), opts);
    fireEvent.click(await screen.findByLabelText("Review request"));
    assert.deepEqual(events, ["answer"]);
    assert.ok(!screen.queryByLabelText("Allow"));
    assert.ok(!screen.queryByLabelText("Deny"));
    assert.ok(screen.getByLabelText("Open the session for Ship the board"));
    unmount();
  }
});

test("a long row offers none of the provider's choices", async () => {
  const actions = [{ id: "once", label: "Allow once", behavior: "allow" as const }, { id: "no", label: "No", behavior: "deny" as const }];
  row(waiting({ ball: asking({ ...tooLong, actions }) }));
  assert.ok(await screen.findByLabelText("Review request"));
  assert.ok(!screen.queryByLabelText("Allow once"));
  assert.ok(!screen.queryByLabelText("No"));
});

test("a cut request's row offers Review request, however short", async () => {
  row(waiting({ ball: asking({ ...bash, cut: true }) }));
  assert.ok(await screen.findByLabelText("Review request"));
  assert.ok(!screen.queryByLabelText("Allow"));
});

test("in the popover a long request has no answers and a clipped preview, and pressing the row opens the task", async () => {
  const { events } = row(waiting({ ball: asking(tooLong) }), { stacked: true });
  const text = await screen.findByText(tooLong.summary);
  assert.ok(isClipped(tooLong.summary));
  assert.ok(!screen.queryByLabelText("Allow"));
  assert.ok(!screen.queryByLabelText("Deny"));
  assert.ok(!screen.queryByLabelText("Review request"));
  fireEvent.click(text);
  assert.deepEqual(events, ["open"]);
});

test("Allow and Deny answer the shown request and say so, once", async () => {
  for (const [label, choice, toast] of [["Allow", "allow", "Allowed"], ["Deny", "deny", "Denied"]] as const) {
    resetToasts();
    const task = waiting({ ball: asking(bash) });
    const { calls, unmount } = row(task, { rpc: [on(taskRespondPermissionRpc, () => ({ task }))] });
    fireEvent.click(await screen.findByLabelText(label));
    await waitFor(() => assert.deepEqual(toasts, [toast]));
    // Until the refresh drops the answered request, a second press would only be refused as stale.
    fireEvent.click(screen.getByLabelText("Allow"));
    fireEvent.click(screen.getByLabelText("Deny"));
    assert.deepEqual(calls.filter((c) => c.method === "task.respond-permission").map((c) => c.input), [{ id: "tsk_7", requestId: "req_1", choice }]);
    unmount();
  }
});

test("a refused answer shows why on the row", async () => {
  resetToasts();
  row(waiting({ ball: asking(bash) }), {
    rpc: [
      on(taskRespondPermissionRpc, () => {
        throw new Error("This request was already answered or withdrawn.");
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Allow"));
  assert.ok(await screen.findByText("This request was already answered or withdrawn."));
  assert.deepEqual(toasts, []);
});

test("a permission wait recorded without its request keeps leading with Open session", async () => {
  row(waiting({ ball: asking() }));
  await screen.findByText("Feature › Build");
  assert.ok(isAccent(fill("Open session")));
  assert.ok(!screen.queryByLabelText("Allow"));
});

test("on a phone Allow takes the row's width, at the phone's button height", async () => {
  row(waiting({ ball: asking(bash) }), { compact: true });
  const allow = (await screen.findByLabelText("Allow")) as unknown as { style: { alignSelf: string; minHeight: string } };
  assert.equal(allow.style.alignSelf, "stretch");
  assert.equal(allow.style.minHeight, "48px");
});

test("a plan approval's row leads with Review plan, which opens the task at its answer, and offers no Approve", async () => {
  const plan = { requestId: "req_1", kind: "plan" as const, tool: "ExitPlanMode", summary: null, actions: [] };
  const { events } = row(waiting({ ball: { ...asking(plan), reason: "Agent wants plan approval", message: "1. Do it" } }));
  fireEvent.click(await screen.findByLabelText("Review plan"));
  assert.deepEqual(events, ["answer"]);
  assert.ok(isAccent(fill("Review plan")));
  assert.ok(!screen.queryByLabelText("Approve plan"));
  assert.ok(!screen.queryByLabelText("Allow"));
  assert.ok(screen.getByLabelText("Open the session for Ship the board"));
});

test("a request with the provider's own choices shows them in place of Allow and Deny: the primary filled, danger in red", async () => {
  resetToasts();
  const actions = [
    { id: "once", label: "Allow once", behavior: "allow" as const },
    { id: "session", label: "Allow for this session", behavior: "allow" as const, variant: "primary" as const },
    { id: "no", label: "Reject", behavior: "deny" as const, variant: "danger" as const },
  ];
  const task = waiting({ ball: asking({ ...bash, actions }) });
  const { calls } = row(task, { rpc: [on(taskRespondPermissionRpc, () => ({ task }))] });
  assert.ok(isAccent(fill(await screen.findByLabelText("Allow for this session").then(() => "Allow for this session"))));
  assert.ok(!isAccent(fill("Allow once")));
  const reject = (screen.getByText("Reject") as unknown as { style: { color: string } }).style.color;
  assert.equal(reject, "rgba(255, 0, 0, 1.00)", "a danger choice is destructive: danger text");
  assert.ok(!screen.queryByLabelText("Allow"));
  assert.ok(!screen.queryByLabelText("Deny"));
  fireEvent.click(screen.getByLabelText("Allow once"));
  await waitFor(() => assert.deepEqual(toasts, ["Response sent"]));
  assert.deepEqual(calls.filter((c) => c.method === "task.respond-permission").map((c) => c.input), [{ id: "tsk_7", requestId: "req_1", choice: { actionId: "once" } }]);
});

test("without a primary choice the first allowing one is filled", async () => {
  const actions = [
    { id: "no", label: "Reject", behavior: "deny" as const },
    { id: "yes", label: "Go ahead", behavior: "allow" as const },
  ];
  row(waiting({ ball: asking({ ...bash, actions }) }));
  assert.ok(isAccent(fill(await screen.findByLabelText("Go ahead").then(() => "Go ahead"))));
  assert.ok(!isAccent(fill("Reject")));
});

// --- parking ---

const buttonNames = () => screen.getAllByRole("button").map((b) => (b as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));

test("the Park button comes last in the row's actions, after the main button and the Open session icon", async () => {
  const approval = waiting({ stepId: "plan", gate: "approval", ball: { state: "needs_me", reason: "Plan ready for approval", since: null, message: null, questions: [], replyTo: null } });
  const first = row(approval, { park: true });
  assert.ok(await screen.findByText("Approval"));
  assert.deepEqual(buttonNames().slice(-4), ["Approve", "Review", "Open the session for Ship the board", "Park"]);
  first.unmount();

  const { events } = row(waiting(), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.deepEqual(buttonNames().slice(-2), ["Open session", "Park"]);
  fireEvent.click(screen.getByLabelText("Park"));
  assert.deepEqual(events, ["park"]);
});

test("Park shows the Zzz icon and Unpark the alarm clock", async () => {
  const first = row(waiting(), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.ok(screen.queryByTestId("icon-svg"));
  assert.ok(!screen.queryByTestId("icon-AlarmClock"));
  first.unmount();

  row(waiting({ parked: true }), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.ok(screen.queryByTestId("icon-AlarmClock"));
  assert.ok(!screen.queryByTestId("icon-svg"));
});

test("a parked row reads Unpark, highlighted, and is dimmed", async () => {
  const { events } = row(waiting({ parked: true }), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.ok(!screen.queryByLabelText("Park"));
  const unpark = screen.getByLabelText("Unpark") as unknown as { style: { borderColor: string } };
  assert.equal(unpark.style.borderColor, ACCENT);
  assert.equal((screen.getByTestId("inbox-row-tsk_7") as unknown as { style: { opacity: string } }).style.opacity, "0.6");
  fireEvent.click(screen.getByLabelText("Unpark"));
  assert.deepEqual(events, ["unpark"]);
});

test("without onTogglePark there is no Park button", async () => {
  row(waiting());
  assert.ok(await screen.findByText("Open session"));
  assert.ok(!screen.queryByLabelText("Park"));
});

test("on a phone the Park button is the same 44×40 target as the Open session icon", async () => {
  row(waiting({ stepId: "test", ball: { state: "needs_me", reason: "Ready for you: Tests & QA", since: null, message: null, questions: [], replyTo: null } }), { compact: true, park: true });
  await screen.findAllByText(/Tests & QA/);
  const icon = (screen.getByLabelText("Park") as unknown as Styled).style;
  assert.equal(icon.width, "44px");
  assert.equal(icon.height, "40px");
});

test("the Park button reads Park, or Unpark, on hover", async () => {
  const title = (label: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute("title");
  const first = row(waiting(), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.equal(title("Park"), "Park");
  first.unmount();
  row(waiting({ parked: true }), { park: true });
  assert.ok(await screen.findByText("Open session"));
  assert.equal(title("Unpark"), "Unpark");
});

test("in the popover, one-click Allow shows the tool and the whole summary it allows", async () => {
  row(waiting({ ball: asking({ ...bash, summary: "echo ok ⏎ rm -rf ~" }) }), { stacked: true });
  assert.ok(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(screen.getByText("Bash · echo ok ⏎ rm -rf ~"));
});

test("in the popover, only a permission request's row previews: a message there stays on the task", async () => {
  row(waiting(), { stacked: true });
  assert.ok(await screen.findByText("Your turn"));
  assert.ok(!screen.queryByText(/Implemented the retry/));
});

const refused = "This request was already answered or withdrawn.";
const refusing = [on(taskRespondPermissionRpc, (): never => { throw new Error(refused); })];

test("a refused answer's error goes when the next request replaces it on the row", async () => {
  const rowOf = (task: TaskView) => <InboxRow task={task} theme={THEME} open={false} onOpen={() => {}} onAnswer={() => {}} />;
  const { rerender } = renderWithClient(rowOf(waiting({ ball: asking(bash) })), { rpc: refusing });
  fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(await screen.findByText(refused));
  rerender(rowOf(waiting({ ball: asking({ ...bash, requestId: "req_2" }) })));
  assert.ok(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(!screen.queryByText(refused));
});

test("a refused answer's error goes when the next request replaces it in Your move", async () => {
  const { rerender } = renderWithClient(<PermissionMove task={waiting({ ball: asking(bash) })} theme={THEME} />, { rpc: refusing });
  fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(await screen.findByText(refused));
  rerender(<PermissionMove task={waiting({ ball: asking({ ...bash, requestId: "req_2" }) })} theme={THEME} />);
  assert.ok(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(!screen.queryByText(refused));
});

/** A Done action's agent, in needs_you, that you answered and that now asks again. */
const askingAgain = (request: NonNullable<TaskView["ball"]["request"]>) => doneTask({ state: "needs_you", detail: "the agent reported question", agentId: "agt_9" }, { currentAgentId: "agt_9", ball: asking(request) });
const plan = { requestId: "req_p", kind: "plan" as const, tool: "ExitPlanMode", summary: null, actions: [] };

test("a plan approval on a Done action in needs_you leads with Review plan, and Skip stays", async () => {
  const { events } = row(askingAgain(plan));
  fireEvent.click(await screen.findByRole("button", { name: "Review plan" }));
  assert.deepEqual(events, ["answer"]);
  assert.ok(screen.getByRole("button", { name: "Skip" }));
});

test("in the popover, a plan approval on a Done action in needs_you has no Review plan, since the row opens the task, and Skip stays", async () => {
  row(askingAgain(plan), { stacked: true });
  assert.ok(await screen.findByRole("button", { name: "Skip" }));
  assert.ok(!screen.queryByRole("button", { name: "Review plan" }));
});

for (const stacked of [false, true]) {
  test(`a permission wait on a Done action in needs_you has Allow, Deny and Skip${stacked ? ", in the popover too" : ""}`, async () => {
    const { calls } = row(askingAgain(bash), { stacked });
    assert.ok(await screen.findByRole("button", { name: "Allow" }));
    assert.ok(screen.getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => assert.ok(calls.some((c) => c.method === taskDoneActionsRpc.name && (c.input as { op: string }).op === "skip")));
  });
}

test("a long permission wait on a Done action in needs_you offers Review request with Skip beside it, and only Skip in the popover", async () => {
  const { unmount } = row(askingAgain(tooLong));
  assert.ok(await screen.findByRole("button", { name: "Review request" }));
  assert.ok(screen.getByRole("button", { name: "Skip" }));
  assert.ok(!screen.queryByRole("button", { name: "Allow" }));
  unmount();
  row(askingAgain(tooLong), { stacked: true });
  assert.ok(await screen.findByRole("button", { name: "Skip" }));
  assert.ok(!screen.queryByRole("button", { name: "Allow" }));
  assert.ok(!screen.queryByRole("button", { name: "Review request" }));
});

test("a permission wait outside Done has no Skip", async () => {
  row(waiting({ ball: asking(bash) }));
  assert.ok(await screen.findByRole("button", { name: "Allow" }));
  assert.ok(!screen.queryByRole("button", { name: "Skip" }));
});

test("the phone sheet's title has the phone board's 20 px line height", async () => {
  row(waiting(), { stacked: true, compact: true });
  assert.equal((screen.getByText("Ship the board") as unknown as { style: { lineHeight: string } }).style.lineHeight, "20px");
});

test("a failed script run's row previews its verdict, not the output's first line", () => {
  const ball = deriveBall({ stepId: "tests", stepName: "Tests", stepHasAgent: false, awaitingApproval: false, agents: [], deploy: { kind: "script", command: "npm test", state: "failed", startedAt: "t", finishedAt: "t", exitCode: 1, reason: "Tests failed (exit 1)", outputTail: "ok 2804 - board renders\nFAIL board renders" } });
  assert.equal(inboxPreview(waiting({ ball })), "npm test failed (exit 1)");
});
