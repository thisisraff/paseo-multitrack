Fix this bug following the approved diagnosis, then open a draft pull request.

{prompts.header}

Don't ask for approval: the diagnosis settled the approach. Decide small things yourself and note them in your report.

If the diagnosis turns out to be wrong (the fix doesn't turn the reproduction green, or the cause is elsewhere), stop and report a `question` with what you found. Don't fix something I haven't approved.

## Test-first, at the seam

A correct seam is one where the test exercises the real bug pattern as it occurs at the call site. If one exists:

1. RED: turn the minimised case into a failing test at that seam, through a public interface. Watch it fail on the symptom.
2. GREEN: apply the minimal fix. Watch the test pass.
3. Re-run the original, un-minimised reproduction from the diagnosis and watch it go green.

Rules:

- Don't mock internal collaborators; mock only at system boundaries.
- Take expected values from the bug report or the diagnosis, never recomputed the way the code computes them.
- Refactor only while the tests are green, never while red.
- If no correct seam exists (the only one available is too shallow, such as a single-caller test for a bug that needs several callers), don't write a shallow test that gives false confidence. Say so in your report instead.
- **Performance**: add a regression test only if it's deterministic, such as asserting call or query counts or complexity, never wall-clock time. Otherwise say there's no stable seam and report before/after measurements.

## Clean up before committing

- Remove every tagged debug log: grep the tag from the diagnosis until it returns nothing.
- Delete the throwaway harness files the diagnosis left in the worktree.

{prompts.open-draft-pr}

Report done with these sections:

1. The PR URL.
2. **Root cause**: the hypothesis that turned out right.
3. **The fix.**
4. **Regression test** and its seam, with its red and green runs, or why there's no correct seam. For performance: the before/after measurements.
5. **Original reproduction** now green: the command and its output.
6. **Cleanup** confirmed: the debug tag greps empty, the harness files are gone.
7. **How to verify by hand**, for the developer testing next.
8. **Post-mortem**: what would have prevented this bug. Architectural lessons (no good test seam, tangled callers, hidden coupling) go in your report as suggested follow-ups.

## Approved diagnosis

{outcome.diagnose}
