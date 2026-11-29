import { test } from "node:test";
import assert from "node:assert/strict";
import { createNewTaskDraftStore } from "../client/new-task-draft.ts";

/** A store whose draft ids are drf_1, drf_2, … */
function store() {
  let n = 0;
  return createNewTaskDraftStore(() => `drf_${++n}`);
}

test("New task with no draft starts an empty, open one with the given track and project", () => {
  const drafts = store();
  const draft = drafts.open({ trackId: "quick", projectPath: "/p" });
  assert.deepEqual(draft, { id: "drf_1", title: "", description: "", append: "", trackId: "quick", projectPath: "/p", originTaskId: null, expanded: false, open: true });
  assert.deepEqual(drafts.current(), draft);
});

test("hiding the pane keeps every field and only marks the draft not open", () => {
  const drafts = store();
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.hide();
  assert.deepEqual(drafts.current(), { id: "drf_1", title: "", description: "", append: "", trackId: "quick", projectPath: "/p", originTaskId: null, expanded: false, open: false });
});

test("New task while a draft exists reopens that draft, keeping its own track and project", () => {
  const drafts = store();
  const first = drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.hide();
  const again = drafts.open({ trackId: "research", projectPath: "/other" });
  assert.deepEqual(again, { ...first, open: true });
  assert.deepEqual(drafts.current(), again);
});

test("ending the draft clears it, and the next New task starts a fresh one", () => {
  const drafts = store();
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.end("drf_1");
  assert.equal(drafts.current(), null);
  assert.equal(drafts.open({ trackId: "feature", projectPath: null }).id, "drf_2");
});

test("ending a draft that's no longer current leaves the current one alone", () => {
  // A Create that finishes after its draft was cancelled and a new one started.
  const drafts = store();
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.end("drf_1");
  const second = drafts.open({ trackId: "feature", projectPath: "/p" });
  drafts.end("drf_1");
  assert.deepEqual(drafts.current(), second);
});

test("update patches the draft and notifies subscribers until they unsubscribe", () => {
  const drafts = store();
  drafts.open({ trackId: "quick", projectPath: "/p" });
  let calls = 0;
  const unsubscribe = drafts.subscribe(() => calls++);
  drafts.update({ title: "Fix login", description: "It loops", trackId: "feature", projectPath: "/q", expanded: true });
  assert.deepEqual(drafts.current(), { id: "drf_1", title: "Fix login", description: "It loops", append: "", trackId: "feature", projectPath: "/q", originTaskId: null, expanded: true, open: true });
  assert.equal(calls, 1);
  unsubscribe();
  drafts.update({ title: "Fix logout" });
  assert.equal(calls, 1);
  assert.equal(drafts.current()?.title, "Fix logout");
});

test("update without a draft does nothing", () => {
  const drafts = store();
  drafts.update({ title: "Orphan" });
  assert.equal(drafts.current(), null);
});

test("New task, hiding and ending notify subscribers too", () => {
  const drafts = store();
  let calls = 0;
  drafts.subscribe(() => calls++);
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.hide();
  drafts.end("drf_1");
  assert.equal(calls, 3);
});

test("Start now is off at first, and the choice outlives the draft for the next one", () => {
  const drafts = store();
  assert.equal(drafts.startNow(), false);
  drafts.open({ trackId: "quick", projectPath: "/p" });
  let calls = 0;
  drafts.subscribe(() => calls++);
  drafts.setStartNow(true);
  assert.equal(calls, 1);
  drafts.end("drf_1");
  drafts.open({ trackId: "feature", projectPath: "/p" });
  assert.equal(drafts.startNow(), true);
});

test("a follow-up seeds a new open draft in place of the one in progress, and says which it replaced", () => {
  const drafts = store();
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.update({ title: "Half-written", expanded: true });
  const { replaced } = drafts.seed({ title: "", description: "Follow-up of FEAT-12", trackId: "bugfix", projectPath: "/q", originTaskId: "tsk_12" });
  assert.equal(replaced, "drf_1");
  assert.deepEqual(drafts.current(), { id: "drf_2", title: "", description: "Follow-up of FEAT-12", append: "", trackId: "bugfix", projectPath: "/q", originTaskId: "tsk_12", expanded: false, open: true });
  assert.equal(drafts.seed({ title: "", description: "", trackId: "quick", projectPath: null, originTaskId: null }).replaced, "drf_2");
  const fresh = store();
  assert.equal(fresh.seed({ title: "", description: "", trackId: "quick", projectPath: null, originTaskId: null }).replaced, null);
});

test("a draft has content once its title or description isn't blank", () => {
  const drafts = store();
  assert.equal(drafts.hasContent(), false, "no draft");
  drafts.open({ trackId: "quick", projectPath: "/p" });
  assert.equal(drafts.hasContent(), false);
  drafts.update({ title: "  ", description: "\n" });
  assert.equal(drafts.hasContent(), false, "blank");
  drafts.update({ description: "Why" });
  assert.equal(drafts.hasContent(), true);
  drafts.update({ description: "", title: "Retry" });
  assert.equal(drafts.hasContent(), true);
  drafts.update({ title: "", append: "Keep it small" });
  assert.equal(drafts.hasContent(), true, "a prompt addition counts too");
});

test("only text you wrote counts as content, not what New follow-up put in", () => {
  const drafts = store();
  assert.equal(drafts.hasContent(), false);
  drafts.open({ trackId: "quick", projectPath: "/p" });
  assert.equal(drafts.hasContent(), false);
  drafts.seed({ title: "", description: "Follow-up of FEAT-12", trackId: "quick", projectPath: "/p", originTaskId: "tsk_1" });
  assert.equal(drafts.hasContent(), false);
  drafts.update({ description: "Follow-up of FEAT-12\n\nRetry imports" });
  assert.equal(drafts.hasContent(), true);
  drafts.end("drf_2");
  drafts.open({ trackId: "quick", projectPath: "/p" });
  drafts.update({ description: "Follow-up of FEAT-12" });
  assert.equal(drafts.hasContent(), true);
});

test("the All steps pick is kept across hiding and reopening, and gone after Create or Cancel", () => {
  const drafts = store();
  drafts.open({ trackId: "feature", projectPath: "/p" });
  drafts.update({ models: { provider: "claude", model: "opus" } });
  drafts.hide();
  assert.deepEqual(drafts.open({ trackId: "feature", projectPath: "/p" }).models, { provider: "claude", model: "opus" });
  drafts.end("drf_1");
  assert.equal(drafts.open({ trackId: "feature", projectPath: "/p" }).models, undefined);
});

test("the step picks belong to the track: picking another track drops them and keeps the All steps pick", () => {
  const drafts = store();
  drafts.open({ trackId: "feature", projectPath: "/p" });
  drafts.update({ models: { provider: "claude" }, stepModels: { review: { provider: "codex" } } });
  drafts.update({ title: "Typing keeps them", trackId: "feature" });
  assert.deepEqual(drafts.current()!.stepModels, { review: { provider: "codex" } });
  drafts.update({ trackId: "quick" });
  assert.equal(drafts.current()!.stepModels, undefined);
  assert.deepEqual(drafts.current()!.models, { provider: "claude" });
});
