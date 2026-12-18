import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import { listNeedsYouRows, listTaskRows, type TaskListFilter } from "../server/task-list.ts";
import { builtinTracks } from "./fixtures/templates.ts";

function setup() {
  const db = new DatabaseSync(":memory:");
  let clock = Date.parse("2026-10-01T09:00:00Z");
  const store = new Store(db, builtinTracks, () => new Date((clock += 60_000)).toISOString());
  const add = (title: string, opts: { track?: string; step?: string; project?: string; description?: string } = {}) => {
    const project = opts.project ?? "app";
    const task = store.createTask({ title, description: opts.description ?? "", trackId: opts.track ?? "feature", projectPath: `/Users/me/${project}`, projectName: project });
    if (opts.step) store.moveTask(task.id, opts.step);
    return task;
  };
  const list = (filter: Partial<TaskListFilter> = {}) => listTaskRows(store, builtinTracks, { projectPath: null, limit: 50, ...filter });
  const titles = (filter: Partial<TaskListFilter> = {}) => list(filter).rows.map((r) => r.title);
  return { db, store, add, list, titles };
}

test("by default every task not in Done is listed, stranded ones included, newest-updated first", () => {
  const { db, add, list } = setup();
  add("Backlog card");
  add("Shipped", { step: "done" });
  const building = add("Building", { step: "build" });
  const stranded = add("Stranded");
  db.prepare("update tasks set column_id = 'gone' where id = ?").run(stranded.id);
  const { rows, total } = list();
  // Stranded was filed after Building moved, which was after Backlog card was filed.
  assert.deepEqual(rows.map((r) => r.title), ["Stranded", "Building", "Backlog card"]);
  assert.equal(total, 3);
  const row = rows.find((r) => r.title === "Building")!;
  assert.deepEqual(
    { key: row.key, trackName: row.trackName, stepName: row.stepName, projectName: row.projectName, pr: row.pr },
    { key: building.key, trackName: "Feature", stepName: "Build", projectName: "app", pr: null },
  );
  assert.ok(row.createdAt < row.updatedAt);
  assert.equal(rows.find((r) => r.title === "Stranded")!.stepName, "gone");
});

test("projectPath keeps only that project's tasks; null keeps every project", () => {
  const { titles, add } = setup();
  add("App card");
  add("Docs card", { project: "docs" });
  assert.deepEqual(titles({ projectPath: "/Users/me/docs" }), ["Docs card"]);
  assert.deepEqual(titles({ projectPath: "/Users/me/docs/" }), ["Docs card"]);
  assert.deepEqual(titles(), ["Docs card", "App card"]);
});

test("limit cuts the rows and total counts every match", () => {
  const { add, list } = setup();
  for (const n of [1, 2, 3, 4, 5]) add(`Card ${n}`);
  const { rows, total } = list({ limit: 2 });
  assert.deepEqual(rows.map((r) => r.title), ["Card 5", "Card 4"]);
  assert.equal(total, 5);
});

test("step takes an id or a name, in any case, on every track; done lists Done and all adds it", () => {
  const { add, titles } = setup();
  add("Feature in review", { step: "review" });
  add("Bug in review", { track: "bugfix", step: "review" });
  add("Quick test", { track: "quick", step: "test" });
  add("Shipped", { step: "done" });
  add("Idea");
  assert.deepEqual(titles({ step: "review" }), ["Bug in review", "Feature in review"]);
  assert.deepEqual(titles({ step: "Review" }), ["Bug in review", "Feature in review"]);
  assert.deepEqual(titles({ step: "tests & qa" }), ["Quick test"]);
  assert.deepEqual(titles({ step: "done" }), ["Shipped"]);
  assert.deepEqual(titles({ step: "All" }), ["Idea", "Shipped", "Quick test", "Bug in review", "Feature in review"]);
});

test("an unknown step or track is an error listing the valid ones; track takes an id or a name", () => {
  const { add, titles, list } = setup();
  add("Feature card");
  add("Bug card", { track: "bugfix" });
  assert.throws(() => list({ step: "nope" }), /Unknown step "nope"\. Steps: Backlog, Define, Plan, Build, Run tests, Review, QA, Tests & QA, Deploy, Done, Diagnose, Fix, Research, Decide, Explore; or all, or archived\./);
  assert.throws(() => list({ track: "nope" }), /Unknown track "nope"\. Tracks: feature \(Feature\), bugfix \(Bug fix\), quick \(Quick fix\), research \(Research\), spike \(Spike\)\./);
  assert.deepEqual(titles({ track: "bugfix" }), ["Bug card"]);
  assert.deepEqual(titles({ track: "BUG FIX" }), ["Bug card"]);
});

test("text needs every word in the title, key or plain-text definition; a task reference finds that task", () => {
  const { add, titles } = setup();
  const retry = add("Retry imports", { description: "The [import](https://example.com/backoff) fails on 429s." });
  add("Retry exports");
  assert.deepEqual(titles({ text: "retry 429s" }), ["Retry imports"]);
  assert.deepEqual(titles({ text: "backoff" }), [], "a link's URL isn't text");
  assert.deepEqual(titles({ text: retry.key }), ["Retry imports"]);
  assert.deepEqual(titles({ text: `#${retry.key.split("-")[1]}` }), ["Retry imports"]);
});

test("filters combine", () => {
  const { add, titles } = setup();
  add("Retry imports", { step: "review" });
  add("Retry imports", { project: "docs", step: "review" });
  add("Retry exports", { step: "review" });
  add("Retry imports bug", { track: "bugfix", step: "review" });
  add("Retry imports later");
  assert.deepEqual(titles({ projectPath: "/Users/me/app", step: "review", track: "feature", text: "retry imports" }), ["Retry imports"]);
});

test("archived tasks are hidden by default, in a named step and with all; step archived lists only them, from any step", () => {
  const { store, add, list, titles } = setup();
  add("Open");
  const spike = add("Old spike", { step: "build" });
  const shipped = add("Shipped", { step: "done" });
  store.archiveTask(spike.id, "you");
  store.archiveTask(shipped.id, "you");
  assert.deepEqual(titles(), ["Open"]);
  assert.deepEqual(titles({ step: "build" }), []);
  assert.deepEqual(titles({ step: "all" }), ["Open"]);
  assert.deepEqual(titles({ step: "archived" }), ["Shipped", "Old spike"]);
  assert.ok(list({ step: "Archived" }).rows.every((r) => r.archived));
  assert.equal(list().rows[0]!.archived, false);
  assert.throws(() => list({ step: "nope" }), /, Decide, Explore; or all, or archived\./);
});

test("listNeedsYouRows lists the board's Needs you with each task's reason label, wait and pending questions", () => {
  const { store, add } = setup();
  const finished = (title: string, agentId: string, project?: string) => {
    const task = add(title, { step: "build", ...(project ? { project } : {}) });
    store.attachAgent({ taskId: task.id, agentId, stepId: "build", role: "step", title: "Build", state: "finished" });
    return task;
  };
  const gated = finished("Gated", "g");
  store.setOutcome("g", { kind: "done", message: "Built" });
  store.setGate(gated.id, "approval", "Waiting for approval");
  finished("Asking", "q");
  const question = { text: "Merge or overwrite?", recommended: null, options: [] };
  store.setOutcome("q", { kind: "question", message: "Two questions", questions: [question, { ...question, text: "Keep the cache?" }] });
  const failed = add("Failed", { step: "build" });
  store.attachAgent({ taskId: failed.id, agentId: "x", stepId: "build", role: "step", title: "Build", state: "failed" });
  add("Untouched");

  const rows = listNeedsYouRows(store, builtinTracks, { projectPath: null, includeParked: false });
  assert.deepEqual(
    rows.map((r) => [r.title, r.reason, r.questions]),
    [["Failed", "Failed", 0], ["Asking", "Question", 2], ["Gated", "Approval", 0]],
  );
  const row = rows.find((r) => r.title === "Gated")!;
  assert.deepEqual(
    { key: row.key, trackName: row.trackName, stepName: row.stepName, projectName: row.projectName, pr: row.pr, parked: row.parked },
    { key: gated.key, trackName: "Feature", stepName: "Build", projectName: "app", pr: null, parked: false },
  );
  assert.ok(row.waited, "how long it has waited");
  assert.deepEqual(new Set(rows.map((r) => r.key)), new Set(store.needsYouCards().map((t) => t.key)), "the same tasks as the board's Needs you");
});

test("listNeedsYouRows keeps the project's tasks, leaves out archived ones, and parked ones unless asked", () => {
  const { store, add } = setup();
  const finished = (title: string, agentId: string, project?: string) => {
    const task = add(title, { step: "build", ...(project ? { project } : {}) });
    store.attachAgent({ taskId: task.id, agentId, stepId: "build", role: "step", title: "Build", state: "finished" });
    return task;
  };
  finished("App card", "a");
  finished("Docs card", "d", "docs");
  const parked = finished("Parked", "p");
  store.parkTask(parked.id, store.getTask(parked.id).ball);
  store.archiveTask(finished("Archived", "z").id, "you");

  const titles = (projectPath: string | null, includeParked = false) => listNeedsYouRows(store, builtinTracks, { projectPath, includeParked }).map((r) => r.title);
  assert.deepEqual(titles("/Users/me/app"), ["App card"]);
  assert.deepEqual(titles("/Users/me/docs/"), ["Docs card"]);
  assert.deepEqual(new Set(titles(null)), new Set(["App card", "Docs card"]));
  assert.deepEqual(new Set(titles("/Users/me/app", true)), new Set(["App card", "Parked"]));
  assert.equal(listNeedsYouRows(store, builtinTracks, { projectPath: null, includeParked: true }).find((r) => r.title === "Parked")!.parked, true);
});
