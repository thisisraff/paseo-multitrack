import { test } from "node:test";
import { useState } from "react";
import assert from "node:assert/strict";
import { TrackGrid, gridSizes } from "../../client/TrackGrid.tsx";
import { DONE_VISIBLE } from "../../client/TrackBoard.tsx";
import type { TaskView } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { act, fireEvent, renderWithClient, screen } from "./render.tsx";
import { builtinTracks } from "../fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const done = (i: number) =>
  taskView({ id: `tsk_d${i}`, title: `Shipped ${i}`, stepId: "done", updatedAt: `2026-10-0${i}T10:00:00.000Z`, ball: { state: "done", reason: "Done", since: null, message: null, questions: [], replyTo: null } });

function grid(tasks: TaskView[], opts: { revealAll?: boolean } = {}) {
  const opened: string[] = [];
  const moved: string[] = [];
  // The board holds Done's fold; this stands in for it.
  function Grid() {
    const [doneOpen, setDoneOpen] = useState(false);
    return (
      <TrackGrid track={feature} tasks={tasks} theme={THEME} gutter={24} showProject={false} revealAll={opts.revealAll ?? false} openId={null} onOpen={(id) => opened.push(id)} onMove={(id) => moved.push(id)} doneOpen={doneOpen} onToggleDone={() => setDoneOpen(!doneOpen)} />
    );
  }
  renderWithClient(<Grid />);
  return { opened, moved };
}

test("each row marks the task's step in its track's pipeline", () => {
  grid([taskView({ title: "Build the sheet", stepId: "build" })]);
  // Feature: Backlog, Define, Plan, Build, Review, QA, Tests & QA, Deploy, Done.
  assert.ok(screen.queryByLabelText("Build, step 4 of 10"));
});

test("in-flight tasks come first, furthest along on top, then Backlog, then Done", () => {
  grid([
    taskView({ id: "tsk_b", title: "Parked idea", stepId: "backlog" }),
    done(1),
    taskView({ id: "tsk_1", title: "Early", stepId: "define" }),
    taskView({ id: "tsk_2", title: "Late", stepId: "review" }),
  ]);
  const titles = screen.getAllByText(/^(Late|Early|Parked idea|Shipped 1)$/).map((n) => (n as unknown as { textContent: string }).textContent);
  assert.deepEqual(titles, ["Late", "Early", "Parked idea", "Shipped 1"]);
});

test("Done shows its newest few until you ask for the rest", () => {
  const all = [1, 2, 3, 4, 5].map(done);
  grid(all);
  assert.equal(screen.queryAllByText(/^Shipped /).length, DONE_VISIBLE);
  assert.ok(screen.queryByText("Shipped 5"));
  assert.ok(!screen.queryByText("Shipped 1"));
  fireEvent.click(screen.getByText("Show 2 more"));
  assert.equal(screen.queryAllByText(/^Shipped /).length, 5);
});

test("a search shows every Done task, with no fold", () => {
  grid([1, 2, 3, 4, 5].map(done), { revealAll: true });
  assert.equal(screen.queryAllByText(/^Shipped /).length, 5);
  assert.ok(!screen.queryByText(/^Show \d more$/));
});

test("pressing a row opens the task and its ⋯ opens Move; an archived task has no ⋯", () => {
  const { opened, moved } = grid([
    taskView({ id: "tsk_1", title: "Build the sheet", stepId: "build" }),
    taskView({ id: "tsk_a", title: "Old spike", stepId: "build", archivedAt: "2026-10-02T10:00:00.000Z" }),
  ]);
  fireEvent.click(screen.getByText("Build the sheet"));
  fireEvent.click(screen.getByLabelText("Move Build the sheet"));
  assert.deepEqual(opened, ["tsk_1"]);
  assert.deepEqual(moved, ["tsk_1"]);
  assert.ok(!screen.queryByLabelText("Move Old spike"));
});

test("a running task's mark turns, and a waiting one's doesn't", () => {
  const working: TaskView["ball"] = { state: "working", reason: "Agent working", since: null, message: null, questions: [], replyTo: null };
  const document = () => (globalThis as unknown as { document: { querySelectorAll(s: string): { length: number } } }).document;
  // The mark's wrapper: rotated while it spins.
  const transform = () => (screen.getByLabelText("Build, step 4 of 10") as unknown as { firstChild: { style: { transform: string } } }).firstChild.style.transform;
  const render = (ball: TaskView["ball"]) =>
    renderWithClient(<TrackGrid track={feature} tasks={[taskView({ stepId: "build", ball })]} theme={THEME} gutter={24} showProject={false} revealAll={false} openId={null} onOpen={() => {}} onMove={() => {}} />);
  const running = render(working);
  assert.match(transform(), /rotate\(/);
  // The row's own mark, left of the title, turns too.
  assert.equal(screen.getAllByLabelText(/^Build, step/).length, 1);
  assert.ok(document().querySelectorAll("[style*='rotate(']").length >= 2, "both marks turn");
  running.unmount();
  render({ ...working, state: "idle", reason: "Waiting" });
  assert.doesNotMatch(transform() ?? "", /rotate\(/);
});

test("titles take what their longest line needs, up to 45% of the table, so the pipeline starts right after them", () => {
  // Wide, with 600 px titles: the cells reach their cap and the rest goes past the pipeline.
  assert.deepEqual(gridSizes(1960, 8, 36, 600), { title: 600, cell: 160, labels: true, wraps: false });
  // Very long titles stop at 45%; the pipeline keeps the rest.
  assert.deepEqual(gridSizes(1960, 8, 36, 1200), { title: 882, cell: 126, labels: true, wraps: false });
  // Not measured yet, or short: the minimum.
  assert.deepEqual(gridSizes(900, 8, 36, 0), { title: 260, cell: 71, labels: true, wraps: false });
  assert.deepEqual(gridSizes(900, 8, 36, 120), { title: 260, cell: 71, labels: true, wraps: false });
  // Narrow: cells shrink, then names move into the rows, then the cells wrap under the titles.
  assert.deepEqual(gridSizes(600, 8, 36, 500), { title: 270, cell: 32, labels: false, wraps: false });
  assert.deepEqual(gridSizes(360, 8, 44, 500), { title: 260, cell: 22, labels: false, wraps: true });
});

test("on a phone, where the cells can't sit beside the title, a row drops its pipeline and its meta line names the step", () => {
  const { container } = renderWithClient(
    <TrackGrid track={feature} tasks={[taskView({ key: "FEAT-3", title: "Build the sheet", stepId: "build" })]} theme={THEME} gutter={16} showProject={false} revealAll={false} openId={null} onOpen={() => {}} onMove={() => {}} />,
  );
  // happy-dom never lays out, so the table is told its width the way react-native-web would.
  const table = (container as unknown as { firstChild: { firstChild: { __reactLayoutHandler(e: object): void } } }).firstChild.firstChild;
  act(() => table.__reactLayoutHandler({ nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 400 } } }));
  assert.ok(!screen.queryByLabelText(/, step \d+ of \d+$/));
  assert.ok(screen.queryByText(/^FEAT-3 · Build · /));
});
