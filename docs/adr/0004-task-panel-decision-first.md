# The Task panel leads with the decision

Status: accepted (FEAT-234)

The Task panel sits beside a session, so it's where you usually decide what happens next to a task. Decision 62 gave it the same hierarchy as the board's detail pane: the header with a `Track › Column` line, then the Your move card holding the status, the report folded to about 8 lines, the hooks and, under a divider at the bottom, the decision; then Sessions with a toolbar, the reference rows with a Column row, and a footer. The decision you came for was the last thing in the card, below material you read only sometimes. Buttons came in outline, accent-outline and danger-outline kinds beside filled ones, so several looked equally loud. Confirmations took four forms (an "Are you sure?" panel for Merge and Deploy, a confirm step for Delete, "Replace your draft?", a plain second click), and helper sentences under buttons explained what each one would do. Open session had five homes in the panel, and Request changes, Keep planning and Reject were three different forms.

A design handoff proposed a decision-first panel. We take it, with a few changes, and record the result in decision 62.

## Decision

- **Your move comes first and is the only container**: a status line, one headline sentence, one filled primary and at most two secondaries. The latest report, the checks, follow-ups, sessions and details follow it, separated by space instead of boxes.
- **The header places the task in its track** with a flow strip, one segment per column, instead of a Column row. Moving goes through ⋯ More, which also holds New session, New follow-up, Archive and Delete task. There's no footer.
- **Four button roles** (primary, secondary, quiet, destructive) replace the outline kinds across the plugin, and filled danger appears only inside a confirmation.
- **One confirmation pattern, confirm in place**: a strip that takes the place of the action row, with Cancel and the verb. It covers every action that's costly or hard to take back (Merge, Deploy, Reject, Delete and the rest listed in decision 62). Moves you can make again (Done with, Approve, Request changes, Archive) stay one click, acknowledged by a toast.
- **One Request changes form** for Request changes, Keep planning and Reject, showing only the routes the task's step already has.
- **The board's detail pane shows the same page**, with Close beside ⋯ More instead of the back link. (The panel's Needs you pill has since gone: Paseo's sidebar lists what needs you.) A first cut kept the pane's old layout and shared only Your move; side by side, the two looked like different products, so the pane moved onto the page too.
- **The session rows are the panel's only way into a session.** A wait the tracker can't answer marks its session's row, and the headline says to answer it there.
- **On a phone the decision docks to the bottom** while the rest scrolls.

## Considered options

- **Keep decision 62's hierarchy and restyle it.** Cheaper, but the problem was the order, not the paint: the decision stayed below the report and the hooks.
- **Undo instead of confirming reversible moves** (the handoff's rule: "✓ Moved to Deploy · Undo" for 8 s). Rejected for now. An undo of a move would have to stop the agents the move started and restore the column runs it recorded; the acknowledgement toast and moving back by hand cover it today.
- **The wide two-column pane** (main column plus a 280 px rail from 640 px). Out of scope: the page stays one column at any width.
- **A deploy progress bar and step log.** Out of scope: the deploy runner doesn't stream output (decision 43), so a running deploy shows its status, the elapsed time and Stop deploy.
- **Checks and diff stats on the PR chip.** Out of scope: the tracker doesn't fetch them yet (FEAT-2), so the chip shows the PR's number and state.
- **Copy link in ⋯ More.** Rejected: a task has no link to copy.

## Consequences

- The panel and the pane are one page, so a change to it is made once.
- Labels changed: Merge's secondary is "Done without merging", Retry became Reload deploy info, Redeploy… or Retry wrap-up, Accept recommended became Use recommended, and Cancel is the only never-mind.
- Done's wrap-up buttons left the hook row for Your move, so a held or failed Done is visible without opening anything.
- The panel lost its hook-row and earlier-run session icons, its Open session button, its timeline links and its split Start button; their jobs moved to the session rows and to ⋯ More › New session.
