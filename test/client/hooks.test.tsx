import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { needsYou, queryKeys, useBoard, useDebouncedValue, useOpenTaskScreen, useRefreshAll, useTaskIdForWorkspace, useTaskSearch } from "../../client/hooks.ts";
import { boardGetRpc, boardSettledRpc, taskByWorkspaceRpc, taskMoveRpc, taskSearchRpc, type SettledQuery, type TaskView } from "../../shared/rpc.ts";
import { board, doneTask, polled, settledFor, taskView } from "./fixtures.ts";
import { useBoardCards } from "../../client/board-cards.ts";
import { setHost } from "../../client/host.ts";
import { liveSessions } from "../../client/live-sessions.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { useDropMove } from "../../client/TrackBoard.tsx";
import { act, daemonBoard, on, renderHookWithClient, waitFor } from "./render.tsx";

test("useBoard resolves to the tasks board.get returns", async () => {
  const task = taskView({ id: "tsk_1", title: "Fix the thing" });
  const { result, calls } = renderHookWithClient(() => useBoard(), { rpc: [on(boardGetRpc, () => board([task]))] });
  await waitFor(() => assert.ok(result.current.isSuccess));
  assert.deepEqual(result.current.data, board([task]));
  assert.deepEqual(calls, [{ method: "board.get", input: {} }]);
});

test("board cards carry no definition, even when board.get sends one", async () => {
  const task = taskView({ id: "tsk_1", description: "A long definition" });
  const { result } = renderHookWithClient(() => useBoard(), { rpc: [on(boardGetRpc, () => ({ tasks: [task], settled: [], settledVersion: "0:", prNotice: null, recipeErrors: [] }))] });
  await waitFor(() => assert.ok(result.current.isSuccess));
  assert.equal(result.current.data!.tasks.length, 1);
  assert.ok(!("description" in result.current.data!.tasks[0]!));
});

test("a board.get result that breaks the task schema fails the query, as it would in Paseo", async () => {
  const { result } = renderHookWithClient(() => useBoard(), { rpc: [on(boardGetRpc, () => ({ tasks: [{ id: 1 }] }) as never)] });
  await waitFor(() => assert.ok(result.current.isError));
  assert.equal(result.current.error?.name, "ZodError");
});

test("useTaskIdForWorkspace looks the workspace's task id up at once, then every 15 seconds", async () => {
  const { result, calls, client } = renderHookWithClient(() => useTaskIdForWorkspace("wks_1"), {
    rpc: [on(taskByWorkspaceRpc, () => ({ taskId: "tsk_1" }))],
  });
  await waitFor(() => assert.ok(result.current.isSuccess));
  assert.equal(result.current.data?.taskId, "tsk_1");
  assert.deepEqual(calls, [{ method: "task.by-workspace", input: { workspaceId: "wks_1" } }]);
  const query = client.getQueryCache().find({ queryKey: ["multitrack", "workspace", "wks_1"] })!;
  const intervals = query.observers.map((o) => o.options.refetchInterval);
  assert.deepEqual(intervals, [15_000]);
});

test("useRefreshAll invalidates the plugin's queries and leaves other queries alone", async () => {
  const { result, client } = renderHookWithClient(() => useRefreshAll());
  client.setQueryData(["multitrack", "board"], { tasks: [] });
  client.setQueryData(["multitrack", "task", "tsk_1"], {});
  client.setQueryData(["other"], 1);
  await result.current();
  assert.equal(client.getQueryState(["multitrack", "board"])?.isInvalidated, true);
  assert.equal(client.getQueryState(["multitrack", "task", "tsk_1"])?.isInvalidated, true);
  assert.equal(client.getQueryState(["other"])?.isInvalidated, false);
});

test("useRefreshAll also refreshes the live sessions, so the composer chips and sidebar badges follow the app's own actions", async () => {
  const live: string[] = [];
  const stop = liveSessions.start(fakeClientContext({ rpc: async (method) => (live.push(method), { sessions: [] }) }).client);
  const { result } = renderHookWithClient(() => useRefreshAll());
  await result.current();
  assert.deepEqual(live, ["sessions.live"]);
  stop();
});

test("needsYou keeps tasks that need you or failed, newest first, falling back to updatedAt", () => {
  const ball = (state: "needs_me" | "failed" | "working" | "idle" | "done" | "backlog", since: string | null) => ({ state, reason: state, since, message: null, questions: [], replyTo: null });
  const tasks = [
    taskView({ id: "late", ball: ball("needs_me", "2026-10-03T00:00:00.000Z") }),
    taskView({ id: "working", ball: ball("working", "2026-10-01T00:00:00.000Z") }),
    taskView({ id: "no-since", ball: ball("failed", null), updatedAt: "2026-10-02T00:00:00.000Z" }),
    taskView({ id: "idle", ball: ball("idle", "2026-10-01T00:00:00.000Z") }),
    taskView({ id: "early", ball: ball("failed", "2026-10-01T00:00:00.000Z") }),
    taskView({ id: "done", ball: ball("done", null) }),
    taskView({ id: "backlog", ball: ball("backlog", null) }),
  ];
  assert.deepEqual(needsYou(tasks).map((t) => t.id), ["late", "no-since", "early"]);
});

test("a Done task's held cleanup or waiting agent is under Needs you; a failed Done action isn't", () => {
  const held = doneTask({ state: "held", detail: "1 unpushed commit" }, { id: "held" });
  const waiting = doneTask({ state: "needs_you", kind: "agent", name: "Retro" }, { id: "waiting" });
  const failed = doneTask({ state: "failed", detail: "exit 2", name: "Changelog", kind: "command" }, { id: "failed" });
  assert.deepEqual(needsYou([held, waiting, failed]).map((t) => t.id).sort(), ["held", "waiting"]);
});

test("useDebouncedValue starts with its value and follows changes 150 ms after the last one", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const text = { value: "a" };
    const { result, rerender } = renderHookWithClient(() => useDebouncedValue(text.value, 150));
    assert.equal(result.current, "a");
    text.value = "ab";
    rerender();
    act(() => mock.timers.tick(100));
    text.value = "abc";
    rerender();
    act(() => mock.timers.tick(149));
    assert.equal(result.current, "a");
    act(() => mock.timers.tick(1));
    assert.equal(result.current, "abc");
  } finally {
    mock.timers.reset();
  }
});

test("useTaskSearch asks the daemon once typing pauses, and holds the last search until the next answer arrives", async () => {
  let release: (() => void) | null = null;
  let query = "";
  const type = (text: string) => {
    query = text;
    rerender();
  };
  const { result, calls, rerender } = renderHookWithClient(() => useTaskSearch(query), {
    rpc: [
      on(taskSearchRpc, (input) =>
        input.query === "deploy" ? { ids: ["tsk_1"], tasks: [] } : new Promise<{ ids: string[]; tasks: [] }>((resolve) => (release = () => resolve({ ids: ["tsk_2"], tasks: [] }))),
      ),
    ],
  });
  // A blank query isn't a search: nothing to ask, nothing shown as narrowed.
  assert.deepEqual({ ...result.current, ids: [...result.current.ids] }, { query: "", ids: [], cards: [], pending: false });
  type("dep");
  type("deploy");
  // The board keeps showing what it showed (everything) until the answer for "deploy" is in.
  assert.equal(result.current.query, "");
  assert.equal(result.current.pending, true);
  await waitFor(() => assert.equal(result.current.query, "deploy"));
  assert.ok(result.current.ids.has("tsk_1"));
  assert.equal(result.current.pending, false);
  // Only the query typing paused on was sent.
  assert.deepEqual(calls, [{ method: "task.search", input: { query: "deploy" } }]);
  type("fix");
  await waitFor(() => assert.ok(release));
  assert.equal(result.current.query, "deploy");
  assert.ok(result.current.ids.has("tsk_1"));
  assert.equal(result.current.pending, true);
  release!();
  await waitFor(() => assert.equal(result.current.query, "fix"));
  assert.ok(result.current.ids.has("tsk_2"));
  assert.ok(!result.current.ids.has("tsk_1"));
  assert.equal(result.current.pending, false);
  // Clearing doesn't wait: the board is whole again at once.
  type("");
  assert.deepEqual({ ...result.current, ids: [...result.current.ids] }, { query: "", ids: [], cards: [], pending: false });
});

test("useTaskSearch falls back to the board's own matches when the daemon search fails", async () => {
  let query = "";
  const { result, rerender } = renderHookWithClient(() => useTaskSearch(query), {
    rpc: [on(taskSearchRpc, () => Promise.reject(new Error("daemon away")))],
  });
  query = "deploy";
  rerender();
  await waitFor(() => assert.equal(result.current.query, "deploy"));
  assert.equal(result.current.ids.size, 0);
  assert.equal(result.current.pending, false);
});

test("useTaskSearch keeps the daemon's last matches when a later refetch of the same search fails", async () => {
  let query = "";
  let fail = false;
  const { result, rerender, client } = renderHookWithClient(() => useTaskSearch(query), {
    rpc: [on(taskSearchRpc, () => (fail ? Promise.reject(new Error("daemon away")) : { ids: ["tsk_1"], tasks: [] }))],
  });
  query = "deploy";
  rerender();
  await waitFor(() => assert.ok(result.current.ids.has("tsk_1")));
  fail = true;
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "search"] }));
  await waitFor(() => assert.ok(client.getQueryState(["multitrack", "search", "deploy"])?.status === "error"));
  assert.ok(result.current.ids.has("tsk_1"));
  assert.equal(result.current.pending, false);
});

// --- useBoardCards: the poll's live cards, and the settled ones fetched when shown ---

const DONE_BALL: TaskView["ball"] = { state: "done", reason: "Done", since: null, message: null, questions: [], replyTo: null };
const shipped = (id: string, extra: Partial<TaskView> = {}) => taskView({ id, title: `Shipped ${id}`, stepId: "done", ball: DONE_BALL, ...extra });
const NO_TRACKS: ReadonlySet<string> = new Set();
const ids = (cards: readonly { id: string }[]) => cards.map((t) => t.id).sort();

test("useBoardCards merges the poll's cards with the settled ones, the poll's winning for the same task", async () => {
  const live = taskView({ id: "tsk_1", title: "Fresh title", stepId: "build" });
  const { result } = renderHookWithClient(() => useBoardCards({ showDone: true, showArchived: false, doneOpen: NO_TRACKS }), {
    rpc: [on(boardGetRpc, () => board([live], { settledVersion: "1:a" })), on(boardSettledRpc, () => ({ tasks: [{ ...settledFor([shipped("tsk_1", { title: "Stale title" })], { kind: "done" }).tasks[0]! }, ...settledFor([shipped("tsk_2")], { kind: "done" }).tasks] }))],
  });
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1", "tsk_2"]));
  assert.equal(result.current.cards.find((t) => t.id === "tsk_1")?.title, "Fresh title");
});

test("useBoardCards reports a settled fetch that fails, where the board shows the poll's error", async () => {
  const { result } = renderHookWithClient(() => useBoardCards({ showDone: true, showArchived: false, doneOpen: NO_TRACKS }), {
    rpc: [on(boardGetRpc, () => polled([taskView({ id: "tsk_1" })])), on(boardSettledRpc, () => Promise.reject(new Error("database locked")))],
  });
  await waitFor(() => assert.equal((result.current.error as Error | null)?.message, "database locked"));
});

test("useBoardCards fetches no settled cards while Show done and Show archived are off", async () => {
  const { result, calls } = renderHookWithClient(() => useBoardCards({ showDone: false, showArchived: false, doneOpen: NO_TRACKS }), {
    rpc: [on(boardGetRpc, () => polled([taskView({ id: "tsk_1" }), shipped("tsk_2")])), on(boardSettledRpc, () => ({ tasks: [] }))],
  });
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1"]));
  assert.ok(!calls.some((c) => c.method === "board.settled"));
});

test("useBoardCards fetches the newest Done, a track's every Done, and the archived cards, each once per settled version", async () => {
  let all = [taskView({ id: "tsk_1" }), shipped("tsk_2"), shipped("tsk_3", { archivedAt: "2026-10-02T10:00:00.000Z" })];
  let open: ReadonlySet<string> = new Set(["feature"]);
  const { result, calls, rerender, client } = renderHookWithClient(() => useBoardCards({ showDone: true, showArchived: true, doneOpen: open }), {
    rpc: [on(boardGetRpc, () => polled(all)), on(boardSettledRpc, (query) => settledFor(all, query))],
  });
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1", "tsk_2", "tsk_3"]));
  const asked = () => calls.filter((c) => c.method === "board.settled").map((c) => c.input as SettledQuery);
  assert.deepEqual(asked(), [{ kind: "done" }, { kind: "done", trackId: "feature" }, { kind: "archived" }]);
  // A poll with the same version asks for nothing more.
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "board"], exact: true }));
  assert.equal(asked().length, 3);
  // A new version (a task reached Done) asks again.
  all = [...all, shipped("tsk_4")];
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "board"], exact: true }));
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1", "tsk_2", "tsk_3", "tsk_4"]));
  assert.equal(asked().length, 6);
  // Show fewer drops the track's rest.
  open = NO_TRACKS;
  rerender();
  assert.equal(asked().length, 6);
});

test("useBoardCards carries a card the poll dropped into Done until the Done fetch has it", async () => {
  let all = [taskView({ id: "tsk_1", title: "Building it", stepId: "build" })];
  let answer: (() => void) | null = null;
  const { result, client } = renderHookWithClient(() => useBoardCards({ showDone: true, showArchived: false, doneOpen: NO_TRACKS }), {
    rpc: [
      on(boardGetRpc, () => polled(all)),
      on(boardSettledRpc, (query) => {
        const now = settledFor(all, query);
        return all.some((t) => t.stepId === "done") ? new Promise((resolve) => (answer = () => resolve(now))) : now;
      }),
    ],
  });
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1"]));
  const seen: string[][] = [];
  all = [shipped("tsk_1", { title: "Building it" })];
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "board"], exact: true }));
  await waitFor(() => assert.equal(result.current.data?.tasks.length, 0));
  seen.push(ids(result.current.cards));
  await waitFor(() => assert.ok(answer));
  seen.push(ids(result.current.cards));
  answer!();
  await waitFor(() => assert.equal(result.current.cards.find((t) => t.id === "tsk_1")?.stepId, "done"));
  seen.push(ids(result.current.cards));
  assert.deepEqual(seen, [["tsk_1"], ["tsk_1"], ["tsk_1"]]);
});

test("useBoardCards doesn't carry a deleted live task: the settled version stays, so it leaves at once", async () => {
  let all = [taskView({ id: "tsk_1", stepId: "build" }), taskView({ id: "tsk_2", stepId: "build" }), shipped("tsk_3")];
  const { result, client } = renderHookWithClient(() => useBoardCards({ showDone: true, showArchived: false, doneOpen: NO_TRACKS }), {
    rpc: [on(boardGetRpc, () => polled(all)), on(boardSettledRpc, (query) => settledFor(all, query))],
  });
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1", "tsk_2", "tsk_3"]));
  all = all.filter((t) => t.id !== "tsk_2");
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "board"], exact: true }));
  await waitFor(() => assert.deepEqual(ids(result.current.cards), ["tsk_1", "tsk_3"]));
});

test("a card dropped into Done, or out of it, with Show done on stays on the board across the switch", async () => {
  let all = [taskView({ id: "tsk_1", title: "Building it", stepId: "build", updatedAt: "2026-10-03T10:00:00.000Z" }), shipped("tsk_2")];
  const seen: string[][] = [];
  let watching = false;
  const { result } = renderHookWithClient(
    () => {
      const r = { cards: useBoardCards({ showDone: true, showArchived: false, doneOpen: NO_TRACKS }), move: useDropMove() };
      if (watching) seen.push(ids(r.cards.cards));
      return r;
    },
    {
      rpc: [
        ...daemonBoard(() => all),
        on(taskMoveRpc, ({ id, stepId }) => {
          all = all.map((t) => (t.id === id ? { ...t, stepId, ball: stepId === "done" ? DONE_BALL : t.ball, updatedAt: "2026-10-04T10:00:00.000Z" } : t));
          return { task: all.find((t) => t.id === id)! };
        }),
      ],
    },
  );
  const stepOf = (id: string) => result.current.cards.cards.find((t) => t.id === id)?.stepId;
  await waitFor(() => assert.deepEqual(ids(result.current.cards.cards), ["tsk_1", "tsk_2"]));
  watching = true;
  act(() => result.current.move.mutate({ task: result.current.cards.cards.find((t) => t.id === "tsk_1")!, trackId: "feature", stepId: "done" }));
  await waitFor(() => assert.ok(!result.current.cards.data?.tasks.some((t) => t.id === "tsk_1")));
  await waitFor(() => assert.ok(!result.current.move.isPending && stepOf("tsk_1") === "done"));
  act(() => result.current.move.mutate({ task: result.current.cards.cards.find((t) => t.id === "tsk_2")!, trackId: "feature", stepId: "build" }));
  await waitFor(() => assert.ok(result.current.cards.data?.tasks.some((t) => t.id === "tsk_2")));
  await waitFor(() => assert.ok(!result.current.move.isPending && stepOf("tsk_2") === "build"));
  assert.ok(seen.every((list) => list.join() === "tsk_1,tsk_2"), JSON.stringify(seen.filter((list) => list.join() !== "tsk_1,tsk_2")));
});

test("a settled search match opens its task screen titled with its key", (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const settled = doneTask({ state: "done" }, { id: "tsk_old", key: "FEAT-7" });
  const { result, client } = renderHookWithClient(() => useOpenTaskScreen());
  client.setQueryData(queryKeys.search("old"), { ids: new Set([settled.id]), cards: [settled] });
  result.current(settled.id);
  assert.equal(fake.screens[0]?.params?.key, "FEAT-7");
});
