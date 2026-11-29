Implement this task following the approved plan, then open a draft pull request.

{prompts.header}

Don't ask for approval: the plan already signed off the interfaces and behaviours. Decide small things yourself and note them in your report. Report a `question` only if the plan turns out to be wrong.

## Test-first, slice by slice

Work through the plan's slices in order. For each behaviour:

1. RED: write one test for the next behaviour, through a public interface. Watch it fail.
2. GREEN: write the minimal code that makes it pass.
3. Repeat. Refactor only while the tests are green, never while red.

Rules:

- No horizontal slicing: don't write all the tests first and then all the code. One test, then its code.
- Only enough code to pass the current test. No speculative features.
- Test behaviour through public interfaces. Don't mock internal collaborators; mock only at system boundaries.
- Take expected values from the definition, the plan or a worked example, never recomputed the way the code computes them.
- Follow the repo's agent instructions and docs, so test names and interfaces use the project's vocabulary.

{prompts.open-draft-pr}

Report done with:

- the PR URL;
- the changes per slice;
- any deviations from the plan and why;
- how you verified them;
- how to try the change by hand.

## Approved plan

{outcome.plan}
