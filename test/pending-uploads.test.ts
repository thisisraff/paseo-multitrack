import { test } from "node:test";
import assert from "node:assert/strict";
import { createPendingUploads } from "../client/pending-uploads.ts";
import type { AttachmentOwner } from "../shared/rpc.ts";

const draft: AttachmentOwner = { kind: "draft", id: "drf_1" };
const task: AttachmentOwner = { kind: "task", id: "drf_1" };

test("an upload is pending for its owner until it finishes", () => {
  const pending = createPendingUploads();
  assert.equal(pending.count(draft), 0);
  const first = pending.start(draft);
  const second = pending.start(draft);
  assert.equal(pending.count(draft), 2);
  assert.equal(pending.count(task), 0, "a task and a draft with the same id are different owners");
  first();
  assert.equal(pending.count(draft), 1);
  second();
  assert.equal(pending.count(draft), 0);
});

test("finishing the same upload twice counts once", () => {
  const pending = createPendingUploads();
  const done = pending.start(draft);
  pending.start(draft);
  done();
  done();
  assert.equal(pending.count(draft), 1);
});

test("listeners hear every start and finish", () => {
  const pending = createPendingUploads();
  let calls = 0;
  const off = pending.subscribe(() => calls++);
  const done = pending.start(draft);
  done();
  done();
  assert.equal(calls, 2);
  off();
  pending.start(draft);
  assert.equal(calls, 2);
});
