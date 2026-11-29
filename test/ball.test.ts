import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveBall, isParked, needsYouNow, taskBall, type BallAgent, type BallDeploy, type BallInput } from "../shared/ball.ts";

const col = { stepId: "build", stepName: "Build", stepHasAgent: true, awaitingApproval: false };
const agent = (
  state: BallAgent["state"],
  stateAt: string,
  lastMessage: string | null = null,
  outcome: BallAgent["outcome"] = null,
  wait: BallAgent["wait"] = null,
  stepId: string | null = "build",
  hook: string | null = null,
): BallAgent => ({
  state,
  stateAt,
  lastMessage,
  outcome,
  report: outcome,
  reportAt: outcome ? stateAt : null,
  wait,
  stepId,
  hook,
});

test("backlog and done ignore agents", () => {
  const agents = [agent("working", "2026-01-01T00:00:00Z")];
  assert.equal(deriveBall({ ...col, stepId: "backlog", agents }).state, "backlog");
  assert.equal(deriveBall({ ...col, stepId: "done", agents }).state, "done");
});

test("no agents in an agent step is idle", () => {
  assert.equal(deriveBall({ ...col, agents: [] }).state, "idle");
});

test("permission beats failure beats working", () => {
  const working = agent("working", "2026-01-01T00:00:03Z");
  const failed = agent("failed", "2026-01-01T00:00:02Z", "boom");
  const permission = agent("permission", "2026-01-01T00:00:01Z");
  const question = agent("permission", "2026-01-01T00:00:01Z", null, null, { kind: "question", message: "Which DB?", questions: [] });
  assert.equal(deriveBall({ ...col, agents: [working, failed, permission] }).state, "needs_me");
  assert.equal(deriveBall({ ...col, agents: [working, failed, question] }).state, "needs_me");
  assert.equal(deriveBall({ ...col, agents: [working, failed] }).state, "failed");
  assert.equal(deriveBall({ ...col, agents: [working] }).state, "working");
});

test("a waiting agent is labelled by what it waits on", () => {
  const since = "2026-01-01T00:00:01Z";
  const waiting = (wait: BallAgent["wait"]) => deriveBall({ ...col, agents: [agent("permission", since, "earlier words", null, wait)] });
  assert.deepEqual(waiting({ kind: "question", message: "Which DB?", questions: [] }), { state: "needs_me", reason: "Agent asked a question", since, message: "Which DB?", questions: [], replyTo: null });
  assert.deepEqual(waiting({ kind: "question", message: null, questions: [] }), { state: "needs_me", reason: "Agent asked a question", since, message: null, questions: [], replyTo: null });
  assert.deepEqual(waiting({ kind: "plan", message: null, questions: [] }), { state: "needs_me", reason: "Agent wants plan approval", since, message: null, questions: [], replyTo: null });
  assert.deepEqual(waiting({ kind: "permission", message: null, questions: [] }), { state: "needs_me", reason: "Agent needs permission", since, message: null, questions: [], replyTo: null });
  // Recorded before waits had a kind.
  assert.deepEqual(waiting(null), { state: "needs_me", reason: "Agent needs permission", since, message: null, questions: [], replyTo: null });
});

test("a finished agent hands the ball back with its last message", () => {
  const ball = deriveBall({ ...col, agents: [agent("finished", "2026-01-01T00:00:01Z", "Merge or overwrite?")] });
  assert.deepEqual(ball, {
    state: "needs_me",
    reason: "Agent finished, your turn",
    since: "2026-01-01T00:00:01Z",
    message: "Merge or overwrite?", questions: [], replyTo: null,
  });
});

test("the most recent stopped agent decides the reason", () => {
  const ball = deriveBall({
    ...col,
    agents: [agent("finished", "2026-01-01T00:00:01Z"), agent("canceled", "2026-01-01T00:00:02Z")],
  });
  assert.equal(ball.reason, "Agent was stopped");
});

test("archived agents don't count", () => {
  assert.equal(deriveBall({ ...col, agents: [agent("archived", "2026-01-01T00:00:01Z")] }).state, "idle");
});

test("a human step with no running agent is waiting on me", () => {
  const ball = deriveBall({ stepId: "test", stepName: "Test", stepHasAgent: false, awaitingApproval: false, agents: [] });
  assert.equal(ball.state, "needs_me");
  assert.equal(ball.reason, "Ready for you: Test");
});

test("in a human step, its hook agent has the ball while it works, and then it's yours with its report", () => {
  const qa = { stepId: "test", stepName: "Tests & QA", stepHasAgent: false, awaitingApproval: false };
  const qaAgent = (state: BallAgent["state"], outcome: BallAgent["outcome"] = null, lastMessage: string | null = null) =>
    agent(state, "2026-01-01T00:00:05Z", lastMessage, outcome, null, "test", "QA");
  const review = agent("finished", "2026-01-01T00:00:01Z", "Converged", { kind: "done", message: "Converged" }, null, "review");
  assert.deepEqual(deriveBall({ ...qa, agents: [review, qaAgent("working")] }), { state: "working", reason: "QA agent working", since: "2026-01-01T00:00:05Z", message: null, questions: [], replyTo: null });
  assert.deepEqual(deriveBall({ ...qa, agents: [review, qaAgent("finished", { kind: "done", message: "Video and steps" })] }), {
    state: "needs_me",
    reason: "Ready for you: Tests & QA",
    since: "2026-01-01T00:00:05Z",
    message: "Video and steps", questions: [], replyTo: null,
  });
  const broke = deriveBall({ ...qa, agents: [review, qaAgent("finished", { kind: "issues", message: "Step 2 broke" })] });
  assert.deepEqual([broke.state, broke.reason, broke.message], ["needs_me", "Agent reported issues", "Step 2 broke"]);
  const silent = deriveBall({ ...qa, agents: [review, qaAgent("finished", null, "Recorded it")] });
  assert.deepEqual([silent.reason, silent.message], ["Ready for you: Tests & QA", "Recorded it"]);
  // Without a hook of its own, the step shows the newest step report that led here (QA's video, or Review's).
  assert.deepEqual(deriveBall({ ...qa, agents: [review] }), { state: "needs_me", reason: "Ready for you: Tests & QA", since: null, message: "Converged", questions: [], replyTo: null });
  const adhoc = agent("finished", "2026-01-01T00:00:09Z", "Looked around", { kind: "done", message: "Looked around" }, null, null);
  assert.equal(deriveBall({ ...qa, agents: [qaAgent("finished", { kind: "done", message: "Video" }), adhoc] }).message, null, "only the newest session counts");
  const questions = [{ text: "Which browser?", recommended: "Chrome", options: [] }];
  const asked = deriveBall({ ...qa, agents: [review, qaAgent("finished", { kind: "question", message: "", questions }, "1. Which browser?")] });
  assert.deepEqual([asked.reason, asked.message, asked.questions], ["Agent asked a question", null, questions], "a hook agent's question list, without its last words");
});

test("in a human step after a trivial conflict resolution, the ball reads ready to merge with its summary once QA has reported", () => {
  const qa = { stepId: "test", stepName: "Tests & QA", stepHasAgent: false, awaitingApproval: false, conflictsResolved: "Renumbered decision 52" };
  const qaAgent = (state: BallAgent["state"], outcome: BallAgent["outcome"] = null) => agent(state, "2026-01-01T00:00:05Z", null, outcome, null, "test", "QA");
  assert.deepEqual(deriveBall({ ...qa, agents: [qaAgent("finished", { kind: "done", message: "Video and steps" })] }), {
    state: "needs_me",
    reason: "Ready to merge: conflicts resolved (trivial)",
    since: "2026-01-01T00:00:05Z",
    message: "Renumbered decision 52",
    questions: [],
    replyTo: null,
  });
  assert.equal(deriveBall({ ...qa, agents: [] }).reason, "Ready to merge: conflicts resolved (trivial)");
  assert.equal(deriveBall({ ...qa, agents: [qaAgent("working")] }).reason, "QA agent working");
  const broke = deriveBall({ ...qa, agents: [qaAgent("finished", { kind: "issues", message: "Step 2 broke" })] });
  assert.deepEqual([broke.reason, broke.message], ["Agent reported issues", "Step 2 broke"]);
});

test("a step awaiting approval shows the reported work", () => {
  const ball = deriveBall({
    ...col,
    stepName: "Plan",
    awaitingApproval: true,
    agents: [agent("finished", "2026-01-01T00:00:01Z", "full text", { kind: "done", message: "The plan" })],
  });
  assert.deepEqual(ball, { state: "needs_me", reason: "Plan ready for approval", since: "2026-01-01T00:00:01Z", message: "The plan", questions: [], replyTo: null });
});

test("awaiting approval, a chat with an agent that reported earlier doesn't make its report the newest", () => {
  const first = { ...agent("finished", "2026-01-01T00:00:03Z", "chat", { kind: "done", message: "Old plan" }), reportAt: "2026-01-01T00:00:01Z" };
  const second = agent("finished", "2026-01-01T00:00:02Z", "", { kind: "done", message: "New plan" });
  const ball = deriveBall({ ...col, stepName: "Plan", awaitingApproval: true, agents: [first, second] });
  assert.deepEqual([ball.message, ball.since], ["New plan", "2026-01-01T00:00:02Z"]);
});

test("a reported question becomes the card's message", () => {
  const ball = deriveBall({ ...col, agents: [agent("finished", "2026-01-01T00:00:01Z", "long text", { kind: "question", message: "Merge or overwrite?", questions: [] })] });
  assert.equal(ball.reason, "Agent asked a question");
  assert.equal(ball.message, "Merge or overwrite?");
});

test("a script waiting for your click, or for its project's slot, says so after its name", () => {
  const base = { ...col, stepId: "deploy", stepName: "Deploy", agents: [] };
  const held = (detail: string, over: object) => deriveBall({ ...base, wrapup: { state: "held", position: 1, total: 1, name: "Deploy", kind: "command", detail, ...over } }).reason;
  assert.equal(held("Waiting for you to run it", { confirm: true }), "Deploy: waiting for you to run it");
  assert.equal(held("Waiting: FEAT-1 Search is running Deploy in repo", { inProject: true }), "Deploy: waiting: FEAT-1 Search is running Deploy in repo");
  assert.equal(held("3 uncommitted files", {}), "Deploy held: 3 uncommitted files");
});

test("a Done task's wrap-up decides its ball: running works, held and needs you need you, failed stays done", () => {
  const done = { ...col, stepId: "done", stepName: "Done", agents: [] };
  const wrapup = (state: "running" | "done" | "failed" | "held" | "needs_you" | "stopped", over: Partial<{ kind: "agent" | "archive-workspace" | "archive-sessions"; name: string; detail: string | null }> = {}) => ({
    state, position: 2, total: 4, name: "Retro", kind: "agent" as const, detail: null, ...over,
  });
  assert.deepEqual(deriveBall({ ...done, wrapup: wrapup("running") }), { state: "working", reason: "Wrapping up · Retro (2/4)", since: null, message: null, questions: [], replyTo: null });
  assert.deepEqual(deriveBall({ ...done, wrapup: wrapup("held", { kind: "archive-workspace", name: "Archive the workspace", detail: "3 uncommitted files" }) }), {
    state: "needs_me",
    reason: "Cleanup held: 3 uncommitted files",
    since: null,
    message: null, questions: [], replyTo: null,
  });
  assert.deepEqual(deriveBall({ ...done, wrapup: wrapup("needs_you", { detail: "Agent asked a question" }), wrapupAgent: agent("finished", "2026-01-01T00:00:03Z", "words", { kind: "question", message: "Which release?" }) }), {
    state: "needs_me",
    reason: "Retro: Agent asked a question",
    since: "2026-01-01T00:00:03Z",
    message: "Which release?",
    questions: [], replyTo: null,
  });
  const questions = [{ text: "Which release?", recommended: "4.2", options: [] }];
  const asked = deriveBall({ ...done, wrapup: wrapup("needs_you"), wrapupAgent: agent("finished", "2026-01-01T00:00:03Z", "1. Which release?", { kind: "question", message: "", questions }) });
  assert.deepEqual([asked.message, asked.questions], [null, questions], "a Done agent's question list, without its last words");
  const answered = deriveBall({ ...done, wrapup: wrapup("needs_you", { detail: "the agent reported question" }), wrapupAgent: agent("working", "2026-01-01T00:00:05Z") });
  assert.deepEqual([answered.state, answered.reason], ["working", "Wrapping up · Retro (2/4)"], "a waiting Done agent you've answered works again");
  assert.deepEqual(deriveBall({ ...done, wrapup: wrapup("failed", { detail: "exit 2" }) }), { state: "done", reason: "Retro failed", since: null, message: null, questions: [], replyTo: null });
  assert.equal(deriveBall({ ...done, wrapup: wrapup("done") }).reason, "Done");
  assert.equal(deriveBall({ ...done, wrapup: wrapup("stopped") }).state, "done");
  assert.equal(deriveBall({ ...done, wrapup: null }).state, "done");
  assert.equal(deriveBall({ ...col, wrapup: wrapup("done"), agents: [] }).state, "idle", "a finished list leaves the step's own ball");
});

test("a running Done agent that waits on you needs you, with what it waits on", () => {
  const done = { ...col, stepId: "done", stepName: "Done", agents: [] };
  const questions = [{ text: "Ship it?", recommended: null, options: [{ label: "Yes", description: null }] }];
  const waiting = { ...agent("permission", "2026-01-01T00:00:04Z"), wait: { kind: "question" as const, message: null, questions } };
  const ball = deriveBall({ ...done, wrapup: { state: "running", position: 2, total: 3, name: "Retro", kind: "agent", detail: null }, wrapupAgent: waiting });
  assert.deepEqual(ball, { state: "needs_me", reason: "Retro: Agent asked a question", since: "2026-01-01T00:00:04Z", message: null, questions, replyTo: null });
});

test("a permission or plan wait that can be answered carries what replying needs, with the agent that waits", () => {
  const request = { requestId: "r1", tool: "Bash", summary: "npm test", actions: [] };
  const waiting = (kind: "permission" | "plan", req: typeof request | undefined) => ({
    ...agent("permission", "2026-01-01T00:00:04Z", null, null, { kind, message: kind === "plan" ? "1. Do it" : null, questions: [], ...(req ? { request: req } : {}) }),
    id: "waiting",
  });
  const permission = taskBall({ ...col, agents: [waiting("permission", request)] });
  assert.deepEqual(permission.ball.request, { kind: "permission", ...request });
  assert.equal(permission.waiter?.id, "waiting");
  const plan = taskBall({ ...col, agents: [waiting("plan", request)] });
  assert.deepEqual(plan.ball.request, { kind: "plan", ...request });
  assert.equal(plan.ball.message, "1. Do it");
  // Recorded before requests were kept.
  const older = taskBall({ ...col, agents: [waiting("permission", undefined)] });
  assert.equal(older.ball.request, undefined);
  assert.equal(older.waiter, undefined);
  assert.ok(!("request" in deriveBall({ ...col, agents: [agent("working", "2026-01-01T00:00:04Z")] })));
});

test("a Done action's running agent that asks permission carries the request too", () => {
  const request = { requestId: "r1", tool: "Bash", summary: "ls", actions: [] };
  const waiting = agent("permission", "2026-01-01T00:00:04Z", null, null, { kind: "permission", message: null, questions: [], request });
  const ball = deriveBall({ ...col, stepId: "done", stepName: "Done", agents: [], wrapup: { state: "running", position: 2, total: 3, name: "Retro", kind: "agent", detail: null }, wrapupAgent: waiting });
  assert.deepEqual(ball.request, { kind: "permission", ...request });
});

test("taskBall's current session is the newest live session and agrees with the ball", () => {
  const archived = { ...agent("archived", "2026-01-01T00:00:09Z"), id: "archived" };
  const older = { ...agent("finished", "2026-01-01T00:00:01Z", "old words"), id: "older" };
  const newer = { ...agent("working", "2026-01-01T00:00:05Z"), id: "newer" };
  const input = { ...col, agents: [older, newer, archived] };
  const { ball, current } = taskBall(input);
  assert.equal(current?.id, "newer");
  assert.deepEqual(ball, deriveBall(input));
  assert.equal(taskBall({ ...col, stepId: "backlog", agents: [older, archived] }).current?.id, "older");
  assert.equal(taskBall({ ...col, agents: [archived] }).current, undefined);
});

test("a Deploy step's run decides its ball, ahead of the sessions left from earlier steps", () => {
  const deploy = { stepId: "deploy", stepName: "Deploy", stepHasAgent: false, awaitingApproval: false, agents: [agent("failed", "2026-01-01T00:00:00Z", "old")] };
  const run = (over: Partial<BallDeploy>): BallDeploy => ({
    kind: "deploy",
    state: "running",
    startedAt: "2026-01-01T01:00:00Z",
    finishedAt: null,
    exitCode: null,
    reason: null,
    outputTail: null,
    ...over,
  });
  const ball = (d: BallDeploy | null) => deriveBall({ ...deploy, deploy: d });
  assert.deepEqual(ball(run({})), { state: "working", reason: "Deploying", since: "2026-01-01T01:00:00Z", message: null, questions: [], replyTo: null });
  assert.deepEqual(ball(run({ kind: "check" })), { state: "working", reason: "Checking whether this needs a deploy", since: "2026-01-01T01:00:00Z", message: null, questions: [], replyTo: null });
  const finished = { finishedAt: "2026-01-01T01:05:00Z" };
  assert.deepEqual(ball(run({ ...finished, state: "succeeded", exitCode: 0, outputTail: "ok" })), {
    state: "needs_me",
    reason: "Deployed · check it works",
    since: "2026-01-01T01:05:00Z",
    message: null, questions: [], replyTo: null,
  });
  assert.deepEqual(ball(run({ ...finished, state: "failed", exitCode: 2, outputTail: "boom" })), {
    state: "needs_me",
    reason: "Deploy failed (exit 2)",
    since: "2026-01-01T01:05:00Z",
    message: "boom", questions: [], replyTo: null,
  });
  assert.deepEqual(ball(run({ ...finished, state: "unknown", reason: "Timed out after 15 min" })), {
    state: "needs_me",
    reason: "Deploy result unknown",
    since: "2026-01-01T01:05:00Z",
    message: "Timed out after 15 min", questions: [], replyTo: null,
  });
  assert.equal(ball(null).reason, "Agent failed", "before a run, the step is as before");
  assert.equal(deriveBall({ ...deploy, agents: [], deploy: null }).reason, "Ready for you: Deploy");
  assert.equal(deriveBall({ ...deploy, agents: [], deploy: run({ kind: "check", state: "proceed" }) }).reason, "Ready for you: Deploy");
});

test("a question outcome with a list shows its questions, and only its own message", () => {
  const questions = [{ text: "Which DB?", recommended: "Postgres", options: [] }];
  const asked = (message: string) => deriveBall({ ...col, agents: [agent("finished", "2026-01-01T00:00:01Z", "1. Which DB?", { kind: "question", message, questions })] });
  assert.deepEqual(asked("Two things before I plan."), {
    state: "needs_me", reason: "Agent asked a question", since: "2026-01-01T00:00:01Z", message: "Two things before I plan.", questions, replyTo: "message",
  });
  assert.equal(asked("").message, null, "the last words would repeat the questions");
  const plain = deriveBall({ ...col, agents: [agent("finished", "2026-01-01T00:00:01Z", "last words", { kind: "question", message: "", questions: [] })] });
  assert.deepEqual([plain.message, plain.questions], ["last words", []]);
});

test("a waiting agent's interactive questions are the ball's questions", () => {
  const questions = [{ text: "Which DB?", recommended: null, options: [{ label: "Postgres", description: null }] }];
  const ball = deriveBall({ ...col, agents: [agent("permission", "2026-01-01T00:00:01Z", "earlier words", null, { kind: "question", message: null, questions })] });
  assert.deepEqual([ball.reason, ball.message, ball.questions], ["Agent asked a question", null, questions]);
});

test("taskBall says which agent asked the pending questions, and how to reply to them", () => {
  const questions = [{ text: "Which DB?", recommended: null, options: [] }];
  const asked = { kind: "question" as const, message: "", questions };
  const ask = <A extends BallAgent>(input: BallInput<A>) => {
    const { ball, asker } = taskBall(input);
    return [(asker as { id?: string } | undefined)?.id, ball.replyTo];
  };
  const stopped = { ...agent("finished", "2026-01-01T00:00:02Z", null, asked), id: "column" };
  const older = { ...agent("finished", "2026-01-01T00:00:01Z", null, asked), id: "older" };
  assert.deepEqual(ask({ ...col, agents: [older, stopped] }), ["column", "message"], "a stopped column agent's question outcome");

  const qa = { stepId: "test", stepName: "Tests & QA", stepHasAgent: false, awaitingApproval: false };
  const hook = { ...agent("finished", "2026-01-01T00:00:05Z", null, asked, null, "test", "QA"), id: "hook" };
  assert.deepEqual(ask({ ...qa, agents: [hook] }), ["hook", "message"], "a hook agent's own outcome");

  const done = { ...col, stepId: "done", stepName: "Done" };
  const wrapup = { state: "needs_you" as const, position: 2, total: 3, name: "Retro", kind: "agent", detail: null };
  const retro = { ...agent("finished", "2026-01-01T00:00:03Z", null, asked), id: "retro" };
  assert.deepEqual(ask({ ...done, agents: [retro], wrapup, wrapupAgent: retro }), ["retro", "message"], "a Done action's needs you");

  const waiting = { ...agent("permission", "2026-01-01T00:00:04Z", null, null, { kind: "question", message: null, questions }), id: "waiting" };
  assert.deepEqual(ask({ ...col, agents: [waiting] }), ["waiting", null], "a prompt without its identity can't be answered");
  assert.deepEqual(ask({ ...done, agents: [waiting], wrapup: { ...wrapup, state: "running" }, wrapupAgent: waiting }), ["waiting", null], "a Done action's wait");

  const plain = { ...agent("finished", "2026-01-01T00:00:02Z", "words", { kind: "question", message: "Why?" }), id: "plain" };
  assert.deepEqual(ask({ ...col, agents: [plain] }), [undefined, null], "an ask without questions");
  assert.deepEqual(ask({ ...col, agents: [{ ...agent("working", "2026-01-01T00:00:02Z"), id: "w" }] }), [undefined, null]);
});

test("a newer ad-hoc session that reported nothing doesn't hide the step agent's report, and Open session follows the report", () => {
  const review = { ...agent("finished", "2026-01-01T00:00:01Z", "Blocked", { kind: "blocked", message: "No PR to review" }, null, "review"), id: "review" };
  const helper = { ...agent("finished", "2026-01-01T00:00:05Z", '{"update": true, "state": "Blocked: …"}', null, null, null), id: "helper" };
  const { ball, current } = taskBall({ ...col, stepId: "review", stepName: "Review", agents: [review, helper] });
  assert.equal(ball.reason, "Agent is blocked");
  assert.equal(ball.message, "No PR to review");
  assert.equal(current?.id, "review");
});

test("an ad-hoc session that reported decides, and so does one with no step agent beside it", () => {
  const review = agent("finished", "2026-01-01T00:00:01Z", "Blocked", { kind: "blocked", message: "No PR" }, null, "review");
  const reported = agent("finished", "2026-01-01T00:00:05Z", null, { kind: "done", message: "Fixed it by hand" }, null, null);
  assert.equal(deriveBall({ ...col, stepId: "review", agents: [review, reported] }).reason, "Step done, your turn");
  const alone = agent("finished", "2026-01-01T00:00:05Z", "Hello", null, null, null);
  assert.equal(deriveBall({ ...col, stepId: "review", agents: [alone] }).reason, "Agent finished, your turn");
});

test("awaiting approval, Open session goes to the session that reported, not a newer ad-hoc one", () => {
  const plan = { ...agent("finished", "2026-01-01T00:00:01Z", null, { kind: "done", message: "The plan" }), id: "plan" };
  const chat = { ...agent("finished", "2026-01-01T00:00:05Z", "Hi", null, null, null), id: "chat" };
  assert.equal(taskBall({ ...col, awaitingApproval: true, agents: [plan, chat] }).current?.id, "plan");
});

test("an ad-hoc session whose report went stale still counts as one that reported", () => {
  const review = { ...agent("finished", "2026-01-01T00:00:01Z", "Blocked", { kind: "blocked", message: "No PR" }, null, "review"), id: "review" };
  const reported = { ...agent("finished", "2026-01-01T00:00:05Z", "Chatted after", { kind: "done", message: "Fixed it by hand" }, null, null), outcome: null, id: "adhoc" };
  const { ball, current } = taskBall({ ...col, stepId: "review", agents: [review, reported] });
  assert.equal(ball.reason, "Agent finished, your turn");
  assert.equal(current?.id, "adhoc");
});

test("a newer run of the step with no report still decides over an older one's report", () => {
  const older = { ...agent("finished", "2026-01-01T00:00:01Z", null, { kind: "blocked", message: "No PR" }, null, "review"), id: "older" };
  const newer = { ...agent("finished", "2026-01-01T00:00:05Z", "Looked again", null, null, "review"), id: "newer" };
  const { ball, current } = taskBall({ ...col, stepId: "review", agents: [older, newer] });
  assert.equal(ball.reason, "Agent finished, your turn");
  assert.equal(current?.id, "newer");
});

test("Open session goes to the session that has the ball: the one waiting on you over a newer finished one", () => {
  const waiting = { ...agent("permission", "2026-01-01T00:00:01Z"), id: "waiting" };
  const finished = { ...agent("finished", "2026-01-01T00:00:05Z", null, null, null, null), id: "finished" };
  assert.equal(taskBall({ ...col, agents: [waiting, finished] }).current?.id, "waiting");
});

// --- parked items ---

test("isParked: a park holds only while the ball it was made for is still the task's ball", () => {
  const ball = { state: "needs_me" as const, reason: "Agent asked a question", since: "2026-10-30T10:00:00.000Z" };
  assert.equal(isParked(null, ball), false, "no park");
  assert.equal(isParked({ ...ball }, ball), true);
  assert.equal(isParked({ ...ball, state: "failed" }, ball), false, "another state");
  assert.equal(isParked({ ...ball, reason: "Agent is blocked" }, ball), false, "another reason");
  assert.equal(isParked({ ...ball, since: "2026-10-30T11:00:00.000Z" }, ball), false, "another since");
  const held = { state: "needs_me" as const, reason: "Cleanup held: dirty worktree", since: null };
  assert.equal(isParked({ ...held }, held), true, "a ball without a since time matches on state and reason");
});

test("needsYouNow: a Needs you item that isn't parked", () => {
  const needs = { archivedAt: null, ball: { state: "needs_me" as const }, parked: false };
  assert.equal(needsYouNow(needs), true);
  assert.equal(needsYouNow({ ...needs, ball: { state: "failed" } }), true);
  assert.equal(needsYouNow({ ...needs, parked: true }), false);
  assert.equal(needsYouNow({ ...needs, archivedAt: "2026-10-30T10:00:00.000Z" }), false);
});

test("off Done, a step's hooks decide its ball while they run or wait: running works, failed, waiting and stopped need you", () => {
  const build = { stepId: "build", stepName: "Build", stepHasAgent: true, awaitingApproval: false, agents: [] };
  const hooks = (state: "running" | "failed" | "needs_you" | "stopped", detail: string | null = null) => ({ state, position: 1, total: 2, name: "Lint", kind: "command", detail });
  assert.deepEqual([deriveBall({ ...build, wrapup: hooks("running") }).state, deriveBall({ ...build, wrapup: hooks("running") }).reason], ["working", "Lint running (1/2)"]);
  assert.deepEqual([deriveBall({ ...build, wrapup: hooks("failed", "exit 1") }).state, deriveBall({ ...build, wrapup: hooks("failed", "exit 1") }).reason], ["needs_me", "Lint failed: exit 1"]);
  assert.equal(deriveBall({ ...build, wrapup: hooks("needs_you", "the agent reported issues") }).reason, "Lint: the agent reported issues");
  assert.deepEqual([deriveBall({ ...build, wrapup: hooks("stopped", "The Lint session is gone") }).state, deriveBall({ ...build, wrapup: hooks("stopped", "The Lint session is gone") }).reason], ["needs_me", "Lint stopped: The Lint session is gone"]);
});

test("a merge step reads Merging PR #n while the merge runs, else that the merge didn't run, whatever earlier sessions did", () => {
  const merge = { stepId: "merge", stepName: "Merge", stepHasAgent: false, awaitingApproval: false, agents: [agent("finished", "2026-01-01T00:00:00Z", "Low risk", { kind: "done", message: "Low risk" }, null, "judge")] };
  const running = deriveBall({ ...merge, mergeStep: { running: true, prNumber: 205 } });
  assert.deepEqual([running.state, running.reason], ["working", "Merging PR #205"]);
  const idle = deriveBall({ ...merge, mergeStep: { running: false, prNumber: 205 } });
  assert.deepEqual([idle.state, idle.reason, idle.message], ["needs_me", "Merge didn't run", null]);
});

test("a human step shows the newest routed-in report, a question or issues included, so Review reads Judge risk's reasoning", () => {
  const review = { stepId: "review", stepName: "Review", stepHasAgent: false, awaitingApproval: false };
  const ci = agent("finished", "2026-01-01T00:00:01Z", null, { kind: "done", message: "Fixed the build" }, null, "fix");
  const judge = agent("finished", "2026-01-01T00:00:02Z", "bye", { kind: "question", message: "React 19 is a major: risky" }, null, "judge");
  const ball = deriveBall({ ...review, agents: [ci, judge], routedHere: ["judge:question", "judge:issues"] });
  assert.deepEqual([ball.state, ball.reason, ball.message], ["needs_me", "Ready for you: Review", "React 19 is a major: risky"]);
  // A question nothing routes here (left behind when you moved the task) isn't what the step is about.
  assert.equal(deriveBall({ ...review, agents: [ci, judge] }).message, "Fixed the build");
});
