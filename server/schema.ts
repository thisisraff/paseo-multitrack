import { DatabaseSync } from "node:sqlite";

// The tracker's schema (decision 13, ADR 0010): named migrations, the baseline a new tracker starts
// with, and the refusal of a database in the old counter format. The one-time transition that moved
// the author's version-30 database onto the baseline ran on 2026-11-16 and was then removed.

/** One schema change with a permanent name. Never edit or rename a shipped one; append a new one. */
export interface Migration {
  name: string;
  up: string;
}

/** Which migrations a database has applied, and when. Part of the baseline. */
const MIGRATIONS_TABLE = "create table migrations (name text primary key, applied_at text not null);";

/** The whole schema a new tracker starts with: the old chain's version 30, minus what nothing used. */
const BASELINE = `
create table tasks (
  id text primary key,
  title text not null,
  description text not null default '',
  track_id text not null,
  column_id text not null,
  project_path text not null,
  project_name text not null,
  workspace_id text unique,
  created_at text not null,
  updated_at text not null,
  workspace_dir text,
  gate text,
  origin_agent_id text,
  origin_task_id text,
  origin_title text,
  origin_archived_at text,
  base_branch text,
  version_id integer,
  pr_number integer,
  pr_url text,
  pr_state text,
  number integer,
  deploy_id text,
  workspace_kind text,
  wrapup_id text,
  archived_at text,
  park_state text,
  park_reason text,
  park_since text,
  pr_size text,
  pr_checks text
);
create unique index tasks_number on tasks(number);
create table task_agents (
  agent_id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  column_id text,
  role text not null,
  title text,
  state text not null,
  state_at text not null,
  last_message text,
  provider text,
  outcome_kind text,
  outcome_message text,
  started_at text,
  wait_kind text,
  wait_message text,
  hook text,
  outcome_questions text,
  wait_questions text,
  wait_prompt text,
  reconciled_turn text,
  state_seq integer,
  outcome_stale integer,
  outcome_at text,
  wait_request text
);
create index task_agents_task on task_agents(task_id);
create table events (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  at text not null,
  kind text not null,
  summary text not null,
  dedupe_key text unique,
  link_kind text,
  link_id text,
  detail text
);
create index events_task on events(task_id);
create table meta (key text primary key, value text not null);
create table column_runs (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  column_id text not null,
  agent_id text not null,
  at text not null,
  requested_from text,
  return_to text,
  feedback text,
  resolution text
);
create index column_runs_task on column_runs(task_id, column_id);
create table outcomes (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  column_id text not null,
  agent_id text not null,
  kind text not null,
  message text not null,
  at text not null,
  questions text
);
create index outcomes_task on outcomes(task_id, column_id);
create table task_versions (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  at text not null,
  author text not null,
  title text not null,
  description text not null,
  kind text not null default 'edit'
);
create index task_versions_task on task_versions(task_id, id);
create table task_attachments (
  task_id text not null references tasks(id) on delete cascade,
  name text not null,
  size integer not null,
  mime text not null,
  created_at text not null,
  primary key (task_id, name)
);
create table snapshots (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  at text not null,
  branch text,
  head text,
  base text,
  pr_url text,
  pr_number integer,
  pr_state text,
  files integer,
  additions integer,
  deletions integer,
  notes text not null default '[]'
);
create index snapshots_task on snapshots(task_id, id);
create table deploys (
  id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  project_path text not null,
  kind text not null,
  state text not null,
  command text not null,
  env text not null default '[]',
  pid integer,
  boot_time integer,
  run_dir text,
  started_at text not null,
  deadline integer not null,
  timeout_minutes integer not null,
  skip_exit integer,
  finished_at text,
  exit_code integer,
  reason text,
  output_tail text
);
create index deploys_running on deploys(state, project_path);
create table wrapups (
  id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  actions text not null,
  position integer not null,
  state text not null,
  detail text,
  agent_id text,
  run_id text,
  started_at text not null,
  updated_at text not null,
  results text,
  pending text
);
create index wrapups_task on wrapups(task_id);
create table suggestions (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  agent_id text not null,
  reported_at text not null,
  position integer not null,
  title text not null,
  description text not null,
  track_id text,
  state text not null default 'open',
  filed_task_id text,
  filed_task_key text,
  state_at text
);
create index suggestions_task on suggestions(task_id);
create table caller_tokens (token text primary key, agent_id text not null, created_at text not null);
${MIGRATIONS_TABLE}
`;

/** In the order they run. A name must match /^[a-z][a-z0-9-]*$/ and not look like an old `v<n>` version. */
export const MIGRATIONS: readonly Migration[] = [
  { name: "baseline", up: BASELINE },
  // An adopted PR's head branch (FEAT-430): the branch the task's worktree checks out instead of a new task/* one.
  { name: "adopted-pr", up: "alter table tasks add column adopted_branch text;" },
  // The worktree's commit when an agent step reported `done` (FEAT-460): a merge step merges only the judged commit.
  { name: "judged-commit", up: "alter table outcomes add column head text;" },
  // A task's Models section (FEAT-468): its task-wide and step agent settings as JSON, null when none is set.
  { name: "task-models", up: "alter table tasks add column models text;" },
  // PR conflicts (FEAT-479): the base branch GitHub says the task's PR can't merge into cleanly, null otherwise.
  { name: "pr-conflicts", up: "alter table tasks add column pr_conflicts text;" },
  // Moved by hand (QUICK-488): set by a hand move or start, so the next arrival at a merge step waits for Run Merge.
  { name: "hand-moved", up: "alter table tasks add column hand_moved integer not null default 0;" },
];

/** The old counter format's last version: one above it came from a plugin this code doesn't know. */
const LAST_OLD_FORMAT_VERSION = 30;

/** A database this code can't open: ahead of it or older than it supports. */
export class SchemaError extends Error {}

export type SchemaState =
  | { kind: "new" }
  | { kind: "current" }
  /** `last` is the newest applied migration, which names the pre-migration backup. */
  | { kind: "behind"; last: string; missing: string[] }
  /** Applied migrations this code doesn't know; for an old-format database above 30, "old-format version N". */
  | { kind: "ahead"; unknown: string[] }
  | { kind: "older"; version: number };

const hasTable = (db: DatabaseSync, name: string) => !!db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name);

/** What the database is, compared with `migrations`. Reads only. */
export function schemaState(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): SchemaState {
  if (hasTable(db, "migrations")) {
    const applied = (db.prepare("select name from migrations order by rowid").all() as { name: string }[]).map((r) => r.name);
    const known = new Set(migrations.map((m) => m.name));
    const unknown = applied.filter((n) => !known.has(n));
    if (unknown.length) return { kind: "ahead", unknown };
    const missing = migrations.map((m) => m.name).filter((n) => !applied.includes(n));
    return missing.length ? { kind: "behind", last: applied.at(-1) ?? "none", missing } : { kind: "current" };
  }
  const version = Number((db.prepare("pragma user_version").get() as { user_version: number }).user_version);
  // M1 databases were created before the counter: they have tables but user_version 0.
  if (version === 0 && !hasTable(db, "tasks")) return { kind: "new" };
  if (version > LAST_OLD_FORMAT_VERSION) return { kind: "ahead", unknown: [`old-format version ${version}`] };
  return { kind: "older", version };
}

/** Why this code won't open a database in `state`, or null when it will. */
export function refusal(state: SchemaState): string | null {
  if (state.kind === "older") return "older format, can't be opened by this plugin";
  if (state.kind === "ahead") return `ahead of this plugin: it has applied ${state.unknown.join(", ")}`;
  return null;
}

/**
 * Brings the database up to `migrations`: each missing migration in the code's order, each in its
 * own transaction with its name. Throws a `SchemaError`, having written nothing, for a database ahead of the code or older than it supports.
 */
export function migrate(db: DatabaseSync, opts: { migrations?: readonly Migration[]; now?: () => string } = {}): void {
  const migrations = opts.migrations ?? MIGRATIONS;
  const now = opts.now ?? (() => new Date().toISOString());
  const state = schemaState(db, migrations);
  const refused = refusal(state);
  if (refused) throw new SchemaError(refused);
  const applied = new Set(hasTable(db, "migrations") ? (db.prepare("select name from migrations").all() as { name: string }[]).map((r) => r.name) : []);
  for (const m of migrations) {
    if (applied.has(m.name)) continue;
    inTransaction(db, () => {
      db.exec(m.up);
      db.prepare("insert into migrations (name, applied_at) values (?, ?)").run(m.name, now());
    });
  }
}

function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec("begin");
  try {
    work();
    db.exec("commit");
  } catch (err) {
    db.exec("rollback");
    throw err;
  }
}
