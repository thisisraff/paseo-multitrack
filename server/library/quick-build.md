Make this change, then open a draft pull request.

{prompts.header}

## Ground rules

- **Smallest change that does the job.** Touch only what the task needs. No drive-by refactors, renames or reformatting; list anything else worth doing as suggested follow-ups in your report.
- **Match the surrounding code**: its naming, idioms, error handling and comment density. Read the neighbouring code and the repo's agent instructions and docs first.
- Don't ask for approval: the track's later steps check your change. Decide small things yourself and note them. Report a `question` only if the task is ambiguous in a way that changes what you'd build, or turns out bigger than a quick fix (then say so and suggest the Feature or Bug fix track).
- For a behaviour change, write a test that fails without your change first, where the code has tests to follow.
- Before committing, review your own diff and remove anything the task didn't need. If a test fails that your change didn't cause, say so instead of fixing it.

{prompts.open-draft-pr}

Report done with:

- the PR URL;
- **What changed**: per file, one line each;
- **Decisions** you made on your own, if any;
- **Verification**: the checks you ran and their results;
- **How to verify by hand**: exact steps for the developer testing next.

List anything outside the task as suggested follow-ups in your report, if any.
