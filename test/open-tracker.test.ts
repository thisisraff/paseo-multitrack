import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTracker, restoreScript, TrackerUnavailableError, trackerStatus } from "../server/open-tracker.ts";
import { Backups } from "../server/backups.ts";
import { writeV30 } from "./v30.ts";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as rpc from "../shared/rpc.ts";

const log = () => {};

test("a missing database next to existing attachments creates no database and deletes no attachment", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-open-"));
  mkdirSync(join(dir, "attachments", "tsk_kept"), { recursive: true });
  writeFileSync(join(dir, "attachments", "tsk_kept", "a.txt"), "a");
  assert.throws(() => openTracker(dir, log), (err: unknown) => {
    assert.ok(err instanceof TrackerUnavailableError);
    assert.match(err.message, /missing/);
    assert.ok(err.message.includes(join(dir, "backups")));
    assert.match(err.message, /scripts\/restore-tracker\.mjs in the plugin's folder \(`paseo plugin ls multitrack --json` shows it\)/);
    assert.match(err.message, /start fresh/);
    return true;
  });
  assert.ok(!existsSync(join(dir, "tracker.db")));
  assert.equal(readFileSync(join(dir, "attachments", "tsk_kept", "a.txt"), "utf8"), "a");
});

test("a missing database with only tracks or backups is still refused", () => {
  for (const folder of ["tracks", "backups"]) {
    const dir = mkdtempSync(join(tmpdir(), "wt-open-"));
    mkdirSync(join(dir, folder));
    assert.throws(() => openTracker(dir, log), TrackerUnavailableError);
    assert.ok(!existsSync(join(dir, "tracker.db")));
  }
});

test("a database that won't open is left byte for byte untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-open-"));
  const garbage = Buffer.from("this is not an sqlite database, just some bytes ".repeat(100));
  writeFileSync(join(dir, "tracker.db"), garbage);
  assert.throws(() => openTracker(dir, log), (err: unknown) => {
    assert.ok(err instanceof TrackerUnavailableError);
    assert.match(err.message, /can't be opened/);
    assert.ok(err.message.includes(join(dir, "tracker.db")));
    assert.match(err.message, /scripts\/restore-tracker\.mjs in the plugin's folder \(`paseo plugin ls multitrack --json` shows it\)/);
    return true;
  });
  assert.ok(readFileSync(join(dir, "tracker.db")).equals(garbage));
  assert.ok(!existsSync(join(dir, "tracker.db-wal")));
});

test("an old-format database, version 30 included, is refused as older format and left byte for byte untouched", () => {
  for (const version of [30, 29, 0]) {
    const dir = mkdtempSync(join(tmpdir(), "wt-open-"));
    writeV30(join(dir, "tracker.db"), version);
    const before = readFileSync(join(dir, "tracker.db"));
    assert.throws(() => openTracker(dir, log), (err: unknown) => {
      assert.ok(err instanceof TrackerUnavailableError);
      assert.equal(err.kind, "older");
      assert.match(err.message, new RegExp(`older format \\(old-format version ${version}\\) that this version of the plugin can't open. Nothing was written to it`));
      assert.equal(err.detail, `older format, can't be opened by this plugin: old-format version ${version}`);
      return true;
    });
    assert.ok(readFileSync(join(dir, "tracker.db")).equals(before));
    assert.ok(!existsSync(join(dir, "tracker.db-wal")));
    assert.ok(!existsSync(join(dir, "backups")));
  }
});

/** A data dir whose database has applied a migration this code doesn't know, with an orphan attachment folder. */
function aheadDir(beforeUpgrade: (tracker: ReturnType<typeof openTracker>, dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "wt-ahead-"));
  const tracker = openTracker(dir, log, { now: () => Date.UTC(2026, 9, 28, 1, 0, 0) });
  tracker.store.createTask({ title: "One", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  beforeUpgrade(tracker, dir);
  tracker.db.exec("insert into migrations (name, applied_at) values ('desk-actions', '2026-11-16T00:00:00Z'); pragma journal_mode = delete");
  tracker.db.close();
  mkdirSync(join(dir, "attachments", "tsk_gone"), { recursive: true });
  writeFileSync(join(dir, "attachments", "tsk_gone", "x.txt"), "orphan");
  return dir;
}

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("a database ahead of the code is refused, and nothing is written: no WAL switch, backup, migration or attachment cleanup", () => {
  const dir = aheadDir();
  const before = hash(join(dir, "tracker.db"));
  const backups = readdirSync(join(dir, "backups")).sort();
  assert.throws(() => openTracker(dir, log, { now: () => Date.UTC(2026, 10, 16, 0, 0, 0) }), (err: unknown) => {
    assert.ok(err instanceof TrackerUnavailableError);
    assert.equal(err.kind, "ahead");
    assert.match(err.message, /A newer version of the plugin upgraded Multitrack's database \(migrations this version doesn't know: desk-actions\)\. Nothing was written to it\./);
    assert.match(err.message, /Update the plugin again, or restore the pre-migration backup taken just before that upgrade/);
    assert.match(err.message, /scripts\/restore-tracker\.mjs/);
    assert.equal(err.detail, "Migrations this plugin doesn't know: desk-actions");
    return true;
  });
  assert.equal(hash(join(dir, "tracker.db")), before);
  assert.ok(!existsSync(join(dir, "tracker.db-wal")));
  assert.deepEqual(readdirSync(join(dir, "backups")).sort(), backups);
  assert.equal(readFileSync(join(dir, "attachments", "tsk_gone", "x.txt"), "utf8"), "orphan");
});

test("an ahead database's WAL left by an unclean shutdown is not checkpointed into it", () => {
  const dir = aheadDir();
  const db = join(dir, "tracker.db");
  // The child exits without closing, so its commit stays in tracker.db-wal.
  execFileSync(process.execPath, ["-e", `const d = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(db)}); d.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0; update tasks set title = 'Two'"); process.exit(0);`]);
  assert.ok(existsSync(`${db}-wal`));
  const before = { db: hash(db), wal: hash(`${db}-wal`) };
  assert.throws(() => openTracker(dir, log), (err: unknown) => err instanceof TrackerUnavailableError && err.kind === "ahead");
  assert.deepEqual({ db: hash(db), wal: hash(`${db}-wal`) }, before);
});

test("an old-format database above version 30 is ahead too", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-ahead-"));
  writeV30(join(dir, "tracker.db"), 31);
  assert.throws(() => openTracker(dir, log), (err: unknown) => err instanceof TrackerUnavailableError && err.kind === "ahead" && err.detail === "Migrations this plugin doesn't know: old-format version 31");
});

test("tracker.status: ahead suggests the newest pre-migration backup over a newer daily one", () => {
  // The newer plugin's backup before its migration, then a daily one it took afterwards.
  const dir = aheadDir((tracker, dir) => assert.ok(new Backups(dir, { now: () => Date.UTC(2026, 10, 15, 0, 0, 0) }).take(tracker.db, { preMigrationFrom: "baseline" })));
  const db = new DatabaseSync(join(dir, "tracker.db"));
  assert.ok(new Backups(dir, { now: () => Date.UTC(2026, 10, 16, 0, 0, 0) }).take(db, "daily"));
  db.close();
  let err: unknown;
  assert.throws(() => openTracker(dir, log), (e) => ((err = e), true));
  const status = trackerStatus(dir, err);
  assert.equal(status.kind, "ahead");
  assert.equal(status.newestBackup?.name, "20261115T000000Z-pre-migration-baseline");
  assert.equal(status.detail, "Migrations this plugin doesn't know: desk-actions");
});

test("a tracks folder that can't be loaded is reported as such, not as a broken database", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-open-"));
  writeFileSync(join(dir, "tracker.db"), "");
  writeFileSync(join(dir, "tracks"), "not a folder");
  assert.throws(() => openTracker(dir, log), (err: unknown) => {
    assert.ok(err instanceof TrackerUnavailableError);
    assert.match(err.message, /tracks can't be loaded/);
    assert.doesNotMatch(err.message, /database/);
    return true;
  });
});

test("a brand-new data dir starts an empty tracker", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "wt-open-")), "multitrack");
  const tracker = openTracker(dir, log);
  assert.deepEqual(tracker.store.listCards(), []);
  tracker.db.close();
});

test("broken mode: every plugin RPC rejects with the message, nothing else starts, and dispose works", async () => {
  const home = mkdtempSync(join(tmpdir(), "wt-home-"));
  const dir = join(home, "plugin-data", "multitrack");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tracker.db"), "garbage ".repeat(200));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const server = {
    handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) => void handlers.set(contract.name, handler),
    registerSettings: () => ({}),
    on: () => assert.fail("lifecycle hooks don't start in broken mode"),
  };
  const { default: contribute } = await import("../index.server.ts");
  let dispose: () => void;
  try {
    dispose = contribute(server as unknown as Parameters<typeof contribute>[0]) as () => void;
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  const names = Object.values(rpc as Record<string, unknown>)
    .filter((v): v is { name: string } => typeof v === "object" && v !== null && "input" in v && "output" in v && "name" in v)
    .map((c) => c.name);
  assert.deepEqual([...handlers.keys()].sort(), names.sort());
  for (const [name, handler] of handlers) {
    if (name === "tracker.status" || name === "project-files.list" || name.startsWith("host-settings.")) continue;
    await assert.rejects(async () => handler({}, {}), /can't be opened/);
  }
  // The settings screen keeps working with a broken database.
  const saved = (await handlers.get("host-settings.save")!({ merge: { deleteBranch: false } }, {})) as { merge: { deleteBranch: boolean } };
  assert.equal(saved.merge.deleteBranch, false);
  assert.deepEqual(await handlers.get("host-settings.get")!({}, {}), saved);
  assert.equal(JSON.parse(readFileSync(join(dir, "host-settings.json"), "utf8")).merge.deleteBranch, false);
  const paseo = { projects: { list: async () => ({ projects: [{ projectDisplayName: "Repo", projectRootPath: home }] }) } };
  assert.deepEqual(await handlers.get("project-files.list")!({}, { paseo }), {
    projects: [{ name: "Repo", path: home, file: { state: "missing" } }],
  });
  const status = (await handlers.get("tracker.status")!({}, {})) as { kind: string; dbPath: string; detail?: string };
  assert.equal(status.kind, "broken");
  assert.equal(status.dbPath, join(dir, "tracker.db"));
  assert.match(status.detail ?? "", /not a database/);
  dispose();
});

/** A data dir whose newest backup, 20261028T030000Z-daily, holds one task. */
function withBackup() {
  const dir = mkdtempSync(join(tmpdir(), "wt-status-"));
  const tracker = openTracker(dir, log, { now: () => Date.UTC(2026, 9, 28, 2, 1, 0) });
  tracker.store.createTask({ title: "One", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  assert.ok(new Backups(dir, { now: () => Date.UTC(2026, 9, 28, 3, 0, 0) }).take(tracker.db, "daily"));
  tracker.db.close();
  return dir;
}

test("tracker.status: ok when the tracker opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-status-"));
  const status = trackerStatus(dir, null);
  assert.equal(status.kind, "ok");
  assert.equal(status.dbPath, join(dir, "tracker.db"));
  assert.equal(status.backupsDir, join(dir, "backups"));
});

test("tracker.status: missing, with the newest backup and no detail", () => {
  const dir = withBackup();
  rmSync(join(dir, "tracker.db"));
  let err: unknown;
  assert.throws(() => openTracker(dir, log), (e) => ((err = e), true));
  const status = trackerStatus(dir, err, "/plugins/multitrack/scripts/restore-tracker.mjs");
  assert.equal(status.kind, "missing");
  assert.equal(status.restoreScript, "/plugins/multitrack/scripts/restore-tracker.mjs");
  assert.equal(status.dataDir, dir);
  assert.deepEqual(status.newestBackup, { name: "20261028T030000Z-daily", kind: "daily", time: "2026-10-28T03:00:00.000Z", tasks: 1 });
  assert.equal(status.detail, undefined);
});

test("tracker.status: broken, with the error behind it", () => {
  const dir = withBackup();
  writeFileSync(join(dir, "tracker.db"), "garbage ".repeat(200));
  let err: unknown;
  assert.throws(() => openTracker(dir, log), (e) => ((err = e), true));
  const status = trackerStatus(dir, err);
  assert.equal(status.kind, "broken");
  assert.match(status.detail ?? "", /not a database/);
  assert.equal(status.newestBackup?.name, "20261028T030000Z-daily");
});

test("tracker.status never suggests a backup this plugin would refuse", () => {
  const dir = withBackup();
  mkdirSync(join(dir, "backups", "20261029T000000Z-pre-migration-v29"), { recursive: true });
  writeV30(join(dir, "backups", "20261029T000000Z-pre-migration-v29", "tracker.db"), 29);
  const status = trackerStatus(dir, new Error("boom"));
  assert.equal(status.newestBackup?.name, "20261028T030000Z-daily");
});

test("tracker.status: tracks, with the error behind it", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-status-"));
  writeFileSync(join(dir, "tracker.db"), "");
  writeFileSync(join(dir, "tracks"), "not a folder");
  let err: unknown;
  assert.throws(() => openTracker(dir, log), (e) => ((err = e), true));
  const status = trackerStatus(dir, err);
  assert.equal(status.kind, "tracks");
  assert.ok(status.detail);
  assert.equal(status.newestBackup, undefined);
});

test("tracker.status: an unexpected startup error reads as broken", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-status-"));
  const status = trackerStatus(dir, new Error("boom"));
  assert.equal(status.kind, "broken");
  assert.equal(status.detail, "boom");
});

test("the restore script is found in the plugin's folder, as the Paseo CLI lists it", async () => {
  const calls: string[][] = [];
  let timeout: number | undefined;
  const exec = async (file: string, args: string[], options: { timeout: number }) => {
    calls.push([file, ...args]);
    timeout = options.timeout;
    return { stdout: JSON.stringify([{ id: "multitrack", path: "/home/me/.paseo/plugins/multitrack/abc/checkout", status: "running" }]) };
  };
  assert.equal(await restoreScript(exec), "/home/me/.paseo/plugins/multitrack/abc/checkout/scripts/restore-tracker.mjs");
  assert.deepEqual(calls[0]!.slice(1), ["plugin", "ls", "multitrack", "--json"]);
  assert.ok(timeout! > 0);
});

test("a restore script the CLI can't find is unknown, not an error", async () => {
  assert.equal(await restoreScript(async () => Promise.reject(new Error("ENOENT"))), undefined);
  assert.equal(await restoreScript(async () => ({ stdout: "[]" })), undefined);
  assert.equal(await restoreScript(async () => ({ stdout: "not json" })), undefined);
});
