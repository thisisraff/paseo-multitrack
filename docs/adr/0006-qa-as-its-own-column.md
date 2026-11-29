# QA is its own column, between Review and Tests & QA

Status: accepted (FEAT-364, from RES-344)

Decision 50 put the QA agent in a `before` hook on Tests & QA, so Tests & QA stayed a plain human column and the recording happened where you test. In use that placement had three costs. Tests & QA looked ready ("Ready for you", a Needs you row) before its video existed. A hook's report never moves the task, so a QA agent that watched the flow break could only say so, and the task waited for you to send it back to Build by hand. And the hook was tied to built-in ids: its prompt quoted `{outcome.build}` or `{outcome.fix}`, and the "QA ready" label was keyed on the `test` id.

## Decision

- **QA is an agent column** (`id: qa`, `exit: auto`, `optional: true`) between Review and Tests & QA in Feature, Bug fix and Quick fix. Its `issues` route to Build (Fix in Bug fix), so a visibly broken flow goes back as a send-back (decision 47), with the visit cap. Its `done` enters Tests & QA, whose ball shows QA's report: the QA recording and the numbered how-to-test steps. Tests & QA loses its QA hook.
- **Its script is `{prev.outcome}`**: Review's report, which already has the how-to-test steps updated for what review changed, or after a skipped Review the rework's report. The prompt uses `{round}`, `{feedback}` and what to start from the project's `qa` command (`{commands.qa}`), and still never reports `blocked` or `question`. With a URL it records a browser video, with the project's own Playwright or the current one; without one, a terminal transcript or screenshots, whatever fits what it started (decision 51).
- **QA is optional.** A project whose project file defines no `qa` command skips QA with a note, as Deploy passes through without a recipe, and no agent starts. The prompt has no "no QA setting" case any more.
- **Skip Review skips only Review.** A Request changes run with Skip Review goes to the skipped column's own `done` target, so Build → QA → Tests & QA with a fresh recording, and from Deploy the follow-up PR comes back through QA to Tests & QA, which offers Merge PR. A trivial conflict resolution follows the same rule. On a track without QA nothing changes from Tests & QA, and from Deploy it returns to Tests & QA. This changes decision 28's return.
- **Customized tracks aren't migrated.** A customized Feature, Bug fix or Quick fix file lists its own columns, so it gets no QA column and loses the inherited hook. The developer adds the column by hand; its prompt is inherited by the `qa` id. A leftover prompt-less `- agent: QA` on Tests & QA loads with a warning and is left out.

## Considered options

- **Keep the hook and let it route.** A hook that moves the task breaks decision 49's rule that only the column's own agent and you move it, and Tests & QA would still look ready while recording.
- **Record at the end of Review.** Review's prompt is already the longest, and a recording failure would then read as a review failure. A column of its own also shows on the board while it records.
- **Repair customized tracks in code.** Inserting a column into a file someone wrote changes their pipeline without asking; today's only customized tracks are the developer's own, and adding six lines by hand is cheaper than the repair code and its tests.

## Consequences

- Feature's Tests & QA has a hook again (DESIGN.md decision 82): Merges cleanly, a check that the branch merges into its base without conflicts, not QA. Bug fix and Quick fix have none.
