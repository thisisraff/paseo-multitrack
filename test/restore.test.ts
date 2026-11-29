import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTracker } from "../server/open-tracker.ts";
import { describeBackups, restoreBackup, RestoreError } from "../server/restore.ts";
import { writeV30 } from "./v30.ts";

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 28, 1, 33, 0);
const NEW_TASK = { description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" };
const DAILY = "20261028T023300Z-daily";

/**
 * A data dir with a daily backup (DAILY) holding tasks 1–2 and an attachment, after which the live
 * tracker got tasks 3–4 (4 with a worktree and a branch), a definition edit, and a changed track.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wt-restore-"));
  let t = T0;
  const now = () => t;
  let tracker = openTracker(dir, () => {}, { now });
  const one = tracker.store.createTask({ title: "One", ...NEW_TASK });
  tracker.store.createTask({ title: "Two", ...NEW_TASK });
  mkdirSync(join(dir, "attachments", one.id), { recursive: true });
  writeFileSync(join(dir, "attachments", one.id, "a.txt"), "attached");
  writeFileSync(join(dir, "tracks", "mine.yaml"), "backed up");
  writeFileSync(join(dir, "host-settings.json"), "backed up");
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "house-style.md"), "backed up");
  mkdirSync(join(dir, "deploy-recipes"));
  writeFileSync(join(dir, "deploy-recipes", "repo.yaml"), "left alone");
  t += HOUR;
  assert.ok(tracker.backups.take(tracker.db, "daily"));
  tracker.store.createTask({ title: "Three", ...NEW_TASK });
  const four = tracker.store.createTask({ title: "Four", ...NEW_TASK });
  tracker.store.bindWorkspace(four.id, "ws-4", "/worktrees/four");
  tracker.store.addSnapshot(four.id, { branch: "feat-4-four", head: null, base: null, pr: null, diff: null, notes: [] });
  tracker.store.updateTask(one.id, { description: "edited after the backup" }, "you");
  writeFileSync(join(dir, "tracks", "mine.yaml"), "changed later");
  writeFileSync(join(dir, "host-settings.json"), "changed later");
  writeFileSync(join(dir, "prompts", "house-style.md"), "changed later");
  const maxIds = maxima(tracker.db);
  tracker.db.close();
  const reopen = () => {
    tracker = openTracker(dir, () => {}, { now });
    return tracker;
  };
  return { dir, one, maxIds, reopen, advance: (ms: number) => void (t += ms), now };
}

function maxima(db: DatabaseSync) {
  const max = (table: string) => (db.prepare(`select coalesce(max(id), 0) as n from ${table}`).get() as { n: number }).n;
  return { versions: max("task_versions"), events: max("events") };
}

function titles(dir: string) {
  const db = new DatabaseSync(join(dir, "tracker.db"), { readOnly: true });
  try {
    return (db.prepare("select title from tasks order by number").all() as { title: string }[]).map((r) => r.title);
  } finally {
    db.close();
  }
}

test("restoring a backup puts its database, attachments, tracks, prompt library and host settings back, and sets the replaced ones aside", () => {
  const { dir, one, advance, now } = setup();
  advance(HOUR);
  const liveInode = statSync(join(dir, "attachments", one.id, "a.txt")).ino;
  const result = restoreBackup(dir, DAILY, { now });
  assert.equal(result.beforeRestore, join(dir, "backups", "before-restore-20261028T033300Z"));
  assert.deepEqual(titles(dir), ["One", "Two"]);
  assert.equal(readFileSync(join(dir, "attachments", one.id, "a.txt"), "utf8"), "attached");
  assert.equal(readFileSync(join(dir, "tracks", "mine.yaml"), "utf8"), "backed up");
  assert.equal(readFileSync(join(dir, "host-settings.json"), "utf8"), "backed up");
  assert.equal(readFileSync(join(dir, "prompts", "house-style.md"), "utf8"), "backed up");
  assert.equal(readFileSync(join(dir, "deploy-recipes", "repo.yaml"), "utf8"), "left alone", "a restore doesn't touch the old recipes folder");

  const aside = result.beforeRestore;
  const replaced = new DatabaseSync(join(aside, "tracker.db"), { readOnly: true });
  assert.equal((replaced.prepare("select count(*) as n from tasks").get() as { n: number }).n, 4);
  replaced.close();
  assert.equal(statSync(join(aside, "attachments", one.id, "a.txt")).ino, liveInode);
  assert.equal(readFileSync(join(aside, "tracks", "mine.yaml"), "utf8"), "changed later");
  assert.equal(readFileSync(join(aside, "host-settings.json"), "utf8"), "changed later");
  assert.equal(readFileSync(join(aside, "prompts", "house-style.md"), "utf8"), "changed later");
  assert.ok(!existsSync(join(aside, "deploy-recipes")));
});

test("after a restore no task number or id the replaced database handed out is handed out again", () => {
  const { dir, one, maxIds, reopen, advance, now } = setup();
  advance(HOUR);
  restoreBackup(dir, DAILY, { now });
  const tracker = reopen();
  const five = tracker.store.createTask({ title: "Five", ...NEW_TASK });
  assert.equal(five.key, "FEAT-5");
  tracker.store.updateTask(one.id, { description: "after the restore" }, "you");
  const after = maxima(tracker.db);
  assert.ok(after.versions > maxIds.versions, "a stale base version from the replaced database can't match");
  assert.ok(after.events > maxIds.events);
  tracker.db.close();
});

/** A pre-migration backup folder whose database is the author's old format at `version`. */
function oldFormatBackup(dir: string, name: string, version: number) {
  mkdirSync(join(dir, "backups", name), { recursive: true });
  writeV30(join(dir, "backups", name, "tracker.db"), version);
}

/** What a refused restore must leave as it was. */
function untouched(dir: string) {
  // Titles first: reading the live database creates its WAL side files.
  const before = { titles: titles(dir), entries: readdirSync(dir).sort() };
  return () => {
    assert.deepEqual(readdirSync(dir).sort(), before.entries);
    assert.deepEqual(titles(dir), before.titles);
    assert.ok(!readdirSync(join(dir, "backups")).some((n) => n.startsWith("before-restore")));
  };
}

test("old-format backups are listed as older format and refused before anything moves", () => {
  const { dir, advance, now } = setup();
  for (const v of [26, 28, 29]) oldFormatBackup(dir, `2026101${v - 20}T000000Z-pre-migration-v${v}`, v);
  oldFormatBackup(dir, "20261020T000000Z-pre-migration-v30", 30);
  advance(HOUR);
  const check = untouched(dir);
  const older = describeBackups(dir).filter((b) => b.from?.startsWith("v"));
  assert.deepEqual(older.map((b) => [b.name, b.refusal]), [
    ["20261020T000000Z-pre-migration-v30", "older format, can't be opened by this plugin"],
    ["20261019T000000Z-pre-migration-v29", "older format, can't be opened by this plugin"],
    ["20261018T000000Z-pre-migration-v28", "older format, can't be opened by this plugin"],
    ["20261016T000000Z-pre-migration-v26", "older format, can't be opened by this plugin"],
  ]);
  assert.throws(() => restoreBackup(dir, "20261019T000000Z-pre-migration-v29", { now }), (err: unknown) => {
    assert.ok(err instanceof RestoreError);
    assert.match(err.message, /older format, can't be opened by this plugin/);
    assert.deepEqual(err.done, []);
    assert.equal(err.beforeRestore, null);
    return true;
  });
  check();
});

test("a backup ahead of the plugin is refused before anything moves", () => {
  const { dir, advance, now } = setup();
  const db = new DatabaseSync(join(dir, "backups", DAILY, "tracker.db"));
  db.exec("insert into migrations (name, applied_at) values ('desk-actions', '2026-11-16T00:00:00Z')");
  db.close();
  advance(HOUR);
  const check = untouched(dir);
  assert.equal(describeBackups(dir).find((b) => b.name === DAILY)?.refusal, "ahead of this plugin: it has applied desk-actions");
  assert.throws(() => restoreBackup(dir, DAILY, { now }), (err: unknown) => err instanceof RestoreError && /ahead of this plugin/.test(err.message));
  check();
});

test("a restore lists the tasks only the replaced database had, with their worktree and branch", () => {
  const { dir, advance, now } = setup();
  advance(HOUR);
  assert.deepEqual(restoreBackup(dir, DAILY, { now }).onlyInReplaced, [
    { key: "FEAT-3", title: "Three", worktree: null, branch: null },
    { key: "FEAT-4", title: "Four", worktree: "/worktrees/four", branch: "feat-4-four" },
  ]);
});

test("undo restores the before-restore copy and keeps the counters raised", () => {
  const { dir, reopen, advance, now } = setup();
  advance(HOUR);
  const first = restoreBackup(dir, DAILY, { now });
  const tracker = reopen();
  tracker.store.createTask({ title: "Five", ...NEW_TASK });
  tracker.db.close();
  advance(HOUR);
  const undo = restoreBackup(dir, first.beforeRestore.split("/").pop()!, { now });
  assert.deepEqual(titles(dir), ["One", "Two", "Three", "Four"]);
  assert.deepEqual(undo.onlyInReplaced.map((t) => t.title), ["Five"]);
  assert.ok(existsSync(undo.beforeRestore));
  const again = reopen();
  assert.equal(again.store.createTask({ title: "Six", ...NEW_TASK }).key, "FEAT-6");
  again.db.close();
});

test("a backup that fails its check is refused before anything moves", () => {
  const { dir, advance, now } = setup();
  advance(HOUR);
  writeFileSync(join(dir, "backups", DAILY, "tracker.db"), "garbage ".repeat(200));
  const before = readdirSync(dir).sort();
  assert.throws(() => restoreBackup(dir, DAILY, { now }), (err: unknown) => {
    assert.ok(err instanceof RestoreError);
    assert.deepEqual(err.done, []);
    assert.equal(err.beforeRestore, null);
    return true;
  });
  assert.deepEqual(readdirSync(dir).sort(), before);
  assert.deepEqual(titles(dir), ["One", "Two", "Three", "Four"]);
  assert.ok(!readdirSync(join(dir, "backups")).some((n) => n.startsWith("before-restore")));
});

test("a backup can be restored when the database is missing", () => {
  const { dir, advance, now } = setup();
  for (const f of ["tracker.db", "tracker.db-wal", "tracker.db-shm"]) rmSync(join(dir, f), { force: true });
  advance(HOUR);
  const result = restoreBackup(dir, DAILY, { now });
  assert.deepEqual(titles(dir), ["One", "Two"]);
  assert.deepEqual(result.onlyInReplaced, []);
  assert.ok(existsSync(join(result.beforeRestore, "attachments")), "the rest is still set aside");
});

test("a garbage database is replaced: the backup goes in, the garbage is set aside, and the restore warns", () => {
  const { dir, reopen, advance, now } = setup();
  const garbage = Buffer.from("garbage ".repeat(200));
  writeFileSync(join(dir, "tracker.db"), garbage);
  for (const f of ["tracker.db-wal", "tracker.db-shm"]) rmSync(join(dir, f), { force: true });
  advance(HOUR);
  const result = restoreBackup(dir, DAILY, { now });
  assert.deepEqual(titles(dir), ["One", "Two"]);
  assert.ok(readFileSync(join(result.beforeRestore, "tracker.db")).equals(garbage));
  assert.deepEqual(result.onlyInReplaced, []);
  assert.match(result.warning ?? "", /couldn't be read/);
  assert.match(result.warning ?? "", /may be handed out again/);
  assert.match(result.warning ?? "", /git branch/);
  const tracker = reopen();
  assert.equal(tracker.store.createTask({ title: "Three again", ...NEW_TASK }).key, "FEAT-3", "the counters come from the backup alone");
  tracker.db.close();
});

test("a replaced database with a broken table still gives the counters it can read", () => {
  const { dir, maxIds, reopen, advance, now } = setup();
  const db = new DatabaseSync(join(dir, "tracker.db"));
  db.exec("pragma foreign_keys = off; drop table tasks");
  db.close();
  advance(HOUR);
  const result = restoreBackup(dir, DAILY, { now });
  assert.deepEqual(titles(dir), ["One", "Two"]);
  assert.match(result.warning ?? "", /couldn't be read/);
  const tracker = reopen();
  const one = tracker.store.listCards().find((t) => t.title === "One")!;
  tracker.store.updateTask(one.id, { description: "after the restore" }, "you");
  assert.ok(maxima(tracker.db).versions > maxIds.versions, "the row counters were still read");
  tracker.db.close();
});

test("a restore over a readable database has no warning", () => {
  const { dir, advance, now } = setup();
  advance(HOUR);
  assert.equal(restoreBackup(dir, DAILY, { now }).warning, null);
});

test("listing backups gives their kind, size and counts without changing them", () => {
  const { dir, one, advance, now } = setup();
  advance(HOUR);
  const aside = restoreBackup(dir, DAILY, { now }).beforeRestore;
  const file = join(dir, "backups", DAILY, "tracker.db");
  const { mtimeMs } = statSync(file);
  const bytes = readFileSync(file);
  const listed = describeBackups(dir);
  assert.deepEqual(
    listed.map((b) => [b.name, b.kind, b.tasks, b.attachments, b.problem]),
    [
      ["before-restore-20261028T033300Z", "before-restore", 4, 1, null],
      [DAILY, "daily", 2, 1, null],
      ["20261028T013300Z-daily", "daily", 0, 0, null],
    ],
  );
  assert.equal(listed[1]!.dbBytes, bytes.length);
  assert.equal(statSync(file).mtimeMs, mtimeMs);
  assert.ok(readFileSync(file).equals(bytes));
  assert.ok(existsSync(join(aside, "attachments", one.id, "a.txt")));
});
