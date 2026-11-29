import { test } from "node:test";
import assert from "node:assert/strict";
import { statusSession, yourMove, type YourMoveInput } from "../shared/your-move.ts";
import { BACKLOG, DONE, type Track } from "../shared/tracks.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const ball = (over: Partial<YourMoveInput["task"]["ball"]> = {}) => ({ state: "idle" as const, reason: "Idle", since: null, questions: [], replyTo: null, ...over });
const question = { text: "Which DB?", recommended: null, options: [] };
const plan = { kind: "plan" as const, requestId: "r", tool: null, summary: null, actions: [] };
const permission = { kind: "permission" as const, requestId: "r", tool: "Bash", summary: "npm test", actions: [] };

function input(task: Partial<YourMoveInput["task"]> = {}, rest: Partial<Omit<YourMoveInput, "task">> = {}): YourMoveInput {
  return {
    track: feature,
    task: { stepId: "build", gate: null, archivedAt: null, workspaceId: "wks_1", currentAgentId: null, pr: null, deploy: null, wrapup: null, ball: ball(), ...task },
    agents: [],
    latestEvent: null,
    offerStart: true,
    ...rest,
  };
}

test("an archived task is about Unarchive, whatever waits", () => {
  assert.equal(yourMove(input({ archivedAt: "2026-10-01T10:00:00.000Z", ball: ball({ state: "needs_me", questions: [question], replyTo: "message" }) })).kind, "archived");
});

test("questions the tracker can answer come first, then a request, then waits it can't answer", () => {
  const asking = ball({ state: "needs_me", questions: [question], replyTo: "message", request: plan });
  assert.equal(yourMove(input({ ball: asking })).kind, "questions");
  assert.equal(yourMove(input({ stepId: "plan", ball: ball({ state: "needs_me", request: plan }) })).kind, "plan");
  assert.equal(yourMove(input({ ball: ball({ state: "needs_me", request: permission }) })).kind, "permission");
});

test("questions the tracker can't answer name the waiting session, and mark its row", () => {
  const agents = [{ agentId: "agt_1", stepId: "define", state: "finished" as const, label: "Define" }];
  const move = yourMove(input({ stepId: "define", currentAgentId: "agt_1", ball: ball({ state: "needs_me", questions: [question], replyTo: null }) }, { agents }));
  assert.equal(move.kind, "wait-elsewhere");
  assert.equal(move.waitingAgentId, "agt_1");
  assert.equal(move.headline, "Define is waiting on you: answer it in its session.");
});

test("a session waiting on a permission the tracker didn't record is a wait elsewhere", () => {
  const agents = [{ agentId: "agt_2", stepId: "build", state: "permission" as const, label: "Build" }];
  const move = yourMove(input({ ball: ball({ state: "needs_me", reason: "Waiting for permission" }) }, { agents }));
  assert.equal(move.kind, "wait-elsewhere");
  assert.equal(move.waitingAgentId, "agt_2");
});

test("an approval gate, then a human step", () => {
  assert.equal(yourMove(input({ stepId: "plan", gate: "approval", ball: ball({ state: "needs_me" }) })).kind, "approval");
  const qa = yourMove(input({ stepId: "test", ball: ball({ state: "needs_me" }), pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "open" } }));
  assert.equal(qa.kind, "step");
  assert.equal(qa.headline, "PR #42 is open: merge it to move on.");
});

test("a human step whose PR conflicts says to rebase it first", () => {
  const qa = yourMove(input({ stepId: "test", ball: ball({ state: "needs_me" }), pr: { number: 210, url: "https://github.com/o/r/pull/210", state: "open" }, prConflictsWith: "main" }));
  assert.equal(qa.headline, "PR #210 conflicts with main: rebase it first.");
});

test("Done's held, failed, waiting and stopped wrap-ups, and a kept workspace, are wrap-up moves", () => {
  for (const state of ["held", "failed", "needs_you", "stopped", "done"] as const) {
    const wrapup = { state, position: 2, total: 2, name: "Archive the workspace", kind: "archive-workspace" as const, detail: "uncommitted changes", agentId: null, run: null };
    assert.equal(yourMove(input({ stepId: "done", ball: ball({ state: "done" }), wrapup })).kind, "wrapup", state);
  }
  assert.equal(yourMove(input({ stepId: "done", ball: ball({ state: "done" }), workspaceId: null })).kind, "delivered");
});

test("Start the step's agent: an agent step with nothing running and nothing needing you", () => {
  assert.equal(yourMove(input()).kind, "start-agent");
  assert.equal(yourMove(input()).headline, "Nothing is running in Build.");
  assert.equal(yourMove(input({}, { offerStart: false })).kind, "idle", "the pane never offers it");
  const running = [{ agentId: "a", stepId: "build", state: "working" as const, label: "Build" }];
  assert.equal(yourMove(input({ ball: ball({ state: "working" }) }, { agents: running, latestEvent: "Build agent started" })).kind, "working");
  for (const stepId of ["backlog", "test", "done"]) assert.notEqual(yourMove(input({ stepId, workspaceId: null })).kind, "start-agent", stepId);
});

test("while an agent works, the headline is the latest timeline event", () => {
  const running = [{ agentId: "a", stepId: "build", state: "working" as const, label: "Build" }];
  const move = yourMove(input({ ball: ball({ state: "working" }) }, { agents: running, latestEvent: "Build agent started" }));
  assert.equal(move.kind, "working");
  assert.equal(move.headline, "Build agent started");
});

test("Done with a removed workspace is delivered", () => {
  assert.equal(yourMove(input({ stepId: "done", workspaceId: null, ball: ball({ state: "done" }) })).kind, "delivered");
});

test("Done with a PR closed without merging says so instead of Delivered", () => {
  const pr = { number: 7, url: "https://github.com/o/r/pull/7", state: "closed" as const };
  assert.equal(yourMove(input({ stepId: "done", workspaceId: null, pr, ball: ball({ state: "done" }) })).headline, "PR #7 closed without merging.");
  assert.equal(yourMove(input({ stepId: "done", pr, ball: ball({ state: "done" }) })).headline, "PR #7 closed without merging. The workspace is kept.");
  assert.equal(yourMove(input({ stepId: "done", workspaceId: null, pr: { ...pr, state: "merged" }, ball: ball({ state: "done" }) })).headline, "Delivered.");
});

const inBacklog = { stepId: "backlog", workspaceId: null, ball: ball({ state: "backlog" }) };

test("a Backlog task whose track opens with an agent step is about starting it", () => {
  assert.deepEqual(yourMove(input(inBacklog)), { kind: "backlog", headline: "In Backlog: nothing runs until you start it.", waitingAgentId: null });
});

test("a Backlog task whose track opens with a human step is about moving it", () => {
  const track: Track = { id: "decide", name: "Decide first", description: "", workspace: "main", steps: [BACKLOG, { id: "decide", name: "Decide", agent: false }, DONE] };
  assert.deepEqual(yourMove(input(inBacklog, { track })), { kind: "backlog", headline: "In Backlog: nothing runs until it moves.", waitingAgentId: null });
});

test("an archived Backlog task is still about Unarchive, and an unknown track offers nothing", () => {
  assert.equal(yourMove(input({ ...inBacklog, archivedAt: "2026-10-01T10:00:00.000Z" })).kind, "archived");
  assert.deepEqual(yourMove(input(inBacklog, { track: undefined })), { kind: "idle", headline: "In Backlog: nothing runs until it moves.", waitingAgentId: null });
});

test("off Done, a step's hooks that failed, wait on you or stopped are the move: on an agent step and on a human step alike", () => {
  const hooks = (state: "failed" | "needs_you" | "stopped" | "running") => ({ state, position: 1, total: 1, name: "Lint", kind: "command" as const, detail: "exit 1", agentId: null, run: null });
  const needsMe = ball({ state: "needs_me", reason: "Lint failed: exit 1" });
  for (const stepId of ["build", "test"]) {
    assert.deepEqual([yourMove(input({ stepId, ball: needsMe, wrapup: hooks("failed") })).kind, yourMove(input({ stepId, ball: needsMe, wrapup: hooks("failed") })).headline], ["wrapup", "Lint failed: retry it, or skip this hook."], stepId);
    assert.equal(yourMove(input({ stepId, ball: needsMe, wrapup: hooks("needs_you") })).kind, "wrapup", stepId);
    assert.equal(yourMove(input({ stepId, ball: needsMe, wrapup: hooks("stopped") })).headline, "Hooks stopped before Lint.", stepId);
  }
  assert.equal(yourMove(input({ ball: ball({ state: "working", reason: "Lint running (1/1)" }), wrapup: hooks("running") })).kind, "working");
});

test("a script waiting for your click or for its project's slot, or running in the main checkout, is the move", () => {
  const deploy = (state: "held" | "running", detail: string | null, over: object) => ({ state, position: 1, total: 2, name: "Deploy", kind: "command" as const, detail, agentId: null, run: null, ...over });
  const needsMe = ball({ state: "needs_me" });
  assert.deepEqual(
    [yourMove(input({ stepId: "test", ball: needsMe, wrapup: deploy("held", "Waiting for you to run it", { confirm: true, inProject: true }) })).headline, yourMove(input({ stepId: "test", ball: needsMe, wrapup: deploy("held", "Waiting for you to run it", { confirm: true }) })).kind],
    ["Deploy is waiting for you to run it.", "wrapup"],
  );
  assert.equal(yourMove(input({ stepId: "test", ball: needsMe, wrapup: deploy("held", "Waiting: FEAT-2 Search is running Deploy in repo", { inProject: true }) })).headline, "Waiting: FEAT-2 Search is running Deploy in repo.");
  const running = yourMove(input({ stepId: "test", ball: ball({ state: "working", reason: "Deploy running (1/2)" }), wrapup: deploy("running", null, { inProject: true }) }));
  assert.deepEqual([running.kind, running.headline], ["wrapup", "Deploy running (1/2)"]);
});

test("while a human step's hooks run, the move is the step (Request changes stays), headed by what runs", () => {
  const running = { state: "running" as const, position: 1, total: 1, name: "Record", kind: "agent" as const, detail: null, agentId: "agt_1", run: null };
  const move = yourMove(input({ stepId: "test", ball: ball({ state: "working", reason: "Record running (1/1)" }), wrapup: running }, { latestEvent: "Agent started working" }));
  assert.deepEqual([move.kind, move.headline], ["step", "Record running (1/1)"]);
});

test("a script step's move: Stop while it runs, Retry after a failed or failing run, Run before any; its hooks come first", () => {
  const ci: Track = { ...feature, steps: [BACKLOG, { id: "tests", name: "Tests", agent: false, script: { command: "npm test" } }, DONE] };
  const run = (over: Partial<NonNullable<YourMoveInput["task"]["deploy"]>>) => ({ id: "dpl_1", kind: "script" as const, state: "running" as const, command: "npm test", startedAt: "t", finishedAt: null, exitCode: null, reason: null, outputTail: null, ...over });
  const at = (task: Partial<YourMoveInput["task"]>) => yourMove(input({ stepId: "tests", ...task }, { track: ci }));
  assert.deepEqual(at({ deploy: run({}), ball: ball({ state: "working" }) }), { kind: "script", headline: "Running `npm test`.", waitingAgentId: null });
  assert.deepEqual(at({ deploy: run({ state: "failed", exitCode: 1 }), ball: ball({ state: "needs_me" }) }), { kind: "script", headline: "Retry it, or move the task on.", waitingAgentId: null });
  assert.equal(at({ deploy: run({ state: "unknown" }), ball: ball({ state: "needs_me" }) }).kind, "script");
  assert.deepEqual(at({ ball: ball({ state: "needs_me" }) }), { kind: "script", headline: "Nothing has run in Tests.", waitingAgentId: null });
  const hooks = { state: "failed" as const, position: 0, total: 1, name: "Lint", kind: "command", detail: "exit 1", agentId: null, run: null, results: [] };
  assert.equal(at({ wrapup: hooks as unknown as YourMoveInput["task"]["wrapup"], ball: ball({ state: "needs_me" }) }).kind, "wrapup");
});

test("the status names the session behind it: the one waiting or working, and none for the task's own states", () => {
  const session = (agentId: string, state: "working" | "finished" | "permission" | "failed", stepId = "build") => ({ agentId, stepId, state, label: agentId });
  const named = (task: Partial<YourMoveInput["task"]>, agents: YourMoveInput["agents"], rest: Partial<YourMoveInput> = {}) => {
    const given = input(task, { agents, ...rest });
    return statusSession(yourMove(given), given);
  };
  assert.equal(named({ currentAgentId: "run", ball: ball({ state: "working" }) }, [session("old", "finished", "plan"), session("run", "working")]), "run");
  // The ball is with the newest working session, not the first one running in the step.
  assert.equal(named({ currentAgentId: "new", ball: ball({ state: "working" }) }, [session("older", "working"), session("new", "working")]), "new");
  // A hook's script beside a session still running elsewhere: the status is the task's own.
  // The server's currentAgentId falls back to that session, the newest live one.
  const hook = (agentId: string | null) => ({ state: "running" as const, position: 1, total: 1, name: "Lint", kind: agentId ? "agent" : "command", detail: null, agentId, run: null }) as NonNullable<YourMoveInput["task"]["wrapup"]>;
  assert.equal(named({ currentAgentId: "other", wrapup: hook(null), ball: ball({ state: "working" }) }, [session("other", "working", "plan")]), null);
  // A hook agent running is the session working.
  assert.equal(named({ currentAgentId: "hook", wrapup: hook("hook"), ball: ball({ state: "working" }) }, [session("other", "working", "plan"), session("hook", "working")]), "hook");
  // A hook agent's question the tracker can answer: the asker, not the newest session.
  const asking = { state: "needs_you" as const, name: "QA", agentId: "hook" } as NonNullable<YourMoveInput["task"]["wrapup"]>;
  assert.equal(named({ currentAgentId: "b", wrapup: asking, ball: ball({ state: "needs_me", questions: [question], replyTo: "message" }) }, [session("hook", "finished"), session("b", "finished")]), "hook");
  // A hook's script holds the task as working with no session running: the status is the task's own.
  assert.equal(named({ currentAgentId: "old", ball: ball({ state: "working" }) }, [session("old", "finished")]), null);
  assert.equal(named({ stepId: "plan", currentAgentId: "p", ball: ball({ state: "needs_me", request: plan }) }, [session("p", "finished", "plan")]), "p");
  assert.equal(named({ currentAgentId: "p", ball: ball({ state: "needs_me", request: permission }) }, [session("p", "working"), session("hook", "permission")]), "hook");
  assert.equal(named({ currentAgentId: "f", ball: ball({ state: "failed", reason: "Build failed" }) }, [session("f", "failed")], { offerStart: false }), "f");
  assert.equal(named({ stepId: "test", currentAgentId: "r", ball: ball({ state: "needs_me" }) }, [session("r", "finished", "review")]), null);
  assert.equal(named({ stepId: "backlog", ball: ball({ state: "backlog" }) }, []), null);
});

test("a merge step's move is its merge: running, or Run Merge when it didn't run", () => {
  const deps: Track = { ...feature, merges: true, steps: [BACKLOG, { id: "merge", name: "Merge", agent: false, merge: true, routes: { issues: "done" } }, DONE] };
  const at = (b: ReturnType<typeof ball>) => yourMove(input({ stepId: "merge", ball: b }, { track: deps }));
  assert.deepEqual(at(ball({ state: "working", reason: "Merging PR #42" })), { kind: "working", headline: "Merging PR #42", waitingAgentId: null });
  assert.deepEqual(at(ball({ state: "needs_me", reason: "Merge didn't run" })), { kind: "merge", headline: "Run Merge, or move the task on.", waitingAgentId: null });
});
