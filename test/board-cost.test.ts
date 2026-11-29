// What one board refresh (`Store.boardPoll()`, what `board.get` serves every few seconds) costs the
// daemon, counted rather than timed so it's stable on CI. The cost must not grow with the number of cards,
// nor its size with the number of settled tasks (decision 33).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";

interface Counts {
  /** Tracks-folder checks: each list/find/errors call on the registry re-reads the folder. */
  checks: number;
  prepares: number;
  /** Statement executions. */
  lookups: number;
  /** Rows the statements returned: what grows if a query reads tasks it doesn't need. */
  rows: number;
}

/** A real DatabaseSync that counts prepares and statement executions. node:sqlite methods need their own receiver, hence the binds. */
function countingDb(counts: Counts): DatabaseSync {
  const statement = (target: StatementSync) =>
    new Proxy(target, {
      get(t, key) {
        const value = Reflect.get(t, key, t);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "get" || key === "all" || key === "run" || key === "iterate") counts.lookups++;
          const result = value.apply(t, args);
          if (key === "all") counts.rows += (result as unknown[]).length;
          return result;
        };
      },
    });
  return new Proxy(new DatabaseSync(":memory:"), {
    get(t, key) {
      const value = Reflect.get(t, key, t);
      if (typeof value !== "function") return value;
      if (key === "prepare") {
        return (sql: string) => {
          counts.prepares++;
          return statement(t.prepare(sql));
        };
      }
      return value.bind(t);
    },
  });
}

/**
 * A board of `n` cards across a built-in track and a user track, with sessions, agent edits and attachments,
 * plus `settled` settled tasks (CONTEXT.md): half plain Done, half archived.
 */
function board(n: number, settled = 0) {
  const counts: Counts = { checks: 0, prepares: 0, lookups: 0, rows: 0 };
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  writeFileSync(join(dir, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: draft, name: Draft, prompt: Draft it, exit: approve }\n  - { id: check, name: Check, exit: human }\n");
  const registry = new TrackRegistry(dir);
  const tracks = {
    list: () => (counts.checks++, registry.list()),
    find: (id: string) => (counts.checks++, registry.find(id)),
    errors: () => (counts.checks++, registry.errors()),
  };
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 9, 7, 0, 0, tick++)).toISOString();
  const store = new Store(countingDb(counts), tracks, now);
  for (let i = 0; i < n; i++) {
    const docs = i % 2 === 1;
    const id = store.createTask({ title: `Card ${i}`, description: "", trackId: docs ? "docs" : "feature", projectPath: "/repo", projectName: "repo" }).id;
    store.addAttachment(id, { name: "shot.png", size: 1, mime: "image/png" });
    if (i % 5 === 0) continue;
    const step = docs ? "draft" : "build";
    store.moveTask(id, step);
    store.attachAgent({ taskId: id, agentId: `agent_${i}`, stepId: step, role: "step", title: step, state: "working" });
    store.updateTask(id, { description: `Details for card ${i}` }, "claude");
  }
  for (let i = 0; i < settled; i++) {
    const id = store.createTask({ title: `Settled ${i}`, description: "", trackId: i % 4 < 2 ? "feature" : "docs", projectPath: "/repo", projectName: "repo" }).id;
    store.moveTask(id, "done");
    if (i % 2 === 1) store.archiveTask(id, "you");
  }
  const reset = () => (counts.checks = counts.prepares = counts.lookups = counts.rows = 0);
  /** What one board refresh costs. */
  const refresh = (): Counts => {
    reset();
    assert.equal(store.boardPoll().tasks.length, n);
    return { ...counts };
  };
  /** What one board refresh sends: its cards' JSON size, and how many count groups. */
  const sent = () => {
    const poll = store.boardPoll();
    return { cards: poll.tasks.length, bytes: JSON.stringify(poll.tasks).length, groups: poll.settled.length };
  };
  /** What one `needs-you.count` (Paseo's sidebar) costs. */
  const count = (): Counts => {
    reset();
    store.needsYouCount();
    return { ...counts };
  };
  return { refresh, count, sent };
}

test("tracks-folder checks don't grow with the number of cards", () => {
  const small = board(5).refresh();
  const large = board(50).refresh();
  assert.equal(large.checks, small.checks);
  assert.equal(large.checks, 1);
});

test("database lookups per board refresh don't grow with the number of cards", () => {
  const small = board(5).refresh();
  const large = board(50).refresh();
  assert.equal(large.lookups, small.lookups);
});

test("a second board refresh prepares no statements", () => {
  const { refresh } = board(5);
  refresh();
  assert.equal(refresh().prepares, 0);
});

test("the sidebar's Needs you count costs the same however many cards", () => {
  const small = board(5).count();
  const large = board(50).count();
  assert.equal(large.lookups, small.lookups);
  assert.equal(large.checks, small.checks);
});

test("the sidebar's Needs you count reads no more rows however many tasks are settled", () => {
  const few = board(10, 5).count();
  const many = board(10, 300).count();
  assert.deepEqual(many, few);
});

test("a board refresh costs and sends the same however many tasks are settled", () => {
  const few = board(10, 5);
  const many = board(10, 300);
  assert.deepEqual(many.refresh(), few.refresh());
  // The live tasks were made first, so their keys and times are the same in both stores.
  assert.deepEqual(many.sent(), few.sent());
});
