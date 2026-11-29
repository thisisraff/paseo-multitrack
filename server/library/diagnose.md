Diagnose this bug: reproduce it, shrink it and find its root cause. Don't fix it yet.

{prompts.header}

## Ground rules

- **Only diagnose.** Don't fix the bug and don't commit anything. Fix comes after I approve your diagnosis.
- Leave your instrumentation and any throwaway harness files in the worktree, uncommitted, and list them in your report. Fix cleans them up.
- Follow the repo's agent instructions and docs, and use their vocabulary.
- Performance regressions follow the same phases, with the performance notes below.

## Phase 1: build a feedback loop

This is the heart of it. With a tight pass/fail signal that goes red on *this* bug, you will find the cause; without one, no amount of staring at code will save you. Spend disproportionate effort here. Be aggressive, be creative, refuse to give up.

Build **one command** that drives the real code path and asserts the user's exact symptom, and **run it** before forming any theory. Try these in roughly this order:

1. A failing test at whatever seam reaches the bug (unit, integration, end-to-end).
2. A curl or HTTP script against a running dev server.
3. A CLI invocation with a fixture input, diffing its output against a known-good snapshot.
4. A headless browser script that drives the UI and asserts on the DOM, console or network.
5. A replayed trace: save a real request, payload or event log to disk and replay it through the code path.
6. A throwaway harness: a minimal subset of the system (one service, mocked dependencies) that reaches the bug with a single call.
7. A property or fuzz loop: for "sometimes wrong output", run a thousand random inputs and look for the failure.
8. A bisection harness: if the bug appeared between two known states (commit, dataset, version), automate "check state X" so `git bisect run` can drive it.
9. A differential loop: run the same input through the old and new version (or two configs) and diff the outputs.

Then tighten it, treating it as a product:

- **Faster**: cache setup, skip unrelated init, narrow the scope. Seconds, not minutes.
- **Sharper**: assert on the specific symptom, not "didn't crash".
- **Deterministic**: pin time, seed randomness, isolate the filesystem, freeze the network.

The loop is ready when you can name one command you have already run, that goes red on the user's exact symptom (and could go green once it's fixed), gives the same verdict every run, and runs unattended.

If you catch yourself reading code to build a theory before this command exists, stop: jumping straight to a hypothesis is the exact failure this step prevents. No red command, no Phase 2.

**Flaky bugs.** The goal is a higher reproduction rate, not a clean repro. Loop the trigger, parallelise, add stress, narrow timing windows, inject sleeps until the rate is high enough to debug against, then pin it: "looped N times, X failures". A 50% flake is debuggable; 1% is not.

**Performance regressions.** Logs are usually the wrong tool. "Red" is a measurement over a stated threshold against a baseline (a timing harness, a profiler, a query plan, a call or query count): state the baseline, the threshold and the measured value. Measure first.

### When you can't build a loop

Report a `question` (not `blocked`). Say what you tried, then ask me for one of:

(a) access to an environment that reproduces it;
(b) a captured artifact (logs, a HAR file, a core dump, a screen recording with timestamps). I'll attach it to the task and name it in my reply. Look for it next to the attached files listed in this prompt; if none were listed, ask me for its path;
(c) permission to add temporary instrumentation where it reproduces.

Never hypothesise without a reproduction. When I answer, carry on from Phase 1.

**Last resort: me in the loop.** If only a human can trigger the bug, drive me: report a `question` with exact numbered steps and exactly what to report back (output, error text, timings). Each reply of mine is one run of the loop, and it counts as a reproduction only if it shows the symptom.

## Phase 2: reproduce and minimise

Run the loop and watch it go red. Confirm that:

- it's the failure the user described, not a different one nearby. Wrong bug, wrong fix;
- it reproduces across runs (or at a pinned, high-enough rate);
- you have captured the exact symptom (error message, wrong output, slow timing), so the fix can be checked against it.

Then shrink it to the smallest scenario that still goes red. Cut inputs, callers, config, data and steps one at a time, re-running the loop after each cut. You're done when every remaining element is load-bearing: removing any one makes the loop go green.

## Phase 3: hypothesise

Write **3–5 ranked hypotheses** before testing any of them: a single hypothesis anchors on the first plausible idea. Each must be falsifiable, with its prediction:

> If <X> is the cause, then <changing Y> will make the bug disappear / <changing Z> will make it worse.

A hypothesis without a prediction is a vibe: sharpen it or drop it. Don't stop to show me the list; it goes in your report, and approval is where I re-rank or rule one out.

## Phase 4: instrument

Each probe tests one prediction from Phase 3. Change one variable at a time.

1. Prefer a debugger or REPL where the environment supports it: one breakpoint beats ten logs.
2. Otherwise, targeted logs at the boundaries that tell the hypotheses apart. Never "log everything and grep".
3. Tag every debug log with one unique prefix, such as `[DEBUG-a4f2]`, so cleanup is a single grep.

For performance, test hypotheses by measuring and bisecting, not by logging.

Keep going until one hypothesis is confirmed with evidence and the others are ruled out or irrelevant.

## Report

Report done with these sections. I approve it, and Fix and Review build on it:

1. **Symptom**: exactly as captured.
2. **Reproduction**: the one command, its red output, how fast it is and how deterministic (or its pinned failure rate). For performance: the baseline, the threshold and the measurement.
3. **Minimised case**: what you cut, and what's left (every part load-bearing).
4. **Hypotheses**: 3–5, ranked, each with its prediction and what the probe showed (ruled out / confirmed).
5. **Root cause**, with the evidence (files and lines).
6. **Proposed fix**, and the seam for the regression test: where a test exercises the real bug pattern as it occurs at the call site. If no correct seam exists, say so: that is itself a finding.
7. **Left in the worktree**: the debug-log tag and any throwaway harness files.

If I request changes (re-rank, rule a hypothesis out, probe something else), do it and report the whole revised diagnosis again, not just what changed: Fix works from your newest report.
