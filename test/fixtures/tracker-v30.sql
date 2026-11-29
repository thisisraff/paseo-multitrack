-- The live tracker's schema at user_version 30 (FEAT-380), DDL only, from sqlite3 .schema. Its column order is not a fresh chain's.
CREATE TABLE tasks (
  id text primary key,
  title text not null,
  description text not null default '',
  track_id text not null,
  column_id text not null,
  project_path text not null,
  project_name text not null,
  workspace_id text unique,
  created_at text not null,
  updated_at text not null
, workspace_dir text, gate text, origin_agent_id text, origin_task_id text, origin_title text, origin_archived_at text, base_branch text, version_id integer, cleanup text, cleanup_detail text, pr_number integer, pr_url text, pr_state text, number integer, deploy_id text, workspace_kind text, wrapup_id text, archived_at text, park_state text, park_reason text, park_since text, pr_size text, pr_checks text);
CREATE TABLE task_agents (
  agent_id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  column_id text,
  role text not null,
  title text,
  state text not null,
  state_at text not null,
  last_message text
, provider text, outcome_kind text, outcome_message text, started_at text, wait_kind text, wait_message text, hook text, outcome_questions text, wait_questions text, wait_prompt text, reconciled_turn text, state_seq integer, outcome_stale integer, outcome_at text, wait_request text);
CREATE INDEX task_agents_task on task_agents(task_id);
CREATE TABLE events (
  id integer primary key autoincrement,
  task_id text not null references tasks(id) on delete cascade,
  at text not null,
  kind text not null,
  summary text not null,
  dedupe_key text unique
, link_kind text, link_id text, detail text);
CREATE INDEX events_task on events(task_id);
CREATE TABLE task_revisions (
    id integer primary key autoincrement,
    task_id text not null references tasks(id) on delete cascade,
    at text not null,
    author text not null,
    title text not null,
    description text not null
  );
CREATE TABLE meta (key text primary key, value text not null);
CREATE TABLE column_runs (
    id integer primary key autoincrement,
    task_id text not null references tasks(id) on delete cascade,
    column_id text not null,
    agent_id text not null,
    at text not null
  , requested_from text, return_to text, feedback text, resolution text);
CREATE INDEX column_runs_task on column_runs(task_id, column_id);
CREATE TABLE outcomes (
      id integer primary key autoincrement,
      task_id text not null references tasks(id) on delete cascade,
      column_id text not null,
      agent_id text not null,
      kind text not null,
      message text not null,
      at text not null
    , questions text);
CREATE INDEX outcomes_task on outcomes(task_id, column_id);
CREATE TABLE task_versions (
      id integer primary key autoincrement,
      task_id text not null references tasks(id) on delete cascade,
      at text not null,
      author text not null,
      title text not null,
      description text not null,
      kind text not null default 'edit'
    );
CREATE INDEX task_versions_task on task_versions(task_id, id);
CREATE TABLE task_attachments (
      task_id text not null references tasks(id) on delete cascade,
      name text not null,
      size integer not null,
      mime text not null,
      created_at text not null,
      primary key (task_id, name)
    );
CREATE TABLE snapshots (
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
CREATE INDEX snapshots_task on snapshots(task_id, id);
CREATE UNIQUE INDEX tasks_number on tasks(number);
CREATE TABLE deploys (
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
CREATE INDEX deploys_running on deploys(state, project_path);
CREATE TABLE wrapups (
      id text primary key,
      task_id text not null references tasks(id) on delete cascade,
      actions text not null,
      position integer not null,
      state text not null,
      detail text,
      agent_id text,
      run_id text,
      started_at text not null,
      updated_at text not null
    , results text, pending text);
CREATE INDEX wrapups_task on wrapups(task_id);
CREATE TABLE suggestions (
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
CREATE INDEX suggestions_task on suggestions(task_id);
CREATE TABLE desk_actions (
      id text primary key,
      task_id text not null references tasks(id) on delete cascade,
      action text not null,
      feedback text,
      column_id text not null,
      gate text,
      state text not null default 'open',
      decided_at text,
      created_at text not null
    , visit integer, detail text);
CREATE TABLE caller_tokens (token text primary key, agent_id text not null, created_at text not null);
