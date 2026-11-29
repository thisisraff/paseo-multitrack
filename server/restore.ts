import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorMessage } from "../shared/errors.ts";
import { keyPrefix, taskKey } from "../shared/task-key.ts";
import { checkDatabase, COPIED_ENTRIES, linkTree, listBackups, stamp, type BackupInfo } from "./backups.ts";
import { refusal, schemaState } from "./schema.ts";
import { findTemplate } from "./templates.ts";
import { LAST_NUMBER, LAST_NUMBER_KEY } from "./store.ts";

// The restore behind `scripts/restore-tracker.mjs` (decision 65). It runs with the plugin disabled,
// so nothing else has the database open.

export interface BackupSummary extends BackupInfo {
  dbBytes: number;
  /** Archived tasks included. */
  tasks: number;
  /** Files in the attachment snapshot. */
  attachments: number;
  /** Why the backup's database fails its check, or null. */
  problem: string | null;
  /** Why this plugin won't open the backup's database (older format, or ahead of it), or null. */
  refusal: string | null;
}

/** The backups, newest first, with what each holds. Opens their databases read-only. */
export function describeBackups(dataDir: string): BackupSummary[] {
  return listBackups(dataDir).map((backup) => {
    const dbPath = join(backup.dir, "tracker.db");
    const problem = checkDatabase(dbPath);
    let tasks = 0;
    if (!problem) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        tasks = (db.prepare("select count(*) as n from tasks").get() as { n: number }).n;
      } finally {
        db.close();
      }
    }
    const snapshot = join(backup.dir, "attachments");
    const attachments = existsSync(snapshot) ? readdirSync(snapshot, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length : 0;
    return { ...backup, dbBytes: existsSync(dbPath) ? statSync(dbPath).size : 0, tasks, attachments, problem, refusal: problem ? null : backupRefusal(dbPath) };
  });
}

/** Why this plugin won't open the database at `path`, a backup that passed its check, or null. */
function backupRefusal(path: string): string | null {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return refusal(schemaState(db));
  } finally {
    db.close();
  }
}

export interface ReplacedTask {
  key: string;
  title: string;
  worktree: string | null;
  branch: string | null;
}

export class RestoreError extends Error {
  /** The steps that were done before it failed. */
  readonly done: string[];
  /** Where the replaced state was set aside, once anything was moved. */
  readonly beforeRestore: string | null;

  constructor(message: string, done: string[], beforeRestore: string | null) {
    super(message);
    this.done = done;
    this.beforeRestore = beforeRestore;
  }
}

const DB_FILES = ["tracker.db", "tracker.db-wal", "tracker.db-shm"];

/**
 * Puts backup `name` in place of the tracker's current state, which is moved to a before-restore
 * copy (undo is restoring that). Raises the counters so nothing the replaced database handed out is
 * handed out again, and answers the tasks only the replaced database had.
 */
export function restoreBackup(dataDir: string, name: string, opts: { now?: () => number } = {}): { beforeRestore: string; onlyInReplaced: ReplacedTask[]; warning: string | null } {
  const backup = listBackups(dataDir).find((b) => b.name === name);
  if (!backup) throw new RestoreError(`No backup named ${name} in ${join(dataDir, "backups")}.`, [], null);
  const problem = checkDatabase(join(backup.dir, "tracker.db"));
  if (problem) throw new RestoreError(`Backup ${name} fails its check, so nothing was changed: ${problem}`, [], null);
  const refused = backupRefusal(join(backup.dir, "tracker.db"));
  if (refused) throw new RestoreError(`Backup ${name} is ${refused}, so nothing was changed.`, [], null);
  const aside = join(dataDir, "backups", `before-restore-${stamp((opts.now ?? Date.now)())}`);
  if (existsSync(aside)) throw new RestoreError(`${aside} already exists. Try again in a second.`, [], null);

  const done: string[] = [];
  let step = "";
  try {
    step = `set the current state aside in ${aside}`;
    mkdirSync(aside);
    for (const entry of [...DB_FILES, "attachments", ...COPIED_ENTRIES]) {
      if (existsSync(join(dataDir, entry))) renameSync(join(dataDir, entry), join(aside, entry));
    }
    done.push(step);

    step = `copy ${name}'s database, attachments, tracks, prompt library and host settings in`;
    // A before-restore copy's database may still be in WAL mode, with its side files.
    for (const file of DB_FILES) {
      if (existsSync(join(backup.dir, file))) copyFileSync(join(backup.dir, file), join(dataDir, file));
    }
    linkTree(join(backup.dir, "attachments"), join(dataDir, "attachments"));
    for (const entry of COPIED_ENTRIES) {
      if (existsSync(join(backup.dir, entry))) cpSync(join(backup.dir, entry), join(dataDir, entry), { recursive: true });
    }
    done.push(step);

    if (!existsSync(join(aside, "tracker.db"))) return { beforeRestore: aside, onlyInReplaced: [], warning: null };
    // Only reads of the replaced database are allowed to fail: it may be the corrupt file the restore is replacing.
    const replaced = readReplaced(join(aside, "tracker.db"));
    step = "raise the counters above the replaced database's";
    const restored = new DatabaseSync(join(dataDir, "tracker.db"));
    try {
      raiseCounters(restored, replaced);
      done.push(step);
      step = "list the tasks only the replaced database had";
      const kept = new Set((restored.prepare("select id from tasks").all() as { id: string }[]).map((r) => r.id));
      // shortcut: keys use the template's prefix for the track id, without loading the replaced tracks; a
      // user track whose key differs from its id shows the id upper-cased. Load the tracks if that confuses.
      const onlyInReplaced = (replaced.tasks ?? [])
        .filter((r) => !kept.has(r.id))
        .map((r) => ({ key: taskKey(keyPrefix(r.track_id, findTemplate(r.track_id)), r.number), title: r.title, worktree: r.workspace_dir, branch: r.branch }));
      const warning = replaced.unread
        ? `The replaced database couldn't be read (${replaced.unread}), so the counters come from the backup alone: task numbers after the backup's highest one may be handed out again. Tasks made after ${backup.at.toLocaleString()} aren't listed here: check \`git branch\` and the task worktrees for them.`
        : null;
      return { beforeRestore: aside, onlyInReplaced, warning };
    } finally {
      restored.close();
    }
  } catch (err) {
    throw new RestoreError(`Couldn't ${step}: ${errorMessage(err)}`, done, done.length ? aside : existsSync(aside) ? aside : null);
  }
}

interface ReplacedRow {
  id: string;
  number: number;
  track_id: string;
  title: string;
  workspace_dir: string | null;
  branch: string | null;
}

/** What the replaced database still answers. A read that fails is null, and `unread` says why. */
interface ReplacedReads {
  sequences: { name: string; seq: number }[] | null;
  lastNumber: number | null;
  tasks: ReplacedRow[] | null;
  unread: string | null;
}

/** Each read on its own: a damaged file sometimes still answers some queries. */
function readReplaced(path: string): ReplacedReads {
  const problems: string[] = [];
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (err) {
    return { sequences: null, lastNumber: null, tasks: null, unread: errorMessage(err) };
  }
  const read = <T>(what: () => T): T | null => {
    try {
      return what();
    } catch (err) {
      problems.push(errorMessage(err));
      return null;
    }
  };
  try {
    return {
      sequences: read(() => db.prepare("select name, seq from sqlite_sequence").all() as { name: string; seq: number }[]),
      lastNumber: read(() => (db.prepare(LAST_NUMBER).get() as { n: number }).n),
      tasks: read(
        () =>
          db
            .prepare(
              `select id, number, track_id, title, workspace_dir,
                 (select branch from snapshots s where s.task_id = t.id order by s.id desc limit 1) as branch
               from tasks t order by number`,
            )
            .all() as unknown as ReplacedRow[],
      ),
      unread: problems.length ? [...new Set(problems)].join("; ") : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Every autoincrement counter to the higher of the two databases' values, so a stale id from the
 * replaced database (a definition's base version) can't match a new row, and the task number
 * counter to the higher last number, so no task number is handed out twice. What the replaced
 * database couldn't answer leaves the backup's values.
 */
function raiseCounters(restored: DatabaseSync, replaced: ReplacedReads): void {
  const hasTable = (table: string) => !!restored.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(table);
  restored.exec("begin");
  try {
    if (hasTable("sqlite_sequence")) {
      for (const { name, seq } of replaced.sequences ?? []) {
        if (!hasTable(name)) continue;
        const raised = restored.prepare("update sqlite_sequence set seq = max(seq, ?) where name = ?").run(seq, name);
        if (!raised.changes) restored.prepare("insert into sqlite_sequence (name, seq) values (?, ?)").run(name, seq);
      }
    }
    const last = Math.max((restored.prepare(LAST_NUMBER).get() as { n: number }).n, replaced.lastNumber ?? 0);
    restored.prepare("insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(LAST_NUMBER_KEY, String(last));
    restored.exec("commit");
  } catch (err) {
    restored.exec("rollback");
    throw err;
  }
}

/** The command that undoes a restore: restoring its before-restore copy. */
export function undoCommand(script: string, beforeRestore: string): string {
  return `node ${script} ${basename(beforeRestore)}`;
}
