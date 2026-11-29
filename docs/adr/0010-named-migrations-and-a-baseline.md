# Named migrations and a baseline

Status: accepted (FEAT-380)

The schema was a chain of 30 migrations picked by a position counter (`user_version`), plus about 24 `ensure…` repairs that re-ran at every start. Both came from dogfooding on one shared database: task branches ran against the author's live tracker, each claimed the next counter value, and the repairs put back the columns a clash had skipped. On 2026-11-16 that nearly lost data. Branch code had raised the counter past `main`'s, so `main`'s next real migration (renaming Feature's `grilling` column to `define`) would have been skipped without an error. Nothing refused a database ahead of the code. A new user would also have replayed the author's whole history, run the repairs on every start, and got tables and columns nothing uses.

## Decision

- **Named migrations.** Each schema change has a permanent name, in `MIGRATIONS` in `server/schema.ts`. A `migrations` table records which names a database has applied and when. Opening applies the missing ones in the code's order, each in its own transaction with its name, so one listed before already-applied ones (a branch merged late) still runs. A shipped migration is never edited or renamed.
- **One baseline.** The first migration, `baseline`, is the whole schema a new tracker starts with: the old chain's version 30 without `task_revisions` and `tasks.cleanup` / `cleanup_detail`. The repairs are gone.
- **Ahead is refused.** A database holding a name the code doesn't know, or an old-format one above version 30, is **ahead**: the tracker opens in broken mode with the kind `ahead` and writes nothing, not even a backup. The way back is the newer code, or the pre-migration backup taken before that migration. There's no tool to forget a migration.
- **A one-time transition** moves the author's version-30 database onto the baseline, after its pre-migration backup and in one transaction: it drops the dead schema (and #90's `desk_actions`, which #90 recreates as a named migration), then checks the result against the baseline column by column, by name, since the repairs gave the author's `tasks` a different column order. A failed check rolls back and gives the "can't be opened" screen. An old-format database at any other version is refused as older format. A follow-up deletes the transition before the release.
- **The transition was deleted** (QUICK-401) once it had run: the author's database moved onto the baseline on 2026-11-16 at 19:01 UTC. Every old-format database, version 30 included, is now refused as older format and opens the screen of the kind `older`; the plugin at commit b4e7e48 or earlier still has the transition.
- Pre-migration backups are named after the last applied migration (`…-pre-migration-baseline`). Restore refuses an older-format backup or one ahead of the plugin before it touches anything.

## Considered options

- **Keep the counter, add an ahead check.** It would catch a database ahead of the code, but two branches would still claim the same number, so one's migration would be skipped on the other's database.
- **Keep the chain for existing databases.** Every new user would replay it and carry its dead tables, to serve one database that a transition can move once.
- **A "forget this migration" tool.** It would make ahead easy to clear, and just as easy to clear wrongly, leaving the schema and the record out of step. The pre-migration backup already covers the case.

## Consequences

- A branch with a migration in flight rewrites it as a named migration when it rebases. Running such a branch against the live tracker makes `main` refuse it until the branch merges or the backup is restored, so schema changes are tried on the QA app's throwaway daemon.
- Code from before FEAT-380 has no guard: it sees `user_version` 30, runs its repairs, which fail on the missing `task_revisions`, and shows its broken screen.
- Old-format backups (the author's from before 2026-11-16 19:01 UTC) can only be restored with a checkout of commit b4e7e48 or earlier.
