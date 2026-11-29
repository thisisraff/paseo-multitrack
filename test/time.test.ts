import { test } from "node:test";
import assert from "node:assert/strict";
import { timeAgo } from "../shared/time.ts";

test("timeAgo buckets", () => {
  const now = Date.parse("2026-10-07T12:00:00Z");
  assert.equal(timeAgo(null, now), null);
  assert.equal(timeAgo("2026-10-07T11:59:30Z", now), "just now");
  assert.equal(timeAgo("2026-10-07T11:55:00Z", now), "5m ago");
  assert.equal(timeAgo("2026-10-07T09:00:00Z", now), "3h ago");
  assert.equal(timeAgo("2026-10-05T12:00:00Z", now), "2d ago");
});
