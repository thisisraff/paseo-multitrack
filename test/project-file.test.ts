import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseProjectFile } from "../shared/project-file.ts";
import { readProjectFile } from "../server/project-file.ts";
import { checkout } from "./fakes.ts";

const QA = { command: "npm run dev -- --port {port}", url: "http://127.0.0.1:{port}/", notes: "Sign in as demo." };

test("the project file names its commands: a bare command line, or a command with a URL and notes", () => {
  assert.deepEqual(parseProjectFile({ commands: { lint: "npm run lint", qa: QA } }).commands, { lint: { command: "npm run lint" }, qa: QA });
  assert.deepEqual(parseProjectFile({ commands: { serve: { command: "serve", url: "https://localhost/" } } }).commands, { serve: { command: "serve", url: "https://localhost/" } });
  assert.deepEqual(parseProjectFile(null), { commands: {}, prompts: {}, warnings: [] });
  assert.deepEqual(parseProjectFile({}), { commands: {}, prompts: {}, warnings: [] });
});

test("the project file names its prompts: a name like a command's, and text", () => {
  const file = parseProjectFile({ prompts: { deploy: "Say what deploying {task.key} takes." } });
  assert.deepEqual(file.prompts, { deploy: "Say what deploying {task.key} takes." });
  assert.deepEqual(parseProjectFile({}).prompts, {});
  assert.throws(() => parseProjectFile({ prompts: { Deploy: "x" } }), /prompts\.Deploy/);
  assert.throws(() => parseProjectFile({ prompts: { deploy: "  " } }), /prompts\.deploy/);
  assert.throws(() => parseProjectFile({ prompts: { deploy: { text: "x" } } }), /prompts\.deploy/);
});

test("a top-level qa section is an error that says to write it as commands.qa", () => {
  assert.throws(() => parseProjectFile({ qa: QA }), /qa: moved under commands: write it as commands\.qa/);
  assert.throws(() => parseProjectFile({ qa: QA, commands: { lint: "npm run lint" } }), /write it as commands\.qa/);
});

test("command names are lowercase letters, digits and dashes", () => {
  assert.throws(() => parseProjectFile({ commands: { Lint: "npm run lint" } }), /commands/);
  assert.throws(() => parseProjectFile({ commands: { "type check": "tsc" } }), /commands/);
  assert.throws(() => parseProjectFile({ commands: { lint: "" } }), /commands\.lint/);
});

test("an older file's deploy section reads as commands.deploy and prompts.deploy, and one bad section fails the whole file", () => {
  assert.deepEqual(parseProjectFile({ deploy: { command: "./ship.sh" } }), { commands: { deploy: { command: "./ship.sh" } }, prompts: {}, warnings: [] });
  assert.deepEqual(parseProjectFile({ deploy: { command: "./ship.sh", prompt: "Say what it takes." } }), { commands: { deploy: { command: "./ship.sh" } }, prompts: { deploy: "Say what it takes." }, warnings: [] });
  assert.deepEqual(parseProjectFile({ commands: { qa: QA }, deploy: { nothingToDeploy: true } }), { commands: { qa: QA }, prompts: {}, warnings: [] });
  assert.throws(() => parseProjectFile({ commands: { qa: { ...QA, url: "nope" } }, deploy: { nothingToDeploy: true } }), /qa\.url/);
  assert.throws(() => parseProjectFile({ commands: { lint: 3 }, deploy: { nothingToDeploy: true } }), /commands\.lint/);
  assert.throws(() => parseProjectFile({ deploy: {} }), /deploy/);
});

test("deploy.timeoutMinutes is read and ignored, with a warning: the time limit is the hook's minutes in the track", () => {
  const file = parseProjectFile({ deploy: { command: "./ship.sh", timeoutMinutes: 2 } });
  assert.deepEqual(file.commands, { deploy: { command: "./ship.sh" } });
  assert.deepEqual(file.warnings, ["deploy.timeoutMinutes is ignored: the deploy script's time limit is its hook's minutes in the track (15 by default)"]);
});

test("deploy.check is an error naming it; an old and a new name for the same value are an error", () => {
  assert.throws(() => parseProjectFile({ deploy: { command: "./ship.sh", check: { command: "./needs.sh", skipExit: 3 } } }), /deploy\.check was removed/);
  assert.throws(() => parseProjectFile({ deploy: { command: "./ship.sh" }, commands: { deploy: "./other.sh" } }), /write the deploy command as commands\.deploy or as deploy\.command, not both/);
  assert.throws(() => parseProjectFile({ deploy: { prompt: "a" }, prompts: { deploy: "b" } }), /write the deploy prompt as prompts\.deploy or as deploy\.prompt, not both/);
  assert.throws(() => parseProjectFile({ deploy: { nothingToDeploy: true, command: "./ship.sh" } }), /nothingToDeploy/);
});

test("a broken project file says what's wrong and where", () => {
  assert.throws(() => parseProjectFile({ commands: { qa: { ...QA, url: "localhost:3000" } } }), /commands\.qa\.url: the URL must start with/);
  assert.throws(() => parseProjectFile({ commands: { qa: { ...QA, comand: "typo" } } }), /comand/);
  assert.throws(() => parseProjectFile({ qas: QA }), /qas/);
  assert.throws(() => parseProjectFile(["a", "list"]));
});

test("reading a project file: none, one that's ok, or why it can't be read", () => {
  assert.deepEqual(readProjectFile(checkout()), { state: "missing" });
  assert.deepEqual(readProjectFile(join(checkout(), "no-such-dir")), { state: "missing" });
  const dotPaseoIsAFile = checkout();
  writeFileSync(join(dotPaseoIsAFile, ".paseo"), "");
  assert.deepEqual(readProjectFile(dotPaseoIsAFile), { state: "missing" });

  assert.deepEqual(readProjectFile(checkout("")), { state: "ok", file: { commands: {}, prompts: {}, warnings: [] } });
  const ok = readProjectFile(checkout(`commands:\n  qa:\n    command: serve\n    url: http://127.0.0.1:{port}/\n`));
  assert.equal(ok.state === "ok" && ok.file.commands.qa?.command, "serve");

  const badYaml = readProjectFile(checkout("qa: [unclosed"));
  assert.equal(badYaml.state, "error");
  const invalid = readProjectFile(checkout("commands:\n  qa:\n    command: serve\n    url: nope\n"));
  assert.match(invalid.state === "error" ? invalid.error : "", /qa\.url/);
});

test("this repo's own project file reads, with its qa and deploy commands", () => {
  const read = readProjectFile(join(import.meta.dirname, ".."));
  assert.equal(read.state, "ok");
  assert.ok(read.state === "ok" && read.file.commands.qa?.command.includes("scripts/qa-app.mjs --port {port}"));
  assert.equal(read.state === "ok" && read.file.commands.deploy?.command, "scripts/deploy-plugin.sh");
  assert.deepEqual(read.state === "ok" && read.file.warnings, []);
});
