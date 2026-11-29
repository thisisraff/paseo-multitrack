import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, MIGRATIONS, SchemaError, schemaState, type Migration } from "../server/schema.ts";
import { Store } from "../server/store.ts";
import { V30 } from "./v30.ts";
import { builtinTracks } from "./fixtures/templates.ts";


function v30(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(V30);
  db.exec("pragma user_version = 30");
  return db;
}

function fresh(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  new Store(db, builtinTracks);
  return db;
}

const tables = (db: DatabaseSync) => (db.prepare("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((r) => r.name);
const applied = (db: DatabaseSync) => (db.prepare("select name from migrations order by rowid").all() as { name: string }[]).map((r) => r.name);
const userVersion = (db: DatabaseSync) => (db.prepare("pragma user_version").get() as { user_version: number }).user_version;

const NAMES = MIGRATIONS.map((m) => m.name);

test("a new database gets the baseline and every migration after it, in order", () => {
  const db = fresh();
  assert.equal(NAMES[0], "baseline");
  assert.deepEqual(applied(db), NAMES);
  assert.deepEqual(schemaState(db), { kind: "current" });
  assert.equal(userVersion(db), 0, "user_version is only read, never written");
});

test("missing migrations apply in the code's order, including one listed before applied ones", () => {
  const db = fresh();
  const late: Migration = { name: "merged-late", up: "create table late (id integer primary key)" };
  const next: Migration = { name: "next", up: "create table next (id integer primary key)" };
  migrate(db, { migrations: [...MIGRATIONS, next] });
  assert.deepEqual(schemaState(db, [...MIGRATIONS, late, next]), { kind: "behind", last: "next", missing: ["merged-late"] });
  migrate(db, { migrations: [...MIGRATIONS, late, next] });
  assert.deepEqual(applied(db), [...NAMES, "next", "merged-late"]);
  assert.ok(tables(db).includes("late"));
});

test("a failed migration leaves the earlier ones applied and its own name unrecorded", () => {
  const db = fresh();
  const good: Migration = { name: "good", up: "create table good (id integer primary key)" };
  const bad: Migration = { name: "bad", up: "create table half (id integer primary key); select nope from nowhere" };
  assert.throws(() => migrate(db, { migrations: [...MIGRATIONS, good, bad] }));
  assert.deepEqual(applied(db), [...NAMES, "good"]);
  assert.ok(!tables(db).includes("half"));
});

test("schemaState reads what a database is, and writes nothing", () => {
  assert.deepEqual(schemaState(new DatabaseSync(":memory:")), { kind: "new" });
  assert.deepEqual(schemaState(v30()), { kind: "older", version: 30 });
  const ahead = fresh();
  ahead.exec("insert into migrations (name, applied_at) values ('desk-actions', '2026-11-16T00:00:00Z')");
  assert.deepEqual(schemaState(ahead), { kind: "ahead", unknown: ["desk-actions"] });
  const v31 = v30();
  v31.exec("pragma user_version = 31");
  assert.deepEqual(schemaState(v31), { kind: "ahead", unknown: ["old-format version 31"] });
  const v29 = v30();
  v29.exec("pragma user_version = 29");
  assert.deepEqual(schemaState(v29), { kind: "older", version: 29 });
  const m1 = new DatabaseSync(":memory:");
  m1.exec("create table tasks (id text primary key)");
  assert.deepEqual(schemaState(m1), { kind: "older", version: 0 });
  assert.deepEqual(tables(m1), ["tasks"]);
});

test("a database ahead of the code, or older than it supports, is refused without a write", () => {
  for (const version of [29, 30]) {
    const older = v30();
    older.exec(`pragma user_version = ${version}`);
    assert.throws(() => new Store(older, builtinTracks), SchemaError);
    assert.ok(tables(older).includes("task_revisions") && !tables(older).includes("migrations"));
    assert.equal(userVersion(older), version);
  }
  const ahead = fresh();
  ahead.exec("insert into migrations (name, applied_at) values ('desk-actions', 'x')");
  assert.throws(() => new Store(ahead, builtinTracks), (err: Error) => err instanceof SchemaError && /desk-actions/.test(err.message));
});

test("migration names are unique, permanent-looking and can't pass for an old version", () => {
  const names = MIGRATIONS.map((m) => m.name);
  assert.equal(names[0], "baseline");
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    assert.match(name, /^[a-z][a-z0-9-]*$/);
    assert.doesNotMatch(name, /^v\d+$/);
  }
});

test("adopted-pr adds the adopted PR's branch to a baseline database, keeping its tasks", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, { migrations: MIGRATIONS.slice(0, 1) });
  db.prepare("insert into tasks (id, title, track_id, column_id, project_path, project_name, created_at, updated_at) values ('t1', 'One', 'feature', 'backlog', '/repo', 'repo', 'x', 'x')").run();
  migrate(db);
  assert.deepEqual(db.prepare("select id, adopted_branch from tasks").all().map((r) => ({ ...r })), [{ id: "t1", adopted_branch: null }]);
});

test("judged-commit adds the commit each outcome was reported at to a baseline database, keeping its outcomes", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, { migrations: MIGRATIONS.slice(0, 1) });
  db.prepare("insert into tasks (id, title, track_id, column_id, project_path, project_name, created_at, updated_at) values ('t1', 'One', 'feature', 'backlog', '/repo', 'repo', 'x', 'x')").run();
  db.prepare("insert into outcomes (task_id, column_id, agent_id, kind, message, at) values ('t1', 'build', 'a1', 'done', 'Built', 'x')").run();
  migrate(db);
  assert.ok(MIGRATIONS.some((m) => m.name === "judged-commit"));
  assert.deepEqual(db.prepare("select agent_id, head from outcomes").all().map((r) => ({ ...r })), [{ agent_id: "a1", head: null }]);
});
