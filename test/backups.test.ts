import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Backups, checkDatabase, listBackups } from "../server/backups.ts";
import { openTracker } from "../server/open-tracker.ts";
import { MIGRATIONS } from "../server/schema.ts";

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 28, 1, 33, 0);

function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wt-backups-"));
  const time = clock();
  const logs: string[] = [];
  const open = () => openTracker(dir, (m) => void logs.push(m), { now: time.now });
  return { dir, time, logs, open };
}

const NEW_TASK = { description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" };

function backupNames(dir: string) {
  return existsSync(join(dir, "backups")) ? readdirSync(join(dir, "backups")).sort() : [];
}

function taskCount(dbPath: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("select count(*) as n from tasks").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

test("a daily backup is a checked copy of the database, WAL content included", () => {
  const { dir, time, open } = setup();
  const tracker = open();
  tracker.store.createTask({ title: "One", ...NEW_TASK });
  tracker.store.createTask({ title: "Two", ...NEW_TASK });
  time.advance(25 * HOUR);
  const path = tracker.backups.take(tracker.db, "daily");
  assert.ok(path);
  assert.equal(path, join(dir, "backups", "20261029T023300Z-daily"));
  assert.equal(checkDatabase(join(path, "tracker.db")), null);
  assert.equal(taskCount(join(path, "tracker.db")), 2);
  const copy = new DatabaseSync(join(path, "tracker.db"), { readOnly: true });
  assert.equal((copy.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode, "delete");
  copy.close();
  tracker.db.close();
});

test("a backup's attachment snapshot links the files, so they survive deleting the originals", () => {
  const { dir, time, open } = setup();
  const tracker = open();
  const task = tracker.store.createTask({ title: "One", ...NEW_TASK });
  const live = join(dir, "attachments", task.id);
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "shot.png"), "png bytes");
  time.advance(HOUR);
  const path = tracker.backups.take(tracker.db, "daily")!;
  const linked = join(path, "attachments", task.id, "shot.png");
  assert.equal(statSync(linked).ino, statSync(join(live, "shot.png")).ino);
  rmSync(live, { recursive: true });
  assert.equal(readFileSync(linked, "utf8"), "png bytes");
  tracker.db.close();
});

test("tracks, the prompt library and the host settings are copied, not linked, and the old deploy recipes folder isn't", () => {
  const { dir, time, open } = setup();
  const tracker = open();
  writeFileSync(join(dir, "tracks", "mine.yaml"), "old");
  writeFileSync(join(dir, "host-settings.json"), "old settings");
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "house-style.md"), "old prompt");
  mkdirSync(join(dir, "deploy-recipes"));
  writeFileSync(join(dir, "deploy-recipes", "repo.yaml"), "project: /repo");
  time.advance(HOUR);
  const path = tracker.backups.take(tracker.db, "daily")!;
  writeFileSync(join(dir, "tracks", "mine.yaml"), "new");
  writeFileSync(join(dir, "host-settings.json"), "new settings");
  writeFileSync(join(dir, "prompts", "house-style.md"), "new prompt");
  assert.equal(readFileSync(join(path, "prompts", "house-style.md"), "utf8"), "old prompt");
  assert.equal(readFileSync(join(path, "tracks", "mine.yaml"), "utf8"), "old");
  assert.equal(readFileSync(join(path, "host-settings.json"), "utf8"), "old settings");
  assert.ok(!existsSync(join(path, "deploy-recipes")));
  tracker.db.close();
});

test("a copy that fails its check isn't kept, and the failure is logged", () => {
  const { dir } = setup();
  const db = new DatabaseSync(join(dir, "tracker.db"));
  db.exec("create table tasks (id text)");
  const logs: string[] = [];
  const backups = new Backups(dir, { now: () => T0, log: (m) => void logs.push(m), check: () => "corrupt" });
  assert.equal(backups.take(db, "daily"), null);
  assert.deepEqual(backupNames(dir), []);
  assert.match(logs.join("\n"), /corrupt/);
  db.close();
});

test("pruning keeps the newest 7 daily and 3 pre-migration backups, and every before-restore copy", () => {
  const { dir } = setup();
  const db = new DatabaseSync(join(dir, "tracker.db"));
  db.exec("create table tasks (id text)");
  mkdirSync(join(dir, "backups", "before-restore-20260101T000000Z"), { recursive: true });
  const time = clock();
  const backups = new Backups(dir, { now: time.now });
  for (let i = 0; i < 9; i++, time.advance(HOUR)) assert.ok(backups.take(db, "daily"));
  for (let i = 0; i < 4; i++, time.advance(HOUR)) assert.ok(backups.take(db, { preMigrationFrom: `step-${i}` }));
  assert.deepEqual(backupNames(dir), [
    "20261028T033300Z-daily",
    "20261028T043300Z-daily",
    "20261028T053300Z-daily",
    "20261028T063300Z-daily",
    "20261028T073300Z-daily",
    "20261028T083300Z-daily",
    "20261028T093300Z-daily",
    "20261028T113300Z-pre-migration-step-1",
    "20261028T123300Z-pre-migration-step-2",
    "20261028T133300Z-pre-migration-step-3",
    "before-restore-20260101T000000Z",
  ]);
  db.close();
});

test("a daily backup is taken at startup and after a write once a day has passed, the time read back from folder names", () => {
  const { dir, time, open } = setup();
  const first = open();
  assert.deepEqual(backupNames(dir), ["20261028T013300Z-daily"]);
  time.advance(23 * HOUR);
  first.store.createTask({ title: "One", ...NEW_TASK });
  assert.equal(backupNames(dir).length, 1);
  time.advance(HOUR);
  first.store.createTask({ title: "Two", ...NEW_TASK });
  assert.deepEqual(backupNames(dir), ["20261028T013300Z-daily", "20261029T013300Z-daily"]);
  assert.equal(taskCount(join(dir, "backups", "20261029T013300Z-daily", "tracker.db")), 2, "taken after the write");
  first.db.close();
  time.advance(60_000);
  open().db.close();
  assert.equal(backupNames(dir).length, 2);
});

test("a backup that fails leaves the write that triggered it in place", () => {
  const { dir, time, logs, open } = setup();
  const tracker = open();
  rmSync(join(dir, "backups"), { recursive: true });
  writeFileSync(join(dir, "backups"), "not a folder");
  time.advance(25 * HOUR);
  const task = tracker.store.createTask({ title: "One", ...NEW_TASK });
  assert.equal(tracker.store.getTask(task.id).title, "One");
  assert.match(logs.join("\n"), /backup .* failed/);
  tracker.db.close();
});

test("a pending named migration is preceded by a backup named after the last applied one", () => {
  const { dir, time, logs } = setup();
  const first = openTracker(dir, () => {}, { now: time.now });
  first.store.createTask({ title: "One", ...NEW_TASK });
  first.db.close();
  time.advance(HOUR);
  const next = { name: "next-change", up: "create table next_change (id integer primary key)" };
  openTracker(dir, (m) => void logs.push(m), { now: time.now, migrations: [...MIGRATIONS, next] }).db.close();
  const name = `20261028T023300Z-pre-migration-${MIGRATIONS.at(-1)!.name}`;
  assert.deepEqual(backupNames(dir), ["20261028T013300Z-daily", name], "doesn't reset the daily timer either");
  assert.equal(taskCount(join(dir, "backups", name, "tracker.db")), 1);
  assert.ok(existsSync(join(dir, "backups", name, "tracks")));
  const backup = new DatabaseSync(join(dir, "backups", name, "tracker.db"), { readOnly: true });
  assert.ok(!backup.prepare("select 1 from sqlite_master where name = 'next_change'").get());
  backup.close();
});

test("listing parses old and named pre-migration backups", () => {
  const { dir } = setup();
  for (const n of ["20261028T013300Z-pre-migration-v29", "20261028T023300Z-pre-migration-baseline"]) mkdirSync(join(dir, "backups", n), { recursive: true });
  assert.deepEqual(
    listBackups(dir).map((b) => [b.kind, b.from]),
    [
      ["pre-migration", "baseline"],
      ["pre-migration", "v29"],
    ],
  );
});

test("no pre-migration backup for a brand-new database or an up-to-date one", () => {
  const { dir, time, open } = setup();
  open().db.close();
  time.advance(HOUR);
  open().db.close();
  assert.deepEqual(backupNames(dir), ["20261028T013300Z-daily"]);
});

test("orphaned attachment folders are backed up before the startup cleanup deletes them, whatever the daily timing", () => {
  const { dir, time, open } = setup();
  open().db.close();
  mkdirSync(join(dir, "attachments", "tsk_gone"), { recursive: true });
  writeFileSync(join(dir, "attachments", "tsk_gone", "x.txt"), "orphan");
  time.advance(HOUR);
  open().db.close();
  assert.deepEqual(backupNames(dir), ["20261028T013300Z-daily", "20261028T023300Z-daily"]);
  assert.equal(readFileSync(join(dir, "backups", "20261028T023300Z-daily", "attachments", "tsk_gone", "x.txt"), "utf8"), "orphan");
  assert.ok(!existsSync(join(dir, "attachments", "tsk_gone")));
});
