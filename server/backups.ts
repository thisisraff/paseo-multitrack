import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorMessage } from "../shared/errors.ts";

/** What the tracker's data dir holds besides the database: copied into every backup (decision 65). `prompts` is the prompt library. */
export const COPIED_ENTRIES = ["tracks", "prompts", "host-settings.json"] as const;

export type BackupKind = "daily" | "pre-migration" | "before-restore";

export interface BackupInfo {
  name: string;
  dir: string;
  kind: BackupKind;
  at: Date;
  /** The last migration a pre-migration backup's database had applied, or `v<n>` for an old-format one. */
  from: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP: Record<BackupKind, number> = { daily: 7, "pre-migration": 3, "before-restore": Infinity };
const NAME = /^(?:(\d{8}T\d{6}Z)-(?:daily|pre-migration-([a-z][a-z0-9-]*))|before-restore-(\d{8}T\d{6}Z))$/;

/** A UTC time as a folder-name stamp, like `20261028T013300Z`. */
export function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function parseStamp(s: string): Date {
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
}

/** The backups in `<dataDir>/backups`, newest first. Kind and time come from the folder names. */
export function listBackups(dataDir: string): BackupInfo[] {
  const root = join(dataDir, "backups");
  if (!existsSync(root)) return [];
  const backups: BackupInfo[] = [];
  for (const name of readdirSync(root)) {
    const m = NAME.exec(name);
    if (!m) continue;
    const kind: BackupKind = m[3] ? "before-restore" : m[2] ? "pre-migration" : "daily";
    backups.push({ name, dir: join(root, name), kind, at: parseStamp((m[1] ?? m[3])!), from: m[2] ?? null });
  }
  return backups.sort((a, b) => b.at.getTime() - a.at.getTime() || b.name.localeCompare(a.name));
}

/** Null when the database at `path` opens and passes `pragma quick_check`; otherwise the problem. */
export function checkDatabase(path: string): string | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const results = db.prepare("pragma quick_check").all().map((row) => String(Object.values(row)[0]));
    return results.length === 1 && results[0] === "ok" ? null : results.join("; ");
  } catch (err) {
    return errorMessage(err);
  } finally {
    db?.close();
  }
}

/**
 * Links every `<from>/<task>/<file>` into `<to>`. Attachments are never modified in place (see
 * `Attachments`), so a link keeps the bytes its database copy knows. Copies where linking fails,
 * e.g. across filesystems.
 */
export function linkTree(from: string, to: string): void {
  if (!existsSync(from)) return;
  for (const task of readdirSync(from, { withFileTypes: true })) {
    if (!task.isDirectory()) continue;
    mkdirSync(join(to, task.name), { recursive: true });
    for (const file of readdirSync(join(from, task.name), { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const src = join(from, task.name, file.name);
      const dest = join(to, task.name, file.name);
      try {
        linkSync(src, dest);
      } catch {
        copyFileSync(src, dest);
      }
    }
  }
}

/**
 * The tracker's backups (decision 65): a checked copy of the database, a hard-linked snapshot of
 * the attachments, and copies of the tracks, the prompt library and the host settings, in `<dataDir>/backups/<stamp>-<kind>`.
 * Synchronous like the store. A failure is logged and never thrown: a backup mustn't block startup or a write.
 */
export class Backups {
  readonly dir: string;
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly check: (dbPath: string) => string | null;
  /** When the last daily backup was taken or tried, so a write that isn't due costs a comparison. */
  private lastDaily: number | null;

  constructor(dataDir: string, opts: { now?: () => number; log?: (m: string) => void; check?: (dbPath: string) => string | null } = {}) {
    this.dataDir = dataDir;
    this.dir = join(dataDir, "backups");
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.check = opts.check ?? checkDatabase;
    let newest: BackupInfo | undefined;
    try {
      newest = listBackups(dataDir).find((b) => b.kind === "daily");
    } catch (err) {
      this.log(`couldn't list backups: ${errorMessage(err)}`);
    }
    this.lastDaily = newest ? newest.at.getTime() : null;
  }

  /** Never throws: a failure is logged and the answer is null. Otherwise the new folder's path. */
  take(db: DatabaseSync, kind: "daily" | { preMigrationFrom: string }): string | null {
    const at = this.now();
    const name = kind === "daily" ? `${stamp(at)}-daily` : `${stamp(at)}-pre-migration-${kind.preMigrationFrom}`;
    const target = join(this.dir, name);
    const partial = join(this.dir, `.partial-${name}`);
    try {
      if (existsSync(target)) throw new Error("a backup with that name already exists");
      mkdirSync(partial, { recursive: true });
      const copy = join(partial, "tracker.db");
      // Reads through the open connection, so committed WAL content is included and the copy is consistent.
      db.prepare("vacuum into ?").run(copy);
      // A rollback journal, so the copy can later be opened read-only without WAL side files.
      const opened = new DatabaseSync(copy);
      try {
        opened.exec("pragma journal_mode = delete");
      } finally {
        opened.close();
      }
      const problem = this.check(copy);
      if (problem) throw new Error(`the copy failed its check: ${problem}`);
      linkTree(join(this.dataDir, "attachments"), join(partial, "attachments"));
      for (const entry of COPIED_ENTRIES) {
        if (existsSync(join(this.dataDir, entry))) cpSync(join(this.dataDir, entry), join(partial, entry), { recursive: true });
      }
      renameSync(partial, target);
    } catch (err) {
      this.log(`backup ${name} failed: ${errorMessage(err)}`);
      try {
        rmSync(partial, { recursive: true, force: true });
      } catch {
        // Pruning removes leftover partial folders later.
      }
      return null;
    }
    if (kind === "daily") this.lastDaily = at;
    this.prune();
    return target;
  }

  /** Takes a daily backup if the last one is at least a day old. */
  dailyIfDue(db: DatabaseSync): void {
    const now = this.now();
    if (this.lastDaily !== null && now - this.lastDaily < DAY_MS) return;
    // Counts a failed try too, so a failing backup is retried daily rather than on every write.
    this.lastDaily = now;
    this.take(db, "daily");
  }

  /** Keeps the newest 7 daily and 3 pre-migration backups, every before-restore copy, and no leftover partial folder. */
  private prune(): void {
    try {
      const seen: Record<BackupKind, number> = { daily: 0, "pre-migration": 0, "before-restore": 0 };
      for (const backup of listBackups(this.dataDir)) {
        if (++seen[backup.kind] > KEEP[backup.kind]) rmSync(backup.dir, { recursive: true, force: true });
      }
      for (const name of readdirSync(this.dir)) {
        if (name.startsWith(".partial-")) rmSync(join(this.dir, name), { recursive: true, force: true });
      }
    } catch (err) {
      this.log(`pruning backups failed: ${errorMessage(err)}`);
    }
  }
}
