import { test } from "node:test";
import assert from "node:assert/strict";
import { taskMatcher, type SearchableTask } from "../shared/task-search.ts";

const task = (overrides: Partial<SearchableTask> = {}): SearchableTask => ({ key: "FEAT-1", title: "A task", description: "", ...overrides });

/** Whether `query` shows `t`; a blank query hides nothing. */
const shows = (query: string, t: SearchableTask) => {
  const match = taskMatcher(query);
  assert.ok(match, `expected ${JSON.stringify(query)} to be a search`);
  return match(t);
};

test("every word of the query must appear, in any order, ignoring case, and partial words count", () => {
  const deploy = task({ title: "Deploy step" });
  assert.equal(shows("dep", deploy), true);
  assert.equal(shows("DEPLOY", deploy), true);
  assert.equal(shows("step deploy", deploy), true);
  assert.equal(shows("deploy rollback", deploy), false);
  assert.equal(shows("step deploy", task({ title: "Deploy the app" })), false);
});

test("a word is found in the title, the task key or the definition, but not across two of them", () => {
  assert.equal(shows("bug-12", task({ key: "BUG-12" })), true);
  assert.equal(shows("runbook", task({ description: "Follow the runbook." })), true);
  assert.equal(shows("deploy runbook", task({ title: "Deploy step", description: "Follow the runbook." })), true);
  // "step" ends the title and "feat" starts the key; together they're not one word anywhere.
  assert.equal(shows("stepfeat", task({ title: "Deploy step", key: "FEAT-1" })), false);
  assert.equal(shows("step feat", task({ title: "Deploy step", key: "FEAT-1" })), true);
});

test("the definition is matched as the text you read: formatting is ignored and a link counts by its label", () => {
  const linked = task({ description: "See [the runbook](https://example.com/deploy)." });
  assert.equal(shows("runbook", linked), true);
  assert.equal(shows("deploy", linked), false);
  assert.equal(shows("deploy", task({ description: "**deploy** it" })), true);
  assert.equal(shows("deploy it", task({ description: "**deploy** it" })), true);
  assert.equal(shows("logs.txt", task({ description: "![](attachment:att_1/logs.txt)" })), true);
});

test("a blank or whitespace-only query isn't a search", () => {
  assert.equal(taskMatcher(""), null);
  assert.equal(taskMatcher("   \n "), null);
});

const feat44 = task({ key: "FEAT-44", title: "Search the board" });
const feat144 = task({ key: "FEAT-144", title: "Another task" });
const mentions44 = task({ key: "FEAT-7", title: "Follow-up", description: "Builds on FEAT-44." });

test("a task reference shows only the task with that number, whatever its prefix", () => {
  for (const query of ["FEAT-44", "feat-44", " #44 ", "BUG-44"]) {
    assert.equal(shows(query, feat44), true, query);
    assert.equal(shows(query, feat144), false, query);
    assert.equal(shows(query, mentions44), false, query);
  }
  assert.equal(shows("FEAT-4", feat44), false);
});

test("a task that hasn't been numbered yet matches no reference", () => {
  assert.equal(shows("#44", task({ key: "tsk_0123456789ab", title: "About #44" })), false);
});

test("a bare number is text: it matches keys and definitions that contain it", () => {
  assert.equal(shows("44", feat44), true);
  assert.equal(shows("44", feat144), true);
  assert.equal(shows("44", mentions44), true);
  assert.equal(shows("44", task({ key: "FEAT-7", title: "Unrelated" })), false);
});

test("a card without its definition is matched on its title and key alone", () => {
  const card = { key: "FEAT-9", title: "Deploy step" };
  assert.equal(shows("deploy", card), true);
  assert.equal(shows("feat-9", card), true);
  assert.equal(shows("deploy runbook", card), false);
});
