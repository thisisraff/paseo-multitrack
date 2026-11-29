import { test } from "node:test";
import assert from "node:assert/strict";
import { reasonLabel, type ReasonInput } from "../shared/reason-label.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const research = builtinTracks.find("research")!;

const q = { text: "Which DB?", recommended: null, options: [] };

function at(stepId: string, reason: string, over: Partial<ReasonInput> = {}): ReasonInput {
  return { stepId, gate: null, wrapup: null, deploy: null, ball: { state: "needs_me", reason, questions: [] }, ...over };
}

test("an approval gate reads Approval", () => {
  assert.equal(reasonLabel(at("plan", "Plan ready for approval", { gate: "approval" }), feature), "Approval");
});

test("an agent at an approval gate that waits on you again reads its wait, not Approval", () => {
  assert.equal(reasonLabel(at("plan", "Agent needs permission", { gate: "approval" }), feature), "Permission");
  assert.equal(reasonLabel(at("plan", "Agent wants plan approval", { gate: "approval" }), feature), "Plan");
  assert.equal(reasonLabel(at("plan", "Agent asked a question", { gate: "approval" }), feature), "Question");
});

test("an agent waiting on plan approval reads Plan, on permission Permission, on a question Question", () => {
  assert.equal(reasonLabel(at("build", "Agent wants plan approval"), feature), "Plan");
  assert.equal(reasonLabel(at("build", "Agent needs permission"), feature), "Permission");
  assert.equal(reasonLabel(at("build", "Agent asked a question"), feature), "Question");
});

test("a question outcome reads Question, with or without a question list", () => {
  assert.equal(reasonLabel(at("define", "Agent asked a question"), feature), "Question");
  assert.equal(reasonLabel(at("test", "Ready for you: Tests & QA", { ball: { state: "needs_me", reason: "Ready for you: Tests & QA", questions: [q] } }), feature), "Question");
});

test("blocked and issues outcomes read Blocked and Issues", () => {
  assert.equal(reasonLabel(at("build", "Agent is blocked"), feature), "Blocked");
  assert.equal(reasonLabel(at("build", "Agent reported issues"), feature), "Issues");
});

test("a failed agent or a failed deploy reads Failed; an unknown run result reads its step's name", () => {
  assert.equal(reasonLabel({ ...at("build", "Agent failed"), ball: { state: "failed", reason: "Agent failed", questions: [] } }, feature), "Failed");
  assert.equal(reasonLabel(at("deploy", "Deploy failed (exit 1)", { deploy: { state: "failed" } }), feature), "Failed");
  assert.equal(reasonLabel(at("test", "Deploy result unknown", { deploy: { state: "unknown" } }), feature), "Tests & QA");
});

test("a human step reads its name, Tests & QA included", () => {
  assert.equal(reasonLabel(at("test", "Ready for you: Tests & QA"), feature), "Tests & QA");
  assert.equal(reasonLabel(at("decide", "Ready for you: Decide"), research), "Decide");
  assert.equal(reasonLabel(at("deploy", "Deployed · check it works", { deploy: { state: "succeeded" } }), feature), "Deploy");
  assert.equal(reasonLabel(at("test", "Ready to merge: conflicts resolved (trivial)"), feature), "Tests & QA");
  assert.equal(reasonLabel(at("decide", "Ready to merge: conflicts resolved (trivial)"), research), "Decide");
});

test("an agent step that finished, reported done, or was stopped reads Your turn", () => {
  for (const reason of ["Step done, your turn", "Agent finished, your turn", "Agent was stopped"]) {
    assert.equal(reasonLabel(at("build", reason), feature), "Your turn", reason);
  }
});

test("a held cleanup reads Cleanup, another held Done action Held", () => {
  const held = (kind: string) => at("done", "held", { wrapup: { state: "held", name: "Something", kind } });
  assert.equal(reasonLabel(held("archive-workspace"), feature), "Cleanup");
  assert.equal(reasonLabel(held("archive-sessions"), feature), "Cleanup");
  assert.equal(reasonLabel(held("delete-branch"), feature), "Held");
});

test("a script waiting for you to run it reads its name, as a step of yours does", () => {
  assert.equal(reasonLabel(at("deploy", "needs_me", { wrapup: { state: "held", name: "Deploy", kind: "command", confirm: true } }), feature), "Deploy");
  assert.equal(reasonLabel(at("deploy", "needs_me", { wrapup: { state: "held", name: "Deploy", kind: "command" } }), feature), "Held");
});

test("a Done agent action needing you follows the same rules on its own reason", () => {
  const action = (state: "needs_you" | "running", reason: string, questions = [q]) =>
    at("done", `Retro: ${reason}`, { wrapup: { state, name: "Retro", kind: "agent" }, ball: { state: "needs_me", reason: `Retro: ${reason}`, questions } });
  assert.equal(reasonLabel(action("needs_you", "Agent asked a question"), feature), "Question");
  assert.equal(reasonLabel(action("running", "Agent needs permission", []), feature), "Permission");
  assert.equal(reasonLabel(action("needs_you", "Agent is blocked", []), feature), "Blocked");
  assert.equal(reasonLabel(action("needs_you", "Step done, your turn", []), feature), "Your turn");
});

test("a ball that isn't waiting on you has no label", () => {
  for (const state of ["working", "idle", "backlog", "done"] as const) {
    assert.equal(reasonLabel({ ...at("build", "x"), ball: { state, reason: "x", questions: [] } }, feature), null, state);
  }
});

test("off Done, a step's failed hook reads Failed, and a hook agent's question reads Question, not the step's name", () => {
  const hook = (state: "failed" | "needs_you" | "stopped") => ({ state, name: "Look", kind: "agent" });
  const at = (state: "failed" | "needs_you" | "stopped", reason: string, questions = 0) => ({
    ball: { state: "needs_me" as const, reason, questions: Array.from({ length: questions }, () => ({ text: "Q?", recommended: null, options: [] })) },
    stepId: "test",
    gate: null,
    wrapup: hook(state),
    deploy: null,
  });
  assert.equal(reasonLabel(at("failed", "Look failed: exit 1"), feature), "Failed");
  assert.equal(reasonLabel(at("needs_you", "Look: Agent asked a question", 1), feature), "Question");
  assert.equal(reasonLabel(at("needs_you", "Look: Agent reported issues"), feature), "Issues");
  assert.equal(reasonLabel(at("stopped", "Look stopped: its session is gone"), feature), "Your turn");
});
