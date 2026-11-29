import { test } from "node:test";
import { DEPLOY_HOOKS, MERGES_CLEANLY_HOOK } from "../shared/tracks.ts";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sendBackPrompt } from "../server/prompts/send-back.ts";
import { TEMPLATES } from "../server/templates.ts";
import { changeRequestPrompt, conflictResolutionPrompt } from "../shared/change-request-prompt.ts";
import { expandPrompts } from "../shared/library.ts";
const SHIPPED_LIBRARY_DIR = join(import.meta.dirname, "..", "server", "library");
import { BUILTIN_PROMPTED_TRACKS, BUILTIN_TRACKS, SHIPPED_PROMPTS, expanded } from "./fixtures/templates.ts";

/** The built-in tracks' prompts by track and step, as an agent reads them: library references expanded. */
const BUILTIN_PROMPTS: Record<string, Record<string, string>> = Object.fromEntries(
  BUILTIN_PROMPTED_TRACKS.map((t) => [t.id, Object.fromEntries(t.steps.flatMap((c) => (c.prompt !== undefined ? [[c.id, expanded(c.prompt)]] : [])))]),
);

test("every built-in agent step has a prompt, and every built-in prompt belongs to an agent step", () => {
  const agentSteps = BUILTIN_TRACKS.flatMap((t) => t.steps.filter((c) => c.agent).map((c) => `${t.id}/${c.id}`));
  const prompted = Object.entries(BUILTIN_PROMPTS).flatMap(([trackId, byStep]) => Object.keys(byStep).map((stepId) => `${trackId}/${stepId}`));
  assert.deepEqual(prompted.sort(), agentSteps.sort());
  assert.deepEqual(agentSteps.sort(), [
    "bugfix/diagnose",
    "bugfix/fix",
    "bugfix/qa",
    "bugfix/review",
    "feature/build",
    "feature/define",
    "feature/plan",
    "feature/qa",
    "feature/review",
    "quick/build",
    "quick/qa",
    "quick/review",
    "research/research",
    "spike/explore",
  ]);
  for (const track of BUILTIN_PROMPTED_TRACKS) {
    for (const step of track.steps) assert.equal(step.prompt !== undefined, step.agent, `${track.id}/${step.id}`);
    for (const step of track.steps) {
      const hooks = step.id === "deploy" ? DEPLOY_HOOKS : track.id === "feature" && step.id === "test" ? [MERGES_CLEANLY_HOOK] : undefined;
      assert.deepEqual(step.before, hooks, `${track.id}/${step.id}: only Deploy, and Feature's Tests & QA, have hooks`);
    }
  }
});

test("QA is an optional agent step between Review and Tests & QA, sending a broken flow back to the step that wrote the code", () => {
  for (const [trackId, opener] of [["feature", "build"], ["bugfix", "fix"], ["quick", "build"]] as const) {
    const ids = BUILTIN_TRACKS.find((t) => t.id === trackId)!.steps.map((c) => c.id);
    assert.deepEqual(ids.slice(ids.indexOf("review"), ids.indexOf("review") + 3), ["review", "qa", "test"], trackId);
    const qa = BUILTIN_TRACKS.find((t) => t.id === trackId)!.steps.find((c) => c.id === "qa")!;
    assert.deepEqual([qa.exit, qa.optional, qa.routes], ["auto", true, { issues: opener }], trackId);
    const prompt = BUILTIN_PROMPTS[trackId]!.qa!;
    for (const needed of ["{prev.outcome}", "{round}", "{feedback}", "{commands.qa}", "attach_file", "Never report `blocked` or `question`", "skipped: no visible change", "QA recording, round {round}", "25 MB"]) {
      assert.ok(prompt.includes(needed), `${trackId}: ${needed}`);
    }
    assert.doesNotMatch(prompt, /no QA setting|never moves the task|QA video|playwright@\d/);
    // With a URL, a browser video from the project's own Playwright or the current one; without, a transcript or screenshots.
    assert.match(prompt, /With a URL/);
    assert.match(prompt, /the project's own Playwright/);
    assert.match(prompt, /`npm install playwright` in `\.qa\/`/);
    assert.match(prompt, /Without a URL/);
    assert.match(prompt, /\.qa\/transcript\.txt/);
    assert.match(prompt, /screenshots/);
  }
});

test("every library reference in a template or a shipped prompt resolves inside the shipped library, within the depth limit", () => {
  const texts: [string, string][] = [
    ...TEMPLATES.flatMap((t) => t.steps.flatMap((c) => [
      ...(c.prompt !== undefined ? [[`${t.id}/${c.id}`, c.prompt] as [string, string]] : []),
      ...(c.before ?? []).flatMap((h) => (h.kind === "agent" ? [[`${t.id}/${c.id}/${h.name}`, h.prompt] as [string, string]] : [])),
    ])),
    ...Object.entries(SHIPPED_PROMPTS).map(([name, text]) => [`prompts/${name}`, text] as [string, string]),
  ];
  for (const [where, text] of texts) {
    const { missing, problems } = expandPrompts(text, SHIPPED_PROMPTS);
    assert.deepEqual(problems, [], where);
    // Deploy is skipped when the project defines no deploy prompt, so its hook names one the library never ships.
    assert.deepEqual(missing, where.endsWith("/Deploy plan") ? ["deploy"] : [], where);
  }
});

test("the shipped library is flat markdown with prompt names, and never holds a deploy prompt", () => {
  const files = readdirSync(SHIPPED_LIBRARY_DIR);
  assert.ok(files.every((f) => /^[a-z][a-z0-9-]*\.md$/.test(f)), files.join(", "));
  assert.ok(!existsSync(join(SHIPPED_LIBRARY_DIR, "deploy.md")));
  assert.equal(Object.keys(SHIPPED_PROMPTS).length, files.length);
});

test("a template file is a track file: each agent step names a library prompt, Review a lead-in quoting the step that opened the PR", () => {
  for (const track of TEMPLATES) {
    for (const step of track.steps.filter((c) => c.prompt !== undefined)) {
      if (step.id === "review") assert.match(step.prompt!, /^(Build|Fix) reported:\n\n\{outcome\.(build|fix)\}\n\n\{prompts\.review\}$/, `${track.id}/review`);
      else if (track.id === "dependabot" && step.id === "qa") assert.match(step.prompt!, /^\{prompts\.qa\}\n\n## In this track/);
      else assert.match(step.prompt!, /^\{prompts\.[a-z-]+\}$/, `${track.id}/${step.id}`);
    }
  }
  assert.ok(readFileSync(join(import.meta.dirname, "..", "server", "templates", "feature.yaml"), "utf8").includes('prompt: "{prompts.build}"'));
});

test("a template file lists its steps under steps:, as the editor writes a track file now", () => {
  for (const track of TEMPLATES) {
    const text = readFileSync(join(import.meta.dirname, "..", "server", "templates", `${track.id}.yaml`), "utf8");
    assert.match(text, /^steps:$/m, track.id);
    assert.doesNotMatch(text, /^columns:/m, track.id);
  }
});

test("Feature's first step is Define, with the id define, and its prompt writes no files and keeps the terms on the card", () => {
  const feature = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
  assert.deepEqual([feature.steps[1]!.id, feature.steps[1]!.name], ["define", "Define"]);
  const prompt = BUILTIN_PROMPTS.feature!.define!;
  assert.match(prompt, /Don't create or edit any file/);
  assert.match(prompt, /Glossary: \*\*Term\*\*: meaning/);
  assert.match(prompt, /the repo's agent instructions and docs/);
});

test("Feature's Define prompt sizes the task, asks in batches of up to 3 and ends with an assumption check", () => {
  const prompt = BUILTIN_PROMPTS.feature!.define!;
  // Sizing: three sizes, the size stated first, and an override from a reply or a prompt addition.
  assert.match(prompt, /\*\*small\*\*/);
  assert.match(prompt, /\*\*medium\*\*/);
  assert.match(prompt, /\*\*large\*\*/);
  assert.match(prompt, /first message says the size you chose/);
  assert.match(prompt, /If I tell you a different depth/);
  // Batches: up to 3 numbered questions with recommended answers, independent ones only.
  assert.match(prompt, /up to 3 numbered questions/);
  assert.match(prompt, /recommended answer/);
  assert.match(prompt, /Only questions that don't depend on each other share a round/);
  // The assumption check comes before done, every time, and accepted assumptions land on the card.
  assert.match(prompt, /Before you report done, always ask one last `question`/);
  // One entry in `questions` per assumption, so cards and the detail list them flat; the intro stays in the message.
  assert.match(prompt, /each assumption is its own entry in `questions`/);
  assert.match(prompt, /`\*\*Topic\.\*\* Assume A\.`/);
  assert.match(prompt, /Don't number the texts: Multitrack numbers the list/);
  assert.match(prompt, /options `Accept` \(marked `recommended: true`\) and `Discuss`/);
  assert.match(prompt, /Here is what I'd settle on my own/);
  assert.match(prompt, /more than 10 assumptions, the first 9 get an entry each and the 10th entry, "Other assumptions", holds the rest/);
  assert.match(prompt, /"all accept" or "accept, 4 discuss"/);
  assert.doesNotMatch(prompt, /single entry in `questions`/);
  // A trivial task's first message names the assumption check, not "no questions".
  assert.match(prompt, /"trivial: only the assumption check"/);
  assert.match(prompt, /add them to Decisions on the card, marked as accepted assumptions/);
  assert.match(prompt, /rewrite the task card with update_task/);
  assert.match(prompt, /After each round of my answers/);
  // Removed: relentless interviewing and one question at a time.
  assert.doesNotMatch(prompt, /relentlessly/);
  assert.doesNotMatch(prompt, /one question at a time/i);
  // Kept rules.
  assert.match(prompt, /`question` outcome/);
  assert.match(prompt, /explore the codebase instead of asking/);
  assert.match(prompt, /check that the code agrees/);
  for (const section of ["**Problem**", "**Solution (user's perspective)**", "**Decisions**", "**Out of scope**", "**Open questions**"]) {
    assert.ok(prompt.includes(section), section);
  }
  assert.match(prompt, /without file paths or code snippets/);
  assert.match(prompt, /report done with the complete definition/);
  assert.match(prompt, /don't report done while anything is still unsettled/);
});

test("every Review prompt sends the task back to the step that wrote the code on issues, also when the developer asks", () => {
  for (const [trackId, opener] of [["feature", "Build"], ["bugfix", "Fix"], ["quick", "Build"]] as const) {
    const prompt = BUILTIN_PROMPTS[trackId]!.review!;
    const sendBack = prompt.match(/- \*\*Send it back\*\*[^\n]*/)?.[0] ?? "";
    assert.ok(sendBack, `${trackId}: has a Send it back escalation`);
    assert.match(sendBack, /too big or too structural/, trackId);
    assert.match(sendBack, /the developer tells you to send it back/, trackId);
    assert.match(sendBack, /`update_task`/, trackId);
    assert.match(sendBack, /report `issues`/, trackId);
    assert.ok(sendBack.includes("rebuild notes for the step that opened the PR"), trackId);
    assert.doesNotMatch(sendBack, /goes back|the developer moves it/, `${trackId}: claims no route`);
    assert.match(sendBack, /real choice[^.]*`question` first/, trackId);
    assert.match(prompt, /a base move that invalidates the approach is a send-back/, trackId);
    assert.doesNotMatch(prompt, /\/(tdd|grilling|diagnosing-bugs|pr-review-until-converged)\b|Skill tool/, trackId);
    const review = BUILTIN_TRACKS.find((t) => t.id === trackId)!.steps.find((c) => c.id === "review")!;
    const routed = BUILTIN_TRACKS.find((t) => t.id === trackId)!.steps.find((c) => c.id === review.routes?.issues);
    assert.equal(routed?.name, opener, `${trackId}: Review routes issues to ${opener}`);
  }
});

test("every Review is one agent: it quotes the opener, reviews, fixes and checks for at most 3 rounds, then comments and marks the PR ready", () => {
  for (const [trackId, opener] of [["feature", "build"], ["bugfix", "fix"], ["quick", "build"]] as const) {
    const prompt = BUILTIN_PROMPTS[trackId]!.review!;
    assert.ok(prompt.startsWith(`${opener === "fix" ? "Fix" : "Build"} reported:\n\n{outcome.${opener}}\n\nReview this task's pull request`), `${trackId}: quotes ${opener} first`);
    assert.match(prompt, /git diff origin\/\{task\.base\}\.\.\.HEAD/, trackId);
    assert.match(prompt, /at most 3 rounds/, trackId);
    assert.ok(prompt.includes("Run the project's checks:\n- Tests: {commands.test?}\n- Lint: {commands.lint?}"), trackId);
    assert.match(prompt, /gh pr checks --watch/, trackId);
    assert.match(prompt, /the repo's own commit style/, trackId);
    assert.match(prompt, /mktemp/, trackId);
    assert.match(prompt, /gh pr comment [^\n]*--body-file/, trackId);
    assert.ok(prompt.includes("🤖 _Automated review by Multitrack's Review step._"), trackId);
    assert.match(prompt, /gh pr ready/, trackId);
    assert.match(prompt, /blockers are left after the third round[^.]*report `issues`/, trackId);
    assert.match(prompt, /What changed in review/, trackId);
    assert.match(prompt, /How to test/, trackId);
    assert.doesNotMatch(prompt, /\.pr-review|subagent|codex|claude -p|fix\(review|ledger|pr-review-until-converged/i, trackId);
  }
});

test("every built-in prompt carries the task header", () => {
  for (const [trackId, byStep] of Object.entries(BUILTIN_PROMPTS)) {
    for (const [stepId, prompt] of Object.entries(byStep)) assert.ok(prompt.includes("# {task.key} {task.title}\n\n{task.description}"), `${trackId}/${stepId}`);
  }
});

test("Build, Fix and Quick Build rebase onto the base branch before the project's checks", () => {
  for (const [trackId, stepId] of [["feature", "build"], ["bugfix", "fix"], ["quick", "build"]] as const) {
    const prompt = BUILTIN_PROMPTS[trackId]![stepId]!;
    const rebase = prompt.indexOf("Fetch and rebase this branch onto `origin/{task.base}`");
    const commit = prompt.indexOf("Commit your work on this branch");
    assert.ok(rebase >= 0, `${trackId}/${stepId}: rebases`);
    assert.ok(commit >= 0 && commit < rebase, `${trackId}/${stepId}: commits before rebasing, so the tree is clean`);
    assert.ok(rebase < prompt.indexOf("3. Run the project's checks:\n- Tests: {commands.test?}\n- Lint: {commands.lint?}"), `${trackId}/${stepId}: rebases before the checks, in their step`);
    assert.doesNotMatch(prompt, /renumber/, `${trackId}/${stepId}`);
    assert.match(prompt, /rebase has conflicts you can't resolve \(run `git rebase --abort` first, and don't push\)/, `${trackId}/${stepId}: an unresolvable rebase conflict is blocked`);
  }
});

test("no built-in prompt claims a route: the session footer lists them", () => {
  for (const [trackId, byStep] of Object.entries(BUILTIN_PROMPTS)) {
    for (const [stepId, prompt] of Object.entries(byStep)) {
      assert.doesNotMatch(prompt, /never moves the task|too big to fix in review|hand it to the developer for testing|stays where it is and the developer decides/, `${trackId}/${stepId}`);
    }
  }
});

test("no built-in prompt carries a repo's conventions or a stack: no convention files, typecheck, npm, provider CLIs or commit formats", () => {
  const CONVENTIONS = /CONTEXT\.md|CONTEXT-MAP|\bADRs?\b|docs\/adr|DESIGN\.md|typecheck|\bnpm\b|codex|claude -p|fix\(review|pr-review|subagent/i;
  const checks = "Run the project's checks";
  const prompts: [string, string][] = [
    ...Object.entries(BUILTIN_PROMPTS).flatMap(([trackId, byStep]) => Object.entries(byStep).map(([stepId, p]) => [`${trackId}/${stepId}`, p] as [string, string])),
    ...BUILTIN_PROMPTED_TRACKS.flatMap((t) => t.steps.flatMap((c) => (c.before ?? []).flatMap((h) => (h.kind === "agent" ? [[`${t.id}/${c.id}/${h.name}`, h.prompt] as [string, string]] : [])))),
    // Every shipped prompt file but Dependabot's, which name Dependabot and gh on purpose.
    ...Object.entries(SHIPPED_PROMPTS).flatMap(([name, text]) => (name.startsWith("dependabot-") ? [] : [[`prompts/${name}`, text] as [string, string]])),
    ["changeRequestPrompt", changeRequestPrompt({ humanStepName: "Tests & QA", feedback: "x", pr: null, base: "main", checks })],
    ["changeRequestPrompt/main", changeRequestPrompt({ humanStepName: "Tests & QA", feedback: "x", pr: null, base: null, workspace: "main", checks })],
    ["conflictResolutionPrompt", conflictResolutionPrompt({ humanStepName: "Tests & QA", feedback: "x", base: "main", checks })],
    ["sendBackPrompt", sendBackPrompt({ from: "Review", reason: "x", pr: null, base: "main", definition: "card", checks })],
  ];
  for (const [name, prompt] of prompts) {
    // QA installs Playwright, an npm package, into its own .qa/ folder when the project has none.
    const text = name.endsWith("/qa") || name === "prompts/qa" ? prompt.replace("`npm install playwright` in `.qa/` (after `npm init -y` there)", "") : prompt;
    assert.doesNotMatch(text, CONVENTIONS, name);
  }
});

test("Spike explores on its own, then hands you the decision, and Decide sends feedback back to Explore", () => {
  const spike = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "spike")!;
  assert.equal(spike.workspace, "worktree");
  assert.deepEqual(spike.steps.map((c) => [c.id, c.exit, c.changes]), [
    ["backlog", undefined, undefined],
    ["explore", "auto", undefined],
    ["decide", "human", "explore"],
    ["done", undefined, undefined],
  ]);
  const prompt = expanded(spike.steps[1]!.prompt!);
  assert.match(prompt, /\{task\.description\}/);
  assert.match(prompt, /attach_file/);
  assert.match(prompt, /`question`/);
});
