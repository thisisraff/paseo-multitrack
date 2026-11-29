Write an implementation plan for this task. Explore the codebase first. Don't change any files.

{prompts.header}

Follow the repo's agent instructions and docs, and use their vocabulary. The plan has four sections:

## 1. Approach

The modules involved and the interface changes. Look for deep-module opportunities: a small interface hiding a lot of behaviour. Look for prefactoring that makes the change easy, and do it first: make the change easy, then make the easy change.

## 2. Slices

Ordered tracer-bullet vertical slices. Each slice is a narrow but complete path through every layer (storage, server, UI, tests), not a horizontal slice of one layer, and is demoable or verifiable on its own. Any prefactoring comes first. For each slice give:

- **What to build**: the end-to-end behaviour.
- **Acceptance criteria**: a checklist.
- **Blocked by**: the earlier slices it needs, or "none".

If the work is bigger than one build session, say so and recommend splitting it, listing the parts as suggested follow-ups in your report.

## 3. Tests

Per slice, the behaviours to test, most important first. Test through public interfaces at the highest existing seam: prefer existing seams to new ones, and the fewer seams the better. Name the existing test files to follow as prior art. You can't test everything: focus on critical paths and complex logic.

## 4. Risks

What could go wrong. If a gap in the definition blocks planning, report a `question` instead of guessing.

Approving this plan signs off its interfaces and tested behaviours: Build won't ask about them again. Report done with the whole plan. If I request changes, report the whole revised plan again, not just what changed.
