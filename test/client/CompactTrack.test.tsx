import { test } from "node:test";
import assert from "node:assert/strict";
import { CompactTrack } from "../../client/CompactTrack.tsx";
import { DONE_VISIBLE } from "../../client/TrackBoard.tsx";
import { Compact } from "../../client/ui.tsx";
import type { TaskView } from "../../shared/rpc.ts";
import { type Track } from "../../shared/tracks.ts";
import { THEME, doneTask, taskView } from "./fixtures.ts";
import { fireEvent, renderWithClient, screen, within } from "./render.tsx";
import { builtinTracks } from "../fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
// Folds outlive the board (they're module state), so each test gets a track of its own.
let n = 0;
const freshTrack = (): Track => ({ ...feature, id: `feature-${++n}` });

const tasks = (track: Track): TaskView[] => [
  taskView({ id: "tsk_b", title: "Parked idea", trackId: track.id, stepId: "backlog" }),
  taskView({
    id: "tsk_1",
    title: "Build the sheet",
    trackId: track.id,
    stepId: "build",
    projectName: "tracker",
    ball: { state: "working", reason: "Agent working", since: null, message: null, questions: [], replyTo: null },
  }),
  taskView({ id: "tsk_d", title: "Shipped thing", trackId: track.id, stepId: "done", ball: { state: "done", reason: "Done", since: null, message: null, questions: [], replyTo: null } }),
];

function compact(track: Track, opts: { showProject?: boolean; revealAll?: boolean; tasks?: TaskView[] } = {}) {
  const opened: string[] = [];
  const moved: string[] = [];
  const { unmount } = renderWithClient(
    <CompactTrack
      track={track}
      tasks={opts.tasks ?? tasks(track)}
      theme={THEME}
      gutter={16}
      showProject={opts.showProject ?? false}
      revealAll={opts.revealAll}
      onOpen={(id) => opened.push(id)}
      onMove={(id) => moved.push(id)}
    />,
  );
  return { opened, moved, unmount };
}

test("steps with cards start open, Backlog and Done start folded with their counts, and runs of empty steps are one line", () => {
  compact(freshTrack());
  assert.ok(screen.queryByText("Build the sheet"));
  assert.ok(!screen.queryByText("Parked idea"));
  assert.ok(!screen.queryByText("Shipped thing"));
  assert.ok(screen.queryByLabelText("Backlog, 1 task"));
  assert.ok(screen.queryByLabelText("Done, 1 task"));
  // Define and Plan are empty, then Build has a card, then three more are empty.
  assert.ok(screen.queryByText("Define · Plan · empty"));
  assert.ok(screen.queryByText("Run tests · Review · QA · Tests & QA · Deploy · empty"));
  assert.ok(!screen.queryByLabelText(/^Define,/));
  assert.ok(screen.queryByText("1 working", { exact: false }));
});

test("tapping a step's header folds or unfolds it", () => {
  compact(freshTrack());
  assert.ok(screen.getByRole("button", { name: "Backlog, 1 task", expanded: false }));
  fireEvent.click(screen.getByLabelText("Backlog, 1 task"));
  assert.ok(screen.queryByText("Parked idea"));
  assert.ok(screen.getByRole("button", { name: "Backlog, 1 task", expanded: true }));
  fireEvent.click(screen.getByLabelText("Build, 1 task"));
  assert.ok(!screen.queryByText("Build the sheet"));
  assert.ok(screen.getByRole("button", { name: "Build, 1 task", expanded: false }));
});

test("a fold survives the board being left and shown again", () => {
  const track = freshTrack();
  const first = compact(track);
  fireEvent.click(screen.getByLabelText("Build, 1 task"));
  // On a phone the board unmounts while a task is open.
  first.unmount();
  compact(track);
  assert.ok(!screen.queryByText("Build the sheet"));
});

test("a row shows the reason, the project only when asked, and opens the task on tap", () => {
  const { opened } = compact(freshTrack(), { showProject: true });
  assert.ok(screen.queryByText("FEAT-1 · Agent working"));
  assert.ok(screen.queryByText("· tracker"));
  fireEvent.click(screen.getByLabelText("Build the sheet, Agent working"));
  assert.deepEqual(opened, ["tsk_1"]);
});

test("without several projects the row leaves the project out", () => {
  compact(freshTrack());
  assert.ok(screen.queryByText("FEAT-1 · Agent working"));
});

test("a row's ⋯ opens the Move sheet, not the task", () => {
  const { opened, moved } = compact(freshTrack());
  fireEvent.click(screen.getByLabelText("Move Build the sheet"));
  assert.deepEqual(moved, ["tsk_1"]);
  assert.deepEqual(opened, []);
});

test("an archived row offers no Move and isn't counted", () => {
  const track = freshTrack();
  const { moved } = compact(track, { tasks: [...tasks(track), taskView({ id: "tsk_a", title: "Old spike", trackId: track.id, stepId: "build", archivedAt: "2026-10-02T10:00:00.000Z" })] });
  assert.ok(!screen.queryByLabelText("Move Old spike"));
  assert.ok(screen.queryByLabelText("Build, 1 task"));
  assert.ok(screen.queryByText("3"), "the track's count leaves the archived task out");
  assert.deepEqual(moved, []);
});

test("a row's ⋯ is not a button inside the row's button", () => {
  compact(freshTrack());
  assert.ok(!within(screen.getByLabelText("Build the sheet, Agent working")).queryByLabelText("Move Build the sheet"));
});

test("a row's status line starts with the task key", () => {
  const track = freshTrack();
  renderWithClient(
    <CompactTrack
      track={track}
      tasks={[taskView({ key: "FEAT-7", title: "Build the sheet", trackId: track.id, stepId: "build", ball: { state: "working", reason: "Agent working", since: null, message: null, questions: [], replyTo: null } })]}
      theme={THEME}
      gutter={16}
      showProject={false}
      onOpen={() => {}}
      onMove={() => {}}
    />,
  );
  assert.ok(screen.queryByText("FEAT-7 · Agent working"));
});

test("a task in a step its track no longer has shows in a muted Unknown step after Done", () => {
  const track = freshTrack();
  renderWithClient(
    <CompactTrack
      track={track}
      tasks={[taskView({ id: "tsk_s", title: "Stranded one", trackId: track.id, stepId: "polish" })]}
      theme={THEME}
      gutter={16}
      showProject={false}
      onOpen={() => {}}
      onMove={() => {}}
    />,
  );
  assert.ok(screen.queryByLabelText("Unknown step: polish, 1 task"));
  assert.ok(screen.queryByText("Stranded one"));
});

const shipped = (track: Track, count: number): TaskView[] =>
  Array.from({ length: count }, (_, i) =>
    taskView({
      id: `tsk_s${i}`,
      title: `Shipped ${i}`,
      trackId: track.id,
      stepId: "done",
      updatedAt: `2026-10-0${i + 1}T10:00:00.000Z`,
      ball: { state: "done", reason: "Done", since: null, message: null, questions: [], replyTo: null },
    }),
  );

test("revealing everything opens every step with cards, Done past its newest few, and the headers don't fold", () => {
  const track = freshTrack();
  compact(track, { revealAll: true, tasks: [...tasks(track), ...shipped(track, DONE_VISIBLE + 2)] });
  assert.ok(screen.queryByText("Parked idea"));
  assert.ok(screen.queryByText("Build the sheet"));
  for (let i = 0; i < DONE_VISIBLE + 2; i++) assert.ok(screen.queryByText(`Shipped ${i}`));
  assert.ok(!screen.queryByText(/^Show \d+ more$/));
  assert.ok(!screen.queryByRole("button", { name: "Backlog, 1 task" }));
});

test("revealing everything leaves your folds as they were", () => {
  const track = freshTrack();
  const first = compact(track);
  fireEvent.click(screen.getByLabelText("Build, 1 task"));
  first.unmount();
  const revealed = compact(track, { revealAll: true });
  assert.ok(screen.queryByText("Build the sheet"));
  revealed.unmount();
  compact(track);
  assert.ok(!screen.queryByText("Build the sheet"));
  assert.ok(!screen.queryByText("Parked idea"));
});

test("a step's gate shows as a pill", () => {
  const track = freshTrack();
  compact(track, {
    tasks: [
      taskView({ id: "tsk_p", title: "Planned", trackId: track.id, stepId: "plan" }),
      taskView({ id: "tsk_t", title: "Testing", trackId: track.id, stepId: "test" }),
    ],
  });
  assert.ok(screen.getByText("Approval"));
  assert.ok(screen.getByText("You"));
  assert.ok(screen.getByText("Backlog · Define · empty"), "Backlog joins a run when it's empty");
});

test("on a phone a step's header is a 44 px target; beside a desktop pane it's smaller", () => {
  const track = freshTrack();
  const height = () => parseInt((screen.getByLabelText("Build, 1 task") as unknown as { style: { minHeight: string } }).style.minHeight);
  const desk = compact(track);
  assert.ok(height() < 44);
  desk.unmount();
  renderWithClient(
    <Compact.Provider value={true}>
      <CompactTrack track={track} tasks={tasks(track)} theme={THEME} gutter={16} showProject={false} onOpen={() => {}} onMove={() => {}} />
    </Compact.Provider>,
  );
  assert.ok(height() >= 44);
});

test("a row says how many suggested follow-ups are open", () => {
  const track = freshTrack();
  const row = (suggestedCount: number) =>
    renderWithClient(
      <CompactTrack
        track={track}
        tasks={[taskView({ key: "FEAT-7", title: "Build the sheet", trackId: track.id, stepId: "build", suggestedCount, ball: { state: "working", reason: "Agent working", since: null, message: null, questions: [], replyTo: null } })]}
        theme={THEME}
        gutter={16}
        showProject={false}
        onOpen={() => {}}
        onMove={() => {}}
      />,
    );
  const { unmount } = row(2);
  assert.ok(screen.queryByText("FEAT-7 · Agent working · 2 suggested"));
  unmount();
  row(0);
  assert.ok(screen.queryByText("FEAT-7 · Agent working"));
});

test("a row whose wrap-up failed draws the warning icon, not a ⚠ in its reason", () => {
  const track = freshTrack();
  compact(track, { revealAll: true, tasks: [doneTask({ state: "failed", name: "Retro" }, { trackId: track.id })] });
  assert.ok(screen.getByText(/Retro failed/));
  assert.ok(!screen.queryByText(/⚠/));
  assert.ok(screen.getByTestId("icon-TriangleAlert"));
});
