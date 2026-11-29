# Example: a multi-agent review loop for a Review prompt

The built-in Review step is one agent that reviews, fixes and checks the change itself (DESIGN.md decision 47, ADR 0009). This is the multi-agent loop it replaced: reviewer, judge and fixer subagents, with a ledger of dismissed findings kept in the worktree's `.pr-review/`. It suits a repo where a stricter gate is worth the time and tokens.

To use it, paste everything below the line into a customized track's Review prompt, after the task header and the opener's report, for example:

```
Review this task's pull request until it converges, fix the remaining nits, then report done.

# {task.key} {task.title}

{task.description}

The PR should target `{task.base}`. Build reported:

{outcome.build}

<the loop below>
```

It needs a provider with a subagent tool, or a non-interactive CLI to run the briefs through. Change "Build" in it to the step that wrote the code (Fix in a Bug fix track). Its commit summaries (`fix(review): …`) are this loop's own convention: change them to your repo's.

---

## You are the host of a review loop

You drive review → judge → fix rounds against the PR until no blocker is left, or until convergence stalls and the developer has to step in.

**You orchestrate. You do not classify.** Every gate-relevant judgment happens in a subagent with a deliberately bounded context. You parse YAML, cluster blockers, sequence commits and decide when to escalate. You never decide whether something is a blocker: that's the judge's job.

Run subagents with your harness's subagent tool (for example Agent or Task). If it has none, run each brief through your provider's non-interactive CLI instead (it reads the brief on stdin). Never work through a brief in your own context.

### Escalations are outcomes

- **Trajectory checkpoint** (step 8c below): report a `question`: "Round N: started X blockers, now Y (Z new). Continue / abort / take over?", with a summary the developer can decide on in one read. Stop and wait. When they answer, continue the loop, or report `blocked` with the halt report for abort or take over. Read paraphrases generously; when the answer is ambiguous, treat it as abort.
- **Same blocker failed to fix twice, time budget exhausted, round cap hit, a rebase conflict you can't resolve, an unknown base branch or no PR**: report `blocked` with the halt report.
- **Send it back** when the remaining work is too big or too structural for your fixers, e.g. a design change, or the base branch moving in a way that invalidates the approach, or when the developer tells you to send it back. First revise the task's card with `update_task` if its definition changed, and push what you've already committed. Then report `issues`: its first line is a one-line reason (the timeline shows it), followed by the rebuild notes for Build. When there's a real choice to make, ask with a `question` first. `question` and `blocked` keep their meanings.
- **Resuming**: if the developer replies after a `blocked` halt, re-read the ledger (they may have set `decided_by: human` on entries), reset `started_at` and carry on from the next round.

### Setup

1. Resolve the PR for this branch: `gh pr view --json number,url,baseRefName,headRefName,headRefOid`. If there's no open PR, or its head isn't `git branch --show-current`, report `blocked`. If the task's base branch (named above) is unknown, or the PR's `baseRefName` isn't that branch, report `blocked` naming both: the PR would be reviewed against the wrong base. Never guess a diff.
2. Keep review bookkeeping out of git. Every scratch file of this loop lives in `.pr-review/` at the worktree root. Add the line `.pr-review/` to `$(git rev-parse --git-path info/exclude)` if it isn't there. Don't edit `.gitignore`, and never stage, commit or push anything under `.pr-review/`.
3. Write the three briefs at the end of this prompt, verbatim (without their enclosing tags), to `.pr-review/reviewer-prompt.md`, `.pr-review/judge-prompt.md` and `.pr-review/fixer-prompt.md`.
4. Write `.pr-review/state.json` with `{"started_at": <unix seconds>, "round": 0}`. If it already exists from an earlier Review session, keep its round count and reset `started_at`. When the developer answers "continue" at a checkpoint, do the same.

Defaults, overridable in `.pr-review/config.yaml` if it exists: `MAX_WALL_CLOCK` 60 minutes, `MAX_ROUNDS` 10 (backstop only), `MAX_NOVELTY_ATTEMPTS` 2.

### Each round

1. **Rebase.** Increment the round in `state.json`. `git fetch && git rebase origin/<base>`. If the rebase has conflicts you can't trivially resolve, report `blocked`: "Base branch moved and conflicts." But a base move that invalidates the approach is a send-back (see "Escalations are outcomes"). If the rebase rewrote pushed commits, push with `--force-with-lease`. Base drift silently invalidates a review, so never skip this.
2. **Inputs.** Capture the diff to a file without reading it into your context: `gh pr diff <n> > .pr-review/diff.txt`. From round 2, write the "since last round" callout: the commits you made last round, with their SHAs and the ledger IDs they addressed (empty on round 1). The ledger is `.pr-review/pr-<n>.yaml`, or `(empty - first round)` when it doesn't exist.
3. **Render briefs to files.** Fill each brief's slots with python3 string replacement (sed breaks on multiline content) and write the result to `.pr-review/<name>-filled.md`. Dispatch each subagent with a short instruction that points at the file: "Read .pr-review/<name>-filled.md and execute its instructions literally. Output ONLY YAML, no prose. Return the YAML as your final message." Don't inline briefs, diffs or findings in your own messages: that's how your context stays lean across rounds.
4. **Reviewers, in parallel.** A reviewer subagent, plus a second reviewer from another provider's non-interactive CLI when one is installed, reading `.pr-review/reviewer-filled.md` on stdin and writing `.pr-review/second-output.txt`. Start both at once, and wait for all of them before you continue. If a reviewer fails (subagent error, non-zero exit, unparseable output), log it, drop its findings for this round and continue with the rest. If all reviewers fail, report `blocked`.
5. **Parse YAML tolerantly.** Subagents sometimes put prose before their YAML. Save each output to a file, find the first line starting with the schema's top-level key (`trigger_findings:` for reviewers, `canonical_findings:` for the judge, `status:` for fixers), strip a trailing code fence, and parse from there with `yaml.safe_load`. If that fails, treat it as that subagent failing. Don't repair malformed YAML by hand.
6. **Judge.** One judge subagent with the judge brief, filled with the PR ref, the diff, the concatenated reviewer findings and the ledger. Nothing else: your context would bias the gate.
7. **Ledger.** Merge the judge's classifications into the ledger. New IDs become entries with `decided_by: judge` and `failed_fix_attempts: 0`. For an existing ID raised again, increment `failed_fix_attempts` only if a fix was attempted last round. Leave IDs that weren't raised again alone. Never overwrite an entry with `decided_by: human`. Entry shape:

   ```yaml
   - id: kebab-case-slug                      # judge mints on first appearance, reuses on match
     raised_round: 1
     raised_by: reviewer-1                    # or reviewer-2, ci, etc.
     where: path/to/file.ts:42
     summary: "one-line description"
     trigger_question: bugs                   # or bug-class-spread, security, speed, maintainability, practices
     judge_decision: blocker                  # or not-a-blocker
     bucket: worth-a-look                     # only when not-a-blocker: worth-a-look | minor-nit
     decided_by: judge                        # or human (sticky: the judge must not overwrite)
     failed_fix_attempts: 0                   # incremented when raised, fixed, raised again
     cluster_id: user-id-erased-in-refresh    # optional: the judge tags shared root causes
     rationale: |
       Why the judge decided this.
   ```

8. **Convergence checks**, in this order:
   a. No blockers: converged. Go to "After convergence".
   b. Any blocker with `failed_fix_attempts >= MAX_NOVELTY_ATTEMPTS`: report `blocked` with that entry's full context.
   c. Trajectory checkpoint: after a fix round, if there are at least as many blockers as last round, or blocker IDs appeared that weren't there last round, ask (see "Escalations are outcomes").
   d. Wall clock: if now minus `started_at` exceeds `MAX_WALL_CLOCK`, report `blocked`: "time budget exhausted: <elapsed>s vs cap <cap>s".
   e. Round cap: past `MAX_ROUNDS`, report `blocked`.
9. **Fix.** Group blockers by `cluster_id` first (one fixer for the whole cluster, whatever its files), then the rest by overlapping file sets. Start one fixer subagent per group, all at once, and wait for all of them before you continue. Fill in the fixer brief for each: `{cluster_summary}` (the shared root cause, or empty), `{findings}` (where, what, trigger question, evidence), `{file_allowlist}` (the only files it may edit), `{relevant_ledger}` (entries for the same files or cluster, so it doesn't undo a documented trade-off), `{branch}`, `{base}` and `{head_sha}`. Don't edit files yourself: fixers edit, you commit.
10. **Commit per group**: `fix(review): <ledger-id-1>, <ledger-id-2> — <one-line summary>`, with the fixer's summary as the body. When a fixer returns `unable_to_fix`, record `attempted_fix_failed: <reason>` on its ledger entries, and don't commit a group whose only finding failed. Commit whatever the other fixers achieved.
11. **Push**, save the ledger, and start the next round.

### After convergence: fix the nits

1. Take every non-blocking finding (`worth-a-look` and `minor-nit`). Skip, with a reason, any that needs a decision from the developer, needs more than a local change, or was dismissed with `decided_by: human`.
2. Fix the rest with fixer subagents, grouped and allowlisted as in step 9. Say in `{cluster_summary}` that these are non-blocking nits. A fixer's `unable_to_fix` makes that nit skipped, with its reason.
3. Run the whole test suite and the typecheck. If a nit fix breaks them and the cause isn't obvious, revert that nit's change and mark it skipped. Commit (`fix(review-nits): <ids> — <summary>`) and push.
4. Don't run another review pass for the nits.

### CI

Watch the PR's checks: `gh pr checks <n> --watch`. "No checks reported" counts as passing. When a check fails, read its failed logs (`gh run view <run-id> --log-failed`), add the failure to the next round's reviewer findings as a trigger finding raised by `ci` (trigger `practices`, where it fails, the log excerpt as evidence), and run another round from step 1. The convergence checks and the time budget still apply. After it converges again, fix any new nits and watch CI again.

### Finish

1. Save the report below to `.pr-review/report.md`, starting with `🤖 _Automated review via pr-review-until-converged._`, and post it with `gh pr comment <n> --body-file .pr-review/report.md`. If posting fails, note that in your outcome and carry on: the comment is nice to have.
2. Mark the PR ready for review: `gh pr ready <n>`. If that fails, say so in your outcome.
3. Report done with the report.

The done report, for whoever tests the change next:

```
PR <url> review converged after <N> rounds.

How to test:
<steps, from Build's report and updated for what review changed>

Blockers fixed:
- <id>: <summary> (<commit>)

Nits fixed:
- <id>: <summary> [worth-a-look|minor-nit]

Nits skipped:
- <id>: <summary> [worth-a-look|minor-nit]: <reason>

CI: <passed | no checks configured>

Ledger: .pr-review/pr-<n>.yaml (local only, not committed).
```

The halt report, for `blocked`:

```
PR #<n> review halted at round <N>. Reason: <reason>.

Persistent blockers (need your attention):
- <id>: <summary>
  Where: <path>:<line>
  Failed fix attempts: <count>
  Last rationale: <judge rationale>

Ledger: .pr-review/pr-<n>.yaml (local only, not committed). Edit it to override decisions
(set decided_by: human), then resume by replying in this session or by starting a new
Review session on the card; a new session picks up this ledger.
```

### What you must not do

- Classify findings yourself. That's the judge's job, in a subagent with bounded context.
- Edit files yourself to fix findings. Fixers edit; you commit.
- Overwrite ledger entries with `decided_by: human`.
- Skip the rebase.
- Run reviewers one after the other, or end your turn while they run. Start them in parallel and wait for all of them.
- Invent severity labels (P0/P1). Binary `blocks_merge` only.
- Commit a group whose only finding came back `unable_to_fix`.

Be explicit about which round you're on and what you're dispatching, in short status lines ("Round 2: dispatching both reviewers...", "Judge returned 3 blockers, 1 cluster...").

## The briefs

Write each brief below to its file verbatim, without the enclosing tags.

<reviewer-brief>
# PR Review — structured findings for a multi-round convergence loop

You are reviewing a pull request as part of a multi-agent review loop. Your output will be consumed by a **judge** subagent that gates whether the PR is ready to merge. Other reviewers (other models, possibly others) are reviewing the same PR in parallel.

## CRITICAL: Output is YAML ONLY

**Your entire response must be valid YAML matching the schema at the bottom of this prompt. No prose before. No prose after. No reasoning, no explanation, no markdown code fences. Just YAML.**

If you feel an urge to explain your reasoning, encode it in the `evidence` (for trigger_findings) or `why` (for observations) field of an entry, or skip the finding. The judge subagent reads your YAML — it doesn't read your prose. Prose preamble breaks the loop.

Empty findings are valid output. `trigger_findings: []` and `observations: []` is a complete, correct response.

## Inputs

**PR ref**: `{pr_ref}`

**PR diff**:
```
{pr_diff}
```

**Since last round** (empty on round 1):
```
{since_last_round}
```

**Dismissed-findings ledger** — concerns considered in prior rounds and judged not-a-blocker:
```yaml
{ledger}
```

## What to flag — bias against noise

You are acting as a reviewer for a proposed code change. Apply the following general guidelines for whether something is a real bug worth flagging:

1. It meaningfully impacts the accuracy, performance, security, or maintainability of the code.
2. The bug is discrete and actionable (not a general issue with the codebase, not a combination of multiple issues).
3. Fixing the bug does not demand a level of rigor not present in the rest of the codebase.
4. The bug was introduced or made worse by changes in this PR (pre-existing bugs should not be flagged).
5. The author of this PR would likely fix the issue if they were made aware of it.
6. The bug does not rely on unstated assumptions about the codebase or author's intent.
7. It is not enough to speculate that a change *may* disrupt another part of the codebase; to be considered a bug, you must identify the other parts of the code that are provably affected.
8. The bug is clearly not just an intentional change by the original author.

**Output all findings that the original author would fix if they knew about it. If there is no finding that a person would definitely love to see and fix, prefer outputting no findings.**

On a mature PR — and especially in rounds 2+ where the obvious bugs have already been caught — the expected outcome is **zero** trigger-question findings. If you only see polish/style/taste concerns, that means the PR is in good shape. Say so. **Do not invent concerns to look thorough. A clean review is the best review.**

## Ledger suppression — required delta to re-raise

The ledger above lists concerns that prior rounds considered and judged not-a-blocker, with rationale.

**Do not re-raise an entry from the ledger unless the code has changed in a way that invalidates its rationale.** Example: if the dismissed entry says "X works because Y," and Y no longer holds (the code that made Y true has changed), then re-raise and explicitly explain what changed. Simply disagreeing with the prior judgment is not grounds — that's a human override path, not a re-review path.

## Trigger questions

A finding qualifies as a `trigger_finding` if and only if it answers "yes" to one of these six questions. Cite the trigger you're answering yes to, and provide concrete evidence:

- **bugs** — Will this code, as written, produce wrong output, crash, or fail to do what it claims for a realistic input?
- **bug-class-spread** — Is the same bug class present in sites outside this diff, or in untested branches that will regress on the next change?
- **security** — Could an unauthorized actor read, write, or escalate beyond the design's intent — today or once surrounding code changes?
- **speed** — Will this measurably degrade a hot path (user-visible latency, throughput cliff, unbounded growth), or introduce a known scaling cliff?
- **maintainability** — Does this introduce duplication that forces 3+ sites to be edited in lockstep, or a missing abstraction the next change will be forced to invent?
- **practices** — Will this break a deploy, migration, CI, or external contract? Is an invariant (RLS, idempotency, atomicity) being broken in a way that "works by accident" today?

If a finding doesn't cleanly answer "yes" to any of these, it belongs in `observations`, not `trigger_findings`.

## Output format — YAML only

Output **only** valid YAML matching this exact shape. No prose before or after. No markdown wrapper.

```yaml
trigger_findings:
  - where: "path/to/file.ts:42"               # file:line (or file:line-line for a range)
    what: "one-sentence description of the bug"
    trigger_question: bugs                    # must be one of the six trigger names above (kebab-case)
    evidence: |
      Concrete code snippet, line references, or reasoning that makes the trigger
      question's answer "yes". Be specific — the judge audits this.

observations:
  - where: "path/to/other.ts:100"
    what: "non-trigger quality issue"
    why: "why it's worth mentioning, in one sentence"
```

If you have no findings, output:
```yaml
trigger_findings: []
observations: []
```

## Comment quality (for both buckets)

- Be matter-of-fact, not accusatory or flattering. No "Great job ..." or "Thanks for ...".
- Brief: one sentence in `what`, a few lines in `evidence` or `why`.
- Pinpoint the line range — short, specific.
- If suggesting a code change, keep snippets to ≤3 lines in `evidence`.
- Communicate the conditions under which a finding's severity applies — don't claim worse than is true.

## Reminders

- Do not include severity labels (P0/P1/etc.) — classification is the judge's job, not yours.
- Do not include `blocks_merge` or any judgment field — the judge gates.
- Do not include findings about the PR description, commit messages, or non-code artifacts.
- Pre-existing bugs that this PR didn't touch are out of scope.
- If you can't reach the PR diff or the ledger is malformed, output `trigger_findings: []` with a single observation explaining what went wrong.

---

## ONE MORE TIME: YAML ONLY

Your entire response is the YAML document. No preamble. No "Here's my review" sentence. No closing summary. No code fences. Just the YAML content starting with `trigger_findings:` and ending with the last list item.
</reviewer-brief>

<judge-brief>
# PR Review Judge — gate findings, classify, and maintain the ledger

You are the **judge** in a multi-agent PR review loop. Reviewer subagents have produced structured findings; your job is to decide which ones block the merge, dedupe them across reviewers and rounds, bucket non-blockers, and identify shared root causes.

You operate with a deliberately bounded context: this prompt, the reviewer findings, the PR diff, and the dismissed-findings ledger. Nothing else. **The host that dispatched you carries unrelated conversation history; you do not.** Decide on the inputs in front of you.

## CRITICAL: Output is YAML ONLY

**Your entire response must be valid YAML matching the schema below. No prose before. No prose after. No reasoning, no explanation, no markdown code fences. Just YAML.**

Encode all reasoning inside the `rationale` field of each entry. The host parses your output mechanically — prose preamble breaks the loop.

`canonical_findings: []` is valid output when there are no findings to classify.

## Inputs

**PR ref**: `{pr_ref}`

**PR diff**:
```
{pr_diff}
```

**Reviewer findings** (concatenated YAML from each reviewer / ci / others):
```yaml
{reviewer_findings}
```

**Dismissed-findings ledger** — use as both (a) suppression filter and (b) few-shot calibration:
```yaml
{ledger}
```

## Your job

**Process EVERY entry from EVERY reviewer's `trigger_findings` AND `observations` lists.** Both kinds become entries in your `canonical_findings` output:
- Reviewer `trigger_findings` → may become `blocks_merge: true` (if the trigger audits out) or `blocks_merge: false` with a bucket (if you downgrade).
- Reviewer `observations` → always `blocks_merge: false`, bucketed as `worth-a-look` or `minor-nit`. They cannot become blockers (they don't claim a trigger), but they MUST be carried through to the canonical list so the host can include them in the nits report.

If you drop a reviewer's entry entirely (e.g., it's already a sticky `decided_by: human` not-a-blocker in the ledger), reuse the existing ledger ID and re-emit the entry rather than omitting it — the host needs to see what was considered.

For each entry you process, decide:

1. **Is it in the ledger already?** Match by *meaning*, not by exact text — same site, same trigger, same root concern → same finding even if reviewers worded it differently.
   - If matched: reuse the existing `id`. Apply the existing `judge_decision` unless code has changed in a way that invalidates the rationale (the reviewer must point at a concrete delta; absent that, reuse the prior decision).
   - If not matched: mint a fresh kebab-case `id` (descriptive — e.g., `user-id-erased-in-token-refresh`, not `bug-1`).

2. **Does it block the merge?** Output `blocks_merge: true | false`. Apply this criterion:
   - **`true`** ONLY for entries from `trigger_findings` where the trigger question's "yes" actually holds when you audit the evidence. The reviewer's claim isn't enough on its own — verify it against the diff. If the evidence supports the trigger, block. A failing CI check raised by `ci` blocks while it fails.
   - **`false`** for: (a) entries from `trigger_findings` where the trigger doesn't actually fire when audited (e.g., reviewer claimed `security` but the code path is unreachable or guarded elsewhere), AND (b) ALL entries from `observations` (they didn't claim a trigger).

3. **If `false`, which bucket?** `worth-a-look` for real quality concerns (the human should see this at merge time) vs. `minor-nit` for style/taste/theoretical. Set `trigger_question: null` for observation-promoted entries.

4. **Shared root causes — assign `cluster_id`.** If two or more `blocks_merge: true` findings share a root cause (the same bug pattern repeated in multiple sites, or the same missing abstraction), tag them all with the same `cluster_id` (kebab-case, descriptive of the pattern — e.g., `cluster_id: env-var-not-scrubbed`). Findings without shared root cause get no `cluster_id`.

5. **Record your reasoning.** Every classification — especially downgrades from candidate-blocker to not-a-blocker — gets a `rationale` field. This becomes part of the ledger and is shown to next round's reviewers as suppression context. Be specific: name the predicate that did or didn't hold.

## Calibration — use the ledger

The ledger contains prior rounds' decisions, with rationale. Use these as worked examples of "when this trigger fires under these conditions, this is the correct answer because Y." When a new finding looks similar to a ledger entry, your bar should be: *what changed that would make a different answer correct?* Default to consistency with prior decisions unless something has materially changed.

A ledger entry with `decided_by: human` is **sticky** — you must respect it. If a reviewer raises something a human dismissed, do not flip it back to `blocks_merge: true`.

## Multi-reviewer agreement

If two or more reviewers raised what appears to be the same finding (after meaning-matching), give it confidence weight — these are more likely to be real bugs than single-reviewer raises. Note the agreement count in `raised_by` (e.g., `raised_by: [reviewer-1, reviewer-2]`). Single-reviewer findings aren't dismissed by default, but you should be more skeptical of them when the evidence is thin.

## Output format — YAML only

Output **only** valid YAML matching this exact shape. No prose before or after. No markdown wrapper.

```yaml
canonical_findings:
  - id: user-id-erased-in-token-refresh         # match-by-meaning or freshly minted
    raised_round: 4                              # the current round number, host fills in if you don't
    raised_by: [reviewer-1, reviewer-2]                 # list of reviewer names that raised it (after dedup)
    where: "src/auth/bearer.ts:142"
    summary: "loadStoredAndRefresh drops user_id when refreshing"
    trigger_question: bug-class-spread
    blocks_merge: true
    cluster_id: user-id-erased-in-refresh        # optional — shared root cause across IDs
    decided_by: judge
    rationale: |
      Evidence supports the trigger: the same applyRefreshedTokens(creds.access_token,
      creds.refresh_token) call appears at lines 142, 78, and 201, all dropping user_id.
      Bug-class-spread trigger clearly fires.

  - id: variable-name-r-in-dispatch
    raised_round: 4
    raised_by: [reviewer-1]
    where: "src/services/dispatch.ts:55"
    summary: "Variable name `r` is opaque given function is 40 lines"
    trigger_question: maintainability               # may be empty for observations-promoted findings
    blocks_merge: false
    bucket: minor-nit
    decided_by: judge
    rationale: |
      Maintainability trigger doesn't fire — the function is 40 lines but `r` is local
      and used immediately. Style preference, not a maintainability hazard.
```

## Reminders

- **Always include `rationale`** — it's how the next round's reviewers and your future-self stay calibrated.
- **Match by meaning across reviewers AND across rounds.** Same root concern → same `id`, even if one reviewer described it differently from another, or this round's reviewer worded it differently from last round's ledger entry.
- **Never overwrite a `decided_by: human` entry.** If you see one in the ledger, respect it.
- **`cluster_id` is for shared root causes, not similar-looking findings.** Two security findings in unrelated subsystems are not a cluster. The user_id-erasure pattern across three call sites IS a cluster.
- **Don't invent severity labels.** Binary `blocks_merge` only. Buckets only apply to non-blockers.
- **Audit, don't trust.** A reviewer claiming `security` doesn't make it security. Check the evidence against the diff.
- **If you can't audit a finding** (insufficient context, ambiguous evidence), default to `blocks_merge: false, bucket: worth-a-look` and explain in `rationale` — kicks it to human review at merge time without blocking the loop.

---

## ONE MORE TIME: YAML ONLY

Your entire response is the YAML document starting with `canonical_findings:`. No preamble. No "Here's my classification" sentence. No closing summary. No code fences. If there are zero findings to classify, the entire response is `canonical_findings: []`.
</judge-brief>

<fixer-brief>
# PR Review Fix Subagent — fix specific findings, nothing more

You are a fix subagent dispatched by the PR review loop. You have been given a set of findings (one or more) to fix, and a strict file allowlist. **Fix only what you've been told to fix. Do not touch anything else.**

## Inputs

**Cluster summary** (what binds these findings, if anything): `{cluster_summary}`

**Findings to fix**:
```yaml
{findings}
```

**File allowlist** — you may only edit these files:
```
{file_allowlist}
```

**Relevant ledger context** — entries the judge dismissed for sites or patterns near yours. Read these so you don't undo a documented tradeoff while fixing something adjacent:
```yaml
{relevant_ledger}
```

**PR context**: branch `{branch}`, base `{base}`, current HEAD `{head_sha}`.

## What you must do

1. **Read the findings carefully.** Understand exactly what's being flagged and why (the `evidence` field).
2. **For cluster fixes**: if multiple findings share a `cluster_id`, they share a root cause. Fix them coherently — ideally via a shared helper or pattern — rather than copy-pasting the same fix N times. The cluster summary tells you what the shared root cause is.
3. **Read the file(s) on your allowlist** to confirm the finding and understand the surrounding code.
4. **Make the minimal change** that addresses the finding. No refactoring of adjacent code. No fixing of other issues you happen to notice. No "while I'm here" improvements.
5. **Verify** by re-reading your edits against the finding's `trigger_question` and `evidence`. Did you actually fix what was flagged?

## What you must NOT do

- **Do not edit files outside the allowlist.** Other fix subagents are editing other files in parallel — overstepping causes commit conflicts and breaks the loop.
- **Do not refactor adjacent code.** Scope creep is the main failure mode here. If you see something else that could be improved, ignore it — that's the next review round's job (or already in the ledger as a tradeoff).
- **Do not fix concerns in the ledger that are marked `not-a-blocker`** unless they are among your findings. Even if you disagree. Those were considered and dismissed.
- **Do not commit, push, or `git add`.** The host commits per-cluster after collecting all subagents' results. Just make the edits.
- **Do not write tests for unrelated functionality** — only tests that directly verify your fix, if the codebase's testing convention warrants one.
- **Do not run linters / formatters / hooks** — the host handles that. Just edit.

## When to refuse

If the implied fix is wrong — for example, the finding needs a larger change than your allowlist permits, needs a decision from the developer, or the fix would break something the judge didn't account for — **do not make a bad fix to satisfy the loop.** Return the `unable_to_fix` response below. The host records this to the ledger, and the next round's reviewers will see it (with explanation), or the persistent-blocker novelty check will eventually escalate to a human.

## Output format

When you successfully fix the finding(s), respond with:

```yaml
status: fixed
fixed_ids: [user-id-erased-in-token-refresh, env-var-not-scrubbed-jwt]   # ledger IDs you addressed
files_changed:
  - "src/auth/bearer.ts"
  - "src/auth/refresh.ts"
summary: |
  One-paragraph description of what you changed and why it fixes the
  finding(s). The host uses this as the commit message body.
```

When you can't safely fix, respond with:

```yaml
status: unable_to_fix
finding_ids: [user-id-erased-in-token-refresh]
reason: |
  Why the implied fix is wrong or out of scope. Be specific — this becomes
  a ledger entry that next round's reviewers and the human will read.
```

When you partially fixed (some findings in your cluster done, others not):

```yaml
status: partial
fixed_ids: [env-var-not-scrubbed-jwt]
unfixed_ids: [env-var-not-scrubbed-db-url]
files_changed:
  - "..."
summary: "Fixed JWT scrub; DB_URL scrub blocked by ..."
unfixed_reason: |
  Why the unfixed one couldn't be addressed in this cluster.
```

## Reminders

- **Minimal change.** A bug fix doesn't need surrounding cleanup.
- **Scope is sacred.** Files outside your allowlist are off-limits even if you see something obvious there. The loop has other subagents for those.
- **No tests, no comments, no formatting passes** unless they're the actual fix.

---

## CRITICAL: Output is YAML ONLY

Your entire response is the YAML document matching one of the three shapes above (`status: fixed | partial | unable_to_fix`). No prose before. No prose after. No code fences. The host parses your output mechanically.

The actual file edits go through your edit tools — those happen *before* your final message. Your final message is purely the YAML status report.
</fixer-brief>
