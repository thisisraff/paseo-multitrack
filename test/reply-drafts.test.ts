import { test } from "node:test";
import assert from "node:assert/strict";
import { createReplyDrafts } from "../client/reply-drafts.ts";

const answers = [{ choices: ["Postgres"], text: "" }];

test("a reply draft is kept per task, for the questions it answers", () => {
  const drafts = createReplyDrafts();
  let heard = 0;
  drafts.subscribe(() => heard++);
  assert.equal(drafts.get("tsk_1", "q1"), null);
  drafts.set("tsk_1", "q1", answers);
  assert.equal(drafts.get("tsk_1", "q1"), answers, "the same draft for the same questions");
  assert.equal(drafts.get("tsk_2", "q1"), null, "another task's");
  assert.equal(heard, 1);

  assert.equal(drafts.get("tsk_1", "q2"), null, "other questions");
  assert.equal(drafts.get("tsk_1", "q1"), null, "the old draft is dropped once the questions changed");

  drafts.set("tsk_1", "q2", answers);
  drafts.clear("tsk_1");
  assert.equal(drafts.get("tsk_1", "q2"), null, "cleared once sent");
});
