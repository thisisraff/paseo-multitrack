import { test } from "node:test";
import assert from "node:assert/strict";
import { actionName, doneActionsOf, finishingArchives, hookActions } from "../shared/done-actions.ts";
import { type Track } from "../shared/tracks.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

const feature = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
const research = BUILTIN_TRACKS.find((t) => t.id === "research")!;
const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;

test("a track that doesn't list Done's actions archives the workspace; a main-checkout track archives the sessions", () => {
  assert.deepEqual(doneActionsOf(feature), [{ kind: "archive-workspace" }]);
  assert.deepEqual(doneActionsOf(research), [{ kind: "archive-sessions" }]);
});

test("the default goes by the task's own workspace when it has one, not by the track it's on now", () => {
  assert.deepEqual(doneActionsOf(research, "worktree"), [{ kind: "archive-workspace" }]);
  assert.deepEqual(doneActionsOf(feature, "main"), [{ kind: "archive-sessions" }]);
});

test("a listed list is used as written", () => {
  const listed: Track = { ...feature, done: [{ kind: "archive-sessions", name: "Close sessions" }] };
  assert.deepEqual(doneActionsOf(listed, "worktree"), [{ kind: "archive-sessions", name: "Close sessions" }]);
  assert.deepEqual(doneActionsOf({ ...feature, done: [] }), []);
});

test("an action's name defaults to its kind", () => {
  assert.equal(actionName({ kind: "archive-workspace" }), "Archive the workspace");
  assert.equal(actionName({ kind: "archive-sessions" }), "Archive the sessions");
  assert.equal(actionName({ kind: "archive-workspace", name: "Tidy up" }), "Tidy up");
  assert.equal(actionName({ kind: "archive-workspace", name: "  " }), "Archive the workspace");
});

test("finishing a step archives only when it leads to Done and Done's actions archive", () => {
  assert.equal(finishingArchives(quick, "deploy"), true);
  assert.equal(finishingArchives(quick, "build"), false, "Build leads to Review");
  assert.equal(finishingArchives(feature, "test"), false, "Test leads to Deploy");
  assert.equal(finishingArchives(feature, "deploy"), true);
  assert.equal(finishingArchives({ ...quick, done: [] }, "deploy"), false);
  assert.equal(finishingArchives(research, "decide"), true, "archiving the sessions leaves a main checkout too");
  assert.equal(finishingArchives({ ...feature, done: [{ kind: "archive-sessions" }] }, "deploy"), false, "a worktree whose sessions are archived stays");
  const routed = parseTrack({ id: "r", name: "R", steps: [{ id: "a", name: "A", prompt: "p", exit: "approve", routes: { done: "b" } }, { id: "b", name: "B", prompt: "q" }] });
  assert.equal(finishingArchives(routed, "a"), false);
  assert.equal(finishingArchives(routed, "b"), true);
});

test("a step's before hooks are the same actions Done runs: an agent with its prompt, a script as a command with its time limit", () => {
  const step = {
    id: "build",
    name: "Build",
    agent: true,
    before: [
      { kind: "script" as const, name: "Lint", command: "{commands.lint}", timeoutMinutes: 5, optional: true as const },
      { kind: "agent" as const, name: "Look", prompt: "Look at it", agentSettings: { model: "haiku" } },
    ],
  };
  assert.deepEqual(hookActions(step), [
    { kind: "command", name: "Lint", command: "{commands.lint}", timeoutMinutes: 5, optional: true },
    { kind: "agent", name: "Look", prompt: "Look at it", agentSettings: { model: "haiku" } },
  ]);
  assert.deepEqual(hookActions({}), []);
});
