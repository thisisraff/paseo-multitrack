import { test } from "node:test";
import assert from "node:assert/strict";
import { boardView } from "../../client/board-state.ts";
import { noteCompactLayout, setHost } from "../../client/host.ts";
import { liveSessions } from "../../client/live-sessions.ts";
import { createTaskPills, startTaskPills } from "../../client/task-pill.ts";
import type { LiveSessionView } from "../../shared/rpc.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";

const session = (over: Partial<LiveSessionView> = {}): LiveSessionView => ({
  agentId: "agent-1",
  workspaceId: "wks_1",
  taskId: "tsk_1",
  key: "FEAT-12",
  title: "Playlist import",
  ball: "working",
  step: "Build",
  hasPr: false,
  ...over,
});

function press(pill: { button: { behavior: unknown } } | undefined) {
  const behavior = pill?.button.behavior as { kind: string; onPress(): void };
  assert.equal(behavior.kind, "action");
  behavior.onPress();
}

test("the pill sync puts one chip with the task's key in each tracked live session's composer", () => {
  const fake = fakeClientContext();
  const pills = createTaskPills(fake.client);
  pills.sync([session(), session({ agentId: "hook-qa" }), session({ agentId: "chat-2", workspaceId: "wks_2", taskId: "tsk_2", key: "BUG-3", ball: "needs_me" })]);
  assert.deepEqual(
    fake.pills.map((p) => [p.agentId, p.workspaceId, p.button.label]),
    [
      ["agent-1", "wks_1", "FEAT-12"],
      ["hook-qa", "wks_1", "FEAT-12"],
      ["chat-2", "wks_2", "BUG-3 · Needs you"],
    ],
  );
});

test("a chip is updated only when its text changes, and removed when its session ends", () => {
  const fake = fakeClientContext();
  const pills = createTaskPills(fake.client);
  pills.sync([session(), session({ agentId: "agent-2" })]);
  pills.sync([session(), session({ agentId: "agent-2" })]);
  assert.deepEqual(fake.pills.map((p) => p.updates), [0, 0], "the same text leaves Paseo's composer alone");

  pills.sync([session({ ball: "needs_me" }), session({ agentId: "agent-2" })]);
  assert.equal(fake.pills[0]!.button.label, "FEAT-12 · Needs you");
  assert.deepEqual(fake.pills.map((p) => p.updates), [1, 0]);

  pills.sync([session({ ball: "needs_me" })]);
  assert.deepEqual(fake.livePills().map((p) => p.agentId), ["agent-1"]);
  assert.equal(fake.pills.length, 2, "an unchanged session isn't registered again");

  pills.clear();
  assert.equal(fake.livePills().length, 0);
});

test("a chip follows its session to another task or workspace", () => {
  const fake = fakeClientContext();
  const pills = createTaskPills(fake.client);
  pills.sync([session()]);
  pills.sync([session({ taskId: "tsk_2" })]);
  assert.deepEqual(fake.pills.map((p) => p.updates), [1], "a new task updates the chip's press target");

  pills.sync([session({ taskId: "tsk_2", workspaceId: "wks_2" })]);
  assert.deepEqual(fake.livePills().map((p) => [p.agentId, p.workspaceId]), [["agent-1", "wks_2"]], "a new workspace registers the chip again");
});

test("pressing the chip opens the Task panel beside its session; on a compact layout, the task's screen", (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  t.after(() => boardView.reset());
  const pills = createTaskPills(fake.client);
  pills.sync([session(), session({ agentId: "agent-2", taskId: "tsk_2", workspaceId: "wks_2" })]);

  noteCompactLayout(false);
  press(fake.pills[1]);
  assert.deepEqual(fake.panels, [{ id: "task", workspaceId: "wks_2", location: "explorer" }], "each chip opens its own workspace's panel");
  assert.deepEqual(fake.screens, []);

  noteCompactLayout(true);
  press(fake.pills[0]);
  assert.equal(fake.panels.length, 1, "no panel over the chat on a phone");
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-12" } }]);
  assert.equal(boardView.get().task, null);
  assert.deepEqual(fake.surfaces, []);
  noteCompactLayout(false);
});

test("the chips follow the live-sessions feed: a refreshed answer reaches the composer, and stopping clears them", async () => {
  const fake = fakeClientContext({ rpc: async () => ({ sessions: [session()] }) });
  const stop = startTaskPills(fake.client);
  liveSessions.refresh();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fake.livePills().map((p) => p.button.label), ["FEAT-12"]);
  stop();
  assert.equal(fake.livePills().length, 0);
});
