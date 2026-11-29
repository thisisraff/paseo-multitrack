import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The live tracker's schema at user_version 30, the old counter format's last version, which this plugin refuses as older. */
export const V30 = readFileSync(join(import.meta.dirname, "fixtures", "tracker-v30.sql"), "utf8");

/** The author's old-format database at `version` (30 unless set), with one task, FEAT-1. */
export function writeV30(dbPath: string, version = 30): void {
  const db = new DatabaseSync(dbPath);
  db.exec(V30);
  db.exec(`pragma user_version = ${version};
    insert into tasks (id, title, track_id, column_id, project_path, project_name, created_at, updated_at, number)
      values ('tsk_1', 'One', 'feature', 'backlog', '/repo', 'repo', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 1);`);
  db.close();
}
