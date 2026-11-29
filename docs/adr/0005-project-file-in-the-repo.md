# A project's QA setting and deploy recipe live in its repo

Status: accepted (FEAT-241)

Decision 43 kept deploy recipes in the tracker's data folder, outside the repo, so a task's agents couldn't change the command that ships their own work. Decision 51 kept QA settings in a Paseo plugin setting. Neither had a copy anywhere else. On 2026-10-31 a hand repoint of the live plugin (`plugin remove` + `plugin install`) deleted the QA setting and the default modes with no way to restore them, and Tests & QA then reported "no QA setting for this project". The values belong to the project, so git should keep them.

## Decision

- A project keeps both in `.paseo/multitrack.yaml`, the **project file** (CONTEXT.md). You change them by editing and committing the file; the settings screen only shows it.
- **Deploy, and its check, read only the main checkout's file, as it sits on disk.** That's where the command runs, and the tracker never pulls. So a change merged by a PR applies from the next deploy, and an unmerged branch can't change the command that ships it. This keeps decision 43's reason while giving up its means: what protects the command is which copy is read, not where the file lives. An agent working directly on the main checkout could still edit the file, which is why every deploy still shows its exact command before it runs; the deploy check isn't confirmed, so that agent could also set it.
- **QA reads the task's worktree's file**, falling back to the main checkout's when the worktree has none. Its command runs in the worktree, so the branch's version is the one that matches.
- **The old host values are dropped**, with no migration and no fallback. A project with no file gets a manual Deploy step and no QA recording. The tracker leaves the old recipes folder alone and doesn't read it.
- **Host-wide settings** (session defaults, Merge PR's delete-branch choice) stay on the host, in a file in the plugin's data folder (decision 69), which `plugin remove` doesn't delete.

## Considered options

- **Keep the host values and back them up.** Backups cover the data folder, and Paseo's plugin settings live outside it. Copying them around the repoint is what `deploy-plugin.sh` did (BUG-69), and a hand repoint skipped it. It would also keep values that belong to a project out of its history.
- **Read the deploy section from the task's branch.** An unmerged branch could then change the command that ships it, which decision 43 ruled out.
- **Fall back to the main checkout when the worktree's file is broken, or has no `qa` section.** A branch couldn't then remove its own setting, and a typo would silently record with another version's command.
