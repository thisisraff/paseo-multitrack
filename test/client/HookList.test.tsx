import { test } from "node:test";
import assert from "node:assert/strict";
import { setHost } from "../../client/host.ts";
import { HookList, hookColor } from "../../client/HookList.tsx";
import { Compact } from "../../client/ui.tsx";
import type { HookRow } from "../../shared/hook-rows.ts";
import type { DocFiles } from "../../client/markdown/Markdown.tsx";
import type { AttachmentView } from "../../shared/rpc.ts";
import { THEME } from "./fixtures.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { fireEvent, renderWithClient, screen } from "./render.tsx";

const hook = (over: Partial<HookRow> = {}): HookRow => ({ name: "QA", kind: "agent", state: "running", detail: null, agentId: "agent-7", current: false, earlier: [], ...over });
type Styled = { style: { backgroundColor: string } };

test("each hook is a row: its state's icon, the name, and the detail's first line, with no header and no session icon", () => {
  renderWithClient(<HookList hooks={[hook({ detail: "Recorded the import flow\nThe video is attached." }), hook({ name: "Seed", kind: "script", state: "skipped", detail: "Not started on this visit", agentId: null })]} theme={THEME} />);
  for (const header of ["Status", "Hook", "Result"]) assert.ok(!screen.queryByText(header), `no ${header} header`);
  assert.ok(screen.getByTestId("icon-LoaderCircle"));
  assert.ok(screen.getByText("QA"));
  assert.ok(screen.getByText("Recorded the import flow"));
  assert.ok(!screen.queryByText(/The video is attached/), "only the first line until the row is opened");
  assert.ok(screen.getByTestId("icon-Circle"));
  assert.ok(screen.getByText("Not started on this visit"));
  assert.ok(!screen.queryByLabelText("Open session"), "sessions open from the session rows only");
});

test("a hook row and its earlier runs announce whether they're open", () => {
  const earlier: HookRow["earlier"] = [{ agentId: null, state: "done", detail: "Passed", startedAt: new Date().toISOString() }];
  renderWithClient(<HookList hooks={[hook({ earlier })]} theme={THEME} />);
  assert.ok(screen.getByRole("button", { name: "QA: running", expanded: false }));
  fireEvent.click(screen.getByLabelText("QA: running"));
  assert.ok(screen.getByRole("button", { name: "QA: running", expanded: true }));
  assert.ok(screen.getByRole("button", { name: "Earlier runs (1)", expanded: false }));
  fireEvent.click(screen.getByLabelText("Earlier runs (1)"));
  assert.ok(screen.getByRole("button", { name: "Earlier runs (1)", expanded: true }));
});

test("a row without a detail shows its state", () => {
  renderWithClient(<HookList hooks={[hook({ state: "waiting", detail: null })]} theme={THEME} />);
  assert.ok(screen.getByText("waiting"));
});

test("an opened row's detail sits on its own tinted background", () => {
  renderWithClient(<HookList hooks={[hook({ detail: "Recording\nround 2" })]} theme={THEME} />);
  fireEvent.click(screen.getByLabelText("QA: running"));
  const detail = screen.getByTestId("hook-detail") as unknown as Styled;
  assert.ok(detail.style.backgroundColor === "rgba(17,17,17,1.00)" || detail.style.backgroundColor === "rgba(17, 17, 17, 1.00)", `surface1, got ${detail.style.backgroundColor}`);
});

// A hook's report renders as markdown, with its attachments (FEAT-84).

const video: AttachmentView = { name: "QA video, round 1.webm", size: 2_000_000, mime: "video/webm", createdAt: "2026-10-08T00:00:00Z" };
const files = (playVideo: boolean): DocFiles => ({ owner: { kind: "task", id: "tsk_1" }, list: [video], playVideo });
const REPORT = "Recorded it: [QA video, round 1.webm](attachment:QA%20video%2C%20round%201.webm)\n\n- Run `npm test` first";

test("an opened row renders its report as markdown, with the video playable where the platform can play it", () => {
  renderWithClient(<HookList hooks={[hook({ state: "done", detail: REPORT })]} theme={THEME} files={files(true)} />);
  fireEvent.click(screen.getByLabelText("QA: done"));
  assert.ok(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
  assert.ok(screen.getByText("npm test"), "inline code without its backticks");
  assert.ok(!screen.queryByText(/`/));
});

test("without video playback an opened report shows the video as a chip", () => {
  renderWithClient(<HookList hooks={[hook({ state: "done", detail: REPORT })]} theme={THEME} files={files(false)} />);
  fireEvent.click(screen.getByLabelText("QA: done"));
  assert.ok(!screen.queryByRole("button", { name: "Play QA video, round 1.webm" }));
  assert.ok(screen.getByTestId("icon-FileVideoCamera"));
});

test("the folded row shows the report's first line as plain text", () => {
  renderWithClient(<HookList hooks={[hook({ state: "done", detail: "Ran `npm test`: [QA video, round 1.webm](attachment:QA%20video%2C%20round%201.webm)\nmore" })]} theme={THEME} />);
  assert.ok(screen.getByText("Ran npm test: QA video, round 1.webm"));
  assert.ok(!screen.queryByText(/attachment:|`/));
});

test("an opened earlier run renders its report as markdown, and its line is plain text", () => {
  const earlier: HookRow["earlier"] = [{ agentId: null, state: "done", detail: "Ran `npm test`\n\n- all green", startedAt: daysAgo(3) }];
  renderWithClient(<HookList hooks={[hook({ earlier })]} theme={THEME} files={files(true)} />);
  fireEvent.click(screen.getByLabelText("QA: running"));
  fireEvent.click(screen.getByLabelText("Earlier runs (1)"));
  assert.ok(screen.getByText("Ran npm test"), "the run's line");
  fireEvent.click(screen.getByLabelText("Run started 3d ago: done"));
  assert.ok(screen.getByRole("button", { name: "Run started 3d ago: done", expanded: true }), "the opened run is announced as expanded");
  assert.ok(screen.getByText("all green"));
  assert.ok(screen.getByText("npm test"), "inline code in the opened run");
  assert.ok(!screen.queryByText(/`/));
});

test("each state has its colour: done green, running accent, failed red, needs you and held amber, the rest grey", () => {
  const { colors } = THEME;
  const expected: [HookRow["state"], string][] = [
    ["done", colors.statusSuccess],
    ["running", colors.accent],
    ["failed", colors.statusDanger],
    ["needs_you", colors.statusWarning],
    ["held", colors.statusWarning],
    ["waiting", colors.foregroundMuted],
    ["skipped", colors.foregroundMuted],
    ["stopped", colors.foregroundMuted],
  ];
  for (const [state, color] of expected) assert.equal(hookColor(state, THEME), color, state);
});

test("clicking a row opens it to the full detail and announces it expanded; clicking again closes it", () => {
  renderWithClient(<HookList hooks={[hook({ state: "done", detail: "Recorded the import flow\nThe video is attached." })]} theme={THEME} />);
  assert.ok(screen.getByRole("button", { name: "QA: done", expanded: false }));
  fireEvent.click(screen.getByLabelText("QA: done"));
  assert.ok(screen.getByText(/The video is attached/));
  assert.ok(screen.getByRole("button", { name: "QA: done", expanded: true }));
  fireEvent.click(screen.getByLabelText("QA: done"));
  assert.ok(!screen.queryByText(/The video is attached/));
});

test("on a compact layout a row keeps the hook and its result", () => {
  renderWithClient(
    <Compact.Provider value={true}>
      <HookList hooks={[hook({ detail: "Recording round 2" })]} theme={THEME} />
    </Compact.Provider>,
  );
  assert.ok(screen.getByText("QA"));
  assert.ok(screen.getByText("Recording round 2"));
});

test("a step without hooks shows nothing", () => {
  const { container } = renderWithClient(<HookList hooks={[]} theme={THEME} />);
  assert.ok((container as unknown as { childElementCount: number }).childElementCount === 0);
});

// Earlier runs of a hook: folded under its opened row.

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
const earlierRuns: HookRow["earlier"] = [
  { agentId: "round-2", state: "failed", detail: "Couldn't start the app\nport 4567 is taken", startedAt: daysAgo(2) },
  { agentId: null, state: "done", detail: "Round 1 video", startedAt: daysAgo(3) },
];

test("an opened row folds its earlier runs, newest first, each with its start, state and result", () => {
  renderWithClient(<HookList hooks={[hook({ earlier: earlierRuns })]} theme={THEME} />);
  fireEvent.click(screen.getByLabelText("QA: running"));
  assert.ok(!screen.queryByText("Started 2d ago"), "folded by default");
  fireEvent.click(screen.getByLabelText("Earlier runs (2)"));
  const runs = screen.getAllByLabelText(/^Run started/);
  assert.ok(runs[0] === screen.getByLabelText("Run started 2d ago: failed") && runs[1] === screen.getByLabelText("Run started 3d ago: done"), "newest first");
  assert.ok(screen.getByTestId("icon-CircleX"));
  assert.ok(screen.getByText("Couldn't start the app"));
  assert.ok(!screen.queryByText(/port 4567 is taken/));
  assert.ok(screen.getByText("Round 1 video"));
  assert.ok(!screen.queryByLabelText("Open session"));
  fireEvent.click(screen.getByLabelText("Run started 2d ago: failed"));
  assert.ok(screen.getByText(/port 4567 is taken/), "a run opens its full result in place");
  const detail = screen.getAllByTestId("hook-detail").at(-1) as unknown as Styled;
  assert.ok(detail.style.backgroundColor.startsWith("rgba(17"), `an earlier run's result is tinted too, got ${detail.style.backgroundColor}`);
});

test("a hook without earlier runs has no Earlier runs line", () => {
  renderWithClient(<HookList hooks={[hook()]} theme={THEME} />);
  fireEvent.click(screen.getByLabelText("QA: running"));
  assert.ok(!screen.queryByText(/Earlier runs/));
});

// Done's buttons are in Your move, not the hook list (decision 60).

const snapshotRow = hook({ name: "Snapshot", kind: "builtin", state: "done", agentId: null });

test("a failed row starts open, and Done's current action holds no buttons", () => {
  renderWithClient(<HookList hooks={[snapshotRow, hook({ name: "Changelog", kind: "script", state: "failed", detail: "exit 3\nnpm ERR! missing script", agentId: null, current: true })]} theme={THEME} />);
  assert.ok(screen.getByTestId("hook-detail"), "its detail shows without a click");
  for (const label of ["Retry", "Retry wrap-up", "Skip", "Skip this step", "Clean up anyway", "Run remaining actions"]) assert.ok(!screen.queryByLabelText(label), label);
});

test("rows and earlier runs have no Open session icon", () => {
  const earlier = [{ state: "failed" as const, detail: "first try", agentId: "agent-1", startedAt: "2026-10-01T10:00:00.000Z" }];
  renderWithClient(<HookList hooks={[hook({ state: "done", earlier })]} theme={THEME} />);
  fireEvent.click(screen.getByLabelText("QA: done"));
  fireEvent.click(screen.getByLabelText("Earlier runs (1)"));
  assert.ok(!screen.queryByLabelText("Open session"));
});

test("a QA hook skipped for want of a qa command links to the settings screen; the old wording doesn't", (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const old = hook({ name: "Old QA", state: "done", detail: "skipped: no QA setting for this project. Add one under QA recordings on Multitrack's settings screen." });
  renderWithClient(<HookList hooks={[hook({ state: "done", detail: "skipped: this project defines no qa command; add one to .paseo/multitrack.yaml" }), old, hook({ name: "Lint", state: "done", detail: "clean" })]} theme={THEME} />);
  const links = screen.getAllByText("Set up QA recording");
  assert.equal(links.length, 1, "only on the row that says so");
  fireEvent.click(links[0]!);
  assert.deepEqual(fake.settings, ["sessions"]);
});
