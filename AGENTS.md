# Multitrack (Paseo plugin `multitrack`)

A Kanban for coding-agent work, built as a Paseo plugin. The product is called Multitrack, and its plugin id, data folder, project file and MCP server are all named `multitrack` (DESIGN.md decision 81); Paseo's sidebar item says Multitrack. A task (card) moves through a track's steps, and steps can start agent sessions. The product brief is [docs/brief.md](docs/brief.md); [README.md](README.md) is the user-facing overview, with the guides in `docs/`: [getting started](docs/getting-started.md), [the project file](docs/project-file.md) and [tracks](docs/tracks.md). [DESIGN.md](DESIGN.md) has the glossary (task, step, track, board, workspace, agent) and the numbered design decisions. Read the glossary before naming things.

When DESIGN.md, an ADR or CONTEXT.md disagrees with the code, follow the code and point out each disagreement in your report.

We dogfood on this repo: tasks for this repo are run by the plugin itself, so the agent reading this may be a step agent in a task worktree, on any provider.

## Commands

- `npm run typecheck`: `tsc --noEmit` over the whole project.
- `npm test`: every `test/**/*.test.ts` and `test/**/*.test.tsx` with `node:test`. One file: `node --test test/workflow.test.ts`; a client test needs the loader too: `node --import ./test/client/register.ts --test test/client/TaskCard.test.tsx`.
- Node 24 (`.nvmrc`). CI (`.github/workflows/ci.yml`) runs typecheck and tests on every PR. Run both before you call a change done.

## Layout

- `client/`: reach the DOM only through `client/web.ts`, and gate platform-specific UI on `Caps` (`client/platform.ts`).
- `shared/`: imported by both sides, so keep it free of `node:*` and React Native imports.
- `test/client/`: don't hand DOM nodes to `assert.equal`/`deepEqual`: a failure inspects the whole happy-dom window and stalls for half a minute, so write `assert.ok(!screen.queryByText(…))` or compare with `===`.

## Code conventions

- Tests and the server run as TypeScript with Node's type stripping, with no build step. So:
  - Import local files with their extension (`./store.ts`, `./TaskCard.tsx`).
  - Use `import type` / `type` specifiers for types (`verbatimModuleSyntax`).
  - Don't use enums, namespaces or constructor parameter properties (`erasableSyntaxOnly`).
- `noUncheckedIndexedAccess` is on. Narrow indexed reads; use `!` only where the index is known to be valid.
- Plugin RPC method names must match `/^[a-z][a-z0-9._-]*$/` (e.g. `task.create`, `attachment.upload-begin`).
- Schema changes: append a named migration to `MIGRATIONS` in `server/schema.ts` ([ADR 0010](docs/adr/0010-named-migrations-and-a-baseline.md)). Never edit or rename a shipped one. Try a schema change on the QA app's throwaway daemon (`scripts/qa-app.mjs`), never by repointing the live plugin: a migration that reaches the live database before it merges makes `main` refuse that database as ahead. A branch with a migration written in the old style (an entry in the old chain, an `ensure…` repair) rewrites it as a named migration when it rebases; #90's `desk_actions` becomes `desk-actions`.
- Step prompts (the shipped library in `server/library/`, the templates in `server/templates/`, track YAML) run unattended on any provider. They must be self-contained and never invoke skills or provider-specific tools (decision 23). After editing a file in `server/library/` or `server/templates/`, run `node scripts/embed-shipped.ts`: the plugin reads them from `server/shipped.json`, because Paseo's host can't give it its own folder.
- Comments explain why, in plain sentences, like the existing code. Don't narrate what the code does.

## Task steps

The built-in tracks' prompts carry no repo's conventions (DESIGN.md decision 74): they say to follow this file. This repo's are:

- **Defining a task** (Define): use the glossary in [CONTEXT.md](CONTEXT.md) and DESIGN.md's. When a term is resolved, add it to CONTEXT.md right away (a glossary only, no implementation details). Offer an ADR in `docs/adr/` only for a decision that is hard to reverse, surprising without context, and the result of a real trade-off. Those doc files are the only files Define may change here.
- **Planning and building**: use CONTEXT.md's vocabulary in plans, test names and interfaces.
- **Rebasing**: renumber any DESIGN.md decision whose number the base branch has already taken, and update its references.
- **Checks**: `npm test` and `npm run typecheck` (see Commands).
- **Review**: an extra reviewer from another provider (e.g. Codex) is optional. The multi-agent loop in [docs/examples/review-loop.md](docs/examples/review-loop.md) is an example. This repo's tracks use it as their Review prompt: the author's track files override Review with it, with Codex as the extra reviewer.

## QA recordings of this repo

The QA step records this repo's web app as a browser video through the project's QA setting (DESIGN.md decision 51). This repo's is `commands.qa` in [.paseo/multitrack.yaml](.paseo/multitrack.yaml).

`scripts/qa-app.mjs` needs the Paseo desktop app in `/Applications` (it uses its `paseo` CLI and web build; `PASEO_BIN` and `PASEO_WEB_DIST` override them). It also registers the checkout as a project of the throwaway daemon, so its settings screen and New task list it. `--video <file>` attaches a video to the seeded Tests & QA task, to show a video card.

## Deploying this repo

Deploy runs the project's `commands.deploy` in the main checkout once you confirm it (DESIGN.md decisions 43 and 56). For this repo it pulls merged main into the main checkout and makes the live plugin run from it, even if the plugin was repointed at a task worktree. The command is `commands.deploy` in [.paseo/multitrack.yaml](.paseo/multitrack.yaml), read from the main checkout, so a change to it applies from the next deploy after it's pulled.

`scripts/deploy-plugin.sh` uses the `paseo` CLI of the Paseo desktop app (`PASEO_BIN` overrides it) and `jq`. After changing it, run `scripts/test-deploy-plugin.sh`: it deploys against a throwaway daemon and never touches the live one.

## Publishing

The plugin is published to npm as `paseo-multitrack`, and listed in Paseo's directory from that package (the registry pins a version and opens its own update PR for each new one).

- The directory listing comes from the package: `name`, `description`, `icon` and `media` in `paseo-plugin.json` (the first image is the card), and `OVERVIEW.md` as its page. The registry's validator rejects an overview that contains an install command, and `test/package.test.ts` checks that and that the media ship.
- `npm-shrinkwrap.json` is this repo's lockfile, and it's published: Paseo installs the runtime dependencies from it. After changing a dependency, `npm install` updates it.
- To release: set the version with `npm version <version> --no-git-tag-version` (it updates `package.json` and `npm-shrinkwrap.json`), set `PLUGIN_VERSION` in `server/mcp.ts` to match (`test/package.test.ts` checks the three agree), run `npm run typecheck`, `npm test` and `npm pack --dry-run --ignore-scripts`, then `npm publish --access public` from a clean `main`, and tag the commit `v<version>`.

## Restoring the tracker

Multitrack backs itself up daily and before every schema migration, into `~/.paseo/plugin-data/multitrack/backups/` (DESIGN.md decision 65). From a checkout of this repo:

- `node scripts/restore-tracker.mjs` lists the backups: time, kind, task count, attachment count, database size.
- `node scripts/restore-tracker.mjs <backup>` disables the plugin, sets the current database, attachments, tracks, prompt library and host settings aside in `backups/before-restore-<stamp>/`, puts the backup in place, re-enables the plugin, and prints the tasks only the replaced database had, the undo command (the same script pointed at the before-restore copy), and to reload the board, which stays on "This plugin surface is unavailable." otherwise.
- The list marks a backup this plugin won't open, "older format, can't be opened by this plugin" (any old-format one, version 30 included; restore those with a checkout of commit b4e7e48, the last with the transition onto the baseline) or "ahead of this plugin", and the script refuses it before it touches anything.
- It can't bring back or remove work outside Multitrack: worktrees, branches and sessions of tasks created after the backup stay, and an agent running on such a task loses its task. Running sessions lose Multitrack's tools for the few seconds the plugin is disabled.
- After changing the script, run `scripts/test-restore-tracker.sh`: it restores and undoes against a throwaway daemon and never touches the live plugin's data.

## Workflow

- Do branch work in a git worktree, not by switching branches in the main checkout: `git worktree add ../paseo-multitrack-<branch> -b <branch>`, then `npm install` there. The live plugin loads from the main checkout, so it must stay on a clean `main`.
- When you work around a gap in Paseo or its plugin SDK, note it in your report: the developer collects them to propose upstream.
- Don't repoint the installed plugin at your worktree without asking. Other task sessions may be using the live plugin. If you couldn't check a change in the running app, say so.
- Write tests first for behavior changes in `server/` and `shared/`. Check that a new test fails before you make it pass.
- Record a design decision in DESIGN.md only when it is hard to reverse or surprising. A new decision gets the next number, at the end. To change an existing decision, edit its text in place so it says what is true now and keep its number. Don't add *Changed:* lines or "Revised by" notes: git and the ADRs in `docs/adr/` keep the history. If the decision you edit still has a *Changed:* line, fold what it says into the text and drop the line. A big reversal also gets an ADR. A decision gives way to the developer's instruction or the task card: do what was asked, say which decision it changes, and update it in the same change. `test/design-doc.test.ts` checks the numbering, the references and the absence of revision notes.
- Commits: an imperative, sentence-case summary ("Add create_task MCP tool for every Paseo agent"). Fixes from review rounds use `fix(review): <finding-slug> — <what changed>` (`fix(review-nits): …` for nits).
- PR descriptions have the sections Summary, Changes, Deviations from the plan, and Verification. In Verification, give the typecheck and test results, and list what wasn't checked in the running app.
