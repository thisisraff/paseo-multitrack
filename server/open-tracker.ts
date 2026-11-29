import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import type { TrackerStatus } from "../shared/rpc.ts";
import { Attachments } from "./attachments.ts";
import { Backups } from "./backups.ts";
import { PLUGIN_ID } from "./mcp.ts";
import { describeBackups, type BackupSummary } from "./restore.ts";
import { paseoCli } from "./sessions.ts";
import { refusal, schemaState, type Migration } from "./schema.ts";
import { Store } from "./store.ts";
import { PromptLibrary, SHIPPED_LIBRARY_FILES } from "./prompt-library.ts";
import { TrackRegistry } from "./tracks-registry.ts";

type Exec = (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;

/**
 * The restore script's absolute path, so an installed plugin's user needn't know where Paseo put
 * it. Paseo evaluates the bundled server with no file location, so it asks the Paseo CLI.
 */
export async function restoreScript(exec: Exec = promisify(execFile)): Promise<string | undefined> {
  try {
    const { stdout } = await exec(paseoCli(), ["plugin", "ls", PLUGIN_ID, "--json"], {
      // A stalled CLI would leave tracker.status, and so the unavailable screen, hanging.
      timeout: 5000,
    });
    const listed: unknown = JSON.parse(stdout);
    const path = Array.isArray(listed) ? (listed.find((p) => p?.id === PLUGIN_ID) as { path?: unknown } | undefined)?.path : undefined;
    return typeof path === "string" ? join(path, "scripts", "restore-tracker.mjs") : undefined;
  } catch {
    return undefined;
  }
}

type UnavailableKind = Exclude<TrackerStatus["kind"], "ok">;

/** The tracker's database is missing or broken: the plugin runs in broken mode with this message (decision 65). */
export class TrackerUnavailableError extends Error {
  readonly kind: UnavailableKind;
  /** The underlying error, for "broken" and "tracks"; the unknown migrations, for "ahead"; the old-format version, for "older". */
  readonly detail: string | undefined;

  constructor(kind: UnavailableKind, message: string, detail?: string) {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * What `tracker.status` answers: ok when `failure` is null, otherwise what went wrong and the
 * newest backup to restore. A failure that isn't a `TrackerUnavailableError` reads as broken.
 */
export function trackerStatus(dataDir: string, failure: unknown, script?: string): TrackerStatus {
  const paths = { dataDir, dbPath: join(dataDir, "tracker.db"), backupsDir: join(dataDir, "backups") };
  if (failure === null) return { kind: "ok", ...paths };
  const known = failure instanceof TrackerUnavailableError;
  const kind = known ? failure.kind : "broken";
  const detail = known ? failure.detail : errorMessage(failure);
  let newest: BackupSummary | undefined;
  try {
    // Restoring the backup taken just before the upgrade is the way back from ahead; a later daily one is ahead too.
    newest = describeBackups(dataDir).find((b) => !b.problem && !b.refusal && (kind !== "ahead" || b.kind === "pre-migration"));
  } catch {
    // An unreadable backups folder: the screen still says what's wrong, without a backup to suggest.
  }
  return {
    kind,
    ...paths,
    ...(newest ? { newestBackup: { name: newest.name, kind: newest.kind, time: newest.at.toISOString(), tasks: newest.tasks } } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(script ? { restoreScript: script } : {}),
  };
}

/**
 * The tracker's startup: the database, its backups, the tracks, the store and the attachments'
 * cleanup. Throws a `TrackerUnavailableError` rather than start an empty tracker over lost data or
 * touch a database it can't open.
 */
export function openTracker(dataDir: string, log: (m: string) => void, opts: { now?: () => number; migrations?: readonly Migration[] } = {}) {
  const dbPath = join(dataDir, "tracker.db");
  const backupsDir = join(dataDir, "backups");
  const restore = `To restore a backup, run scripts/restore-tracker.mjs in the plugin's folder (\`paseo plugin ls ${PLUGIN_ID} --json\` shows it) with Node 22.18 or later; it lists the backups in ${backupsDir}.`;
  // Checked before anything below creates a folder (the tracks registry creates tracks/).
  if (!existsSync(dbPath) && ["attachments", "tracks", "backups"].some((d) => existsSync(join(dataDir, d)))) {
    throw new TrackerUnavailableError(
      "missing",
      `Multitrack's database is missing: ${dbPath}. Its attachments, tracks or backups are still there, so Multitrack won't start empty over them. ${restore} To start fresh on purpose, move ${dataDir} aside.`,
    );
  }
  mkdirSync(dataDir, { recursive: true });
  let db: DatabaseSync | undefined;
  let store: Store;
  let backups: Backups;
  let tracks: TrackRegistry;
  try {
    tracks = new TrackRegistry(join(dataDir, "tracks"));
  } catch (err) {
    throw new TrackerUnavailableError("tracks", `Multitrack's tracks can't be loaded from ${join(dataDir, "tracks")}: ${errorMessage(err)}.`, errorMessage(err));
  }
  try {
    // Before anything writes: the Store's first statement switches the journal mode. An existing
    // file is checked read-only, since closing a read-write connection can checkpoint a leftover WAL into it.
    let state: ReturnType<typeof schemaState>;
    if (existsSync(dbPath)) {
      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        state = schemaState(check, opts.migrations);
      } finally {
        check.close();
      }
    } else {
      db = new DatabaseSync(dbPath);
      state = schemaState(db, opts.migrations);
    }
    if (state.kind === "ahead") {
      const names = state.unknown.join(", ");
      throw new TrackerUnavailableError(
        "ahead",
        `A newer version of the plugin upgraded Multitrack's database (migrations this version doesn't know: ${names}). Nothing was written to it. Update the plugin again, or restore the pre-migration backup taken just before that upgrade; what changed since is lost. ${restore}`,
        `Migrations this plugin doesn't know: ${names}`,
      );
    }
    if (state.kind === "older") {
      throw new TrackerUnavailableError(
        "older",
        `Multitrack's database is in an older format (old-format version ${state.version}) that this version of the plugin can't open. Nothing was written to it. A version-30 database opens with the plugin at commit b4e7e48 or earlier, which moves it onto the current format; then update the plugin again. Or restore the newest backup; what changed since is lost. ${restore}`,
        `${refusal(state)}: old-format version ${state.version}`,
      );
    }
    db ??= new DatabaseSync(dbPath);
    const opened = db;
    backups = new Backups(dataDir, { now: opts.now, log });
    if (state.kind === "behind") backups.take(db, { preMigrationFrom: state.last });
    store = new Store(db, tracks, undefined, { onWrite: () => backups.dailyIfDue(opened), migrations: opts.migrations });
  } catch (err) {
    db?.close();
    if (err instanceof TrackerUnavailableError) throw err;
    throw new TrackerUnavailableError("broken", `Multitrack's database can't be opened: ${errorMessage(err)}. The file is left where it is, at ${dbPath}. ${restore}`, errorMessage(err));
  }
  const attachments = new Attachments(dataDir, store);
  const opened = db;
  try {
    // The forced backup counts as the daily one, so it comes before the startup check below.
    attachments.sweep(() => backups.take(opened, "daily") !== null);
  } catch (err) {
    log(`attachment cleanup failed: ${errorMessage(err)}`);
  }
  backups.dailyIfDue(db);
  // Your library: read live, beside the tracks folder, and never written by Multitrack.
  const library = new PromptLibrary(SHIPPED_LIBRARY_FILES, join(dataDir, "prompts"));
  return { db, tracks, store, backups, attachments, library };
}
