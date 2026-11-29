import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { neededValues, projectValues, type ProjectLookup } from "../server/project-values.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { checkout } from "./fakes.ts";

// A project's commands and prompts (decisions 51 and 72): from the task's worktree's project file,
// else the main checkout's. A broken file is an error, never "nothing defined".

const file = (command: string) => `commands:\n  qa:\n    command: ${command}\n    url: http://127.0.0.1:{port}/\n`;
const commands = (lookup: ProjectLookup) => (lookup.state === "ok" ? lookup.commands : assert.fail(`unexpected error: ${lookup.error}`));

test("the commands come from the task's worktree's file, with or without a trailing slash, over the main checkout's", () => {
  assert.deepEqual(commands(projectValues(`${checkout(file("from-worktree"))}/`, checkout(file("from-main")))), { qa: { command: "from-worktree", url: "http://127.0.0.1:{port}/" } });
  assert.deepEqual(commands(projectValues(checkout("commands:\n  lint: npm run lint\n"), checkout())), { lint: { command: "npm run lint" } });
});

test("a worktree without the file, or no worktree, reads the main checkout's", () => {
  assert.equal(commands(projectValues(checkout(), checkout(file("from-main")))).qa!.command, "from-main");
  assert.equal(commands(projectValues(null, checkout(file("from-main")))).qa!.command, "from-main");
});

test("no file anywhere means nothing defined", () => {
  assert.deepEqual(projectValues(checkout(), checkout()), { state: "ok", commands: {}, prompts: {} });
});

test("a worktree file without a command means no such command: a branch can remove its own", () => {
  assert.deepEqual(commands(projectValues(checkout("commands:\n  lint: npm run lint\n"), checkout(file("from-main")))), { lint: { command: "npm run lint" } });
});

test("a broken worktree file is an error naming it, with no fallback to the main checkout's", () => {
  const worktree = checkout("qa: [unclosed");
  const lookup = projectValues(worktree, checkout(file("from-main")));
  assert.equal(lookup.state, "error");
  assert.equal(lookup.state === "error" && lookup.file, join(worktree, PROJECT_FILE));
});

test("a broken main checkout file is an error that says what's wrong", () => {
  const lookup = projectValues(null, checkout("commands:\n  qa:\n    command: serve\n    url: nope\n"));
  assert.match(lookup.state === "error" ? lookup.error : "", /qa\.url/);
});

test("the prompts come from the same file as the commands", () => {
  const lookup = projectValues(checkout("prompts:\n  deploy: Say what deploying takes.\n"), checkout("prompts:\n  deploy: from main\n"));
  assert.deepEqual(lookup, { state: "ok", commands: {}, prompts: { deploy: "Say what deploying takes." } });
});

test("a library prompt resolves under the project's prompts: the project file, then the library", () => {
  const library = { review: "Library review, {prompts.header}", header: "library header" };
  const ok = { state: "ok" as const, commands: {}, prompts: { header: "project header" } };
  const needed = neededValues("{prompts.review}", ok, library);
  assert.equal(needed.problem, null);
  assert.deepEqual(needed.prompts, { review: "Library review, {prompts.header}", header: "project header" });
});

test("a reference no one defines blocks with its name; a loop blocks with the loop", () => {
  const ok = { state: "ok" as const, commands: {}, prompts: {} };
  assert.deepEqual([neededValues("{prompts.gone}", ok, {}).problem, neededValues("{prompts.gone}", ok, {}).missing], ["this project defines no gone prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name", { kind: "prompt", name: "gone" }]);
  const loop = neededValues("{prompts.a}", ok, { a: "{prompts.a}" });
  assert.match(loop.problem ?? "", /loops: a → a/);
  assert.equal(loop.broken, false);
});

test("with a project file that doesn't read, library-only references still resolve; one needing a project value is broken", () => {
  const broken = { state: "error" as const, error: "bad yaml", file: "/p/.paseo/multitrack.yaml" };
  const library = { define: "Define {task.key}", build: "Build, then {commands.test?}" };
  assert.deepEqual(neededValues("{prompts.define}", broken, library), { commands: {}, prompts: library, problem: null, broken: false });
  const build = neededValues("{prompts.build}", broken, library);
  assert.deepEqual([build.broken, build.problem], [true, "/p/.paseo/multitrack.yaml doesn't read: bad yaml"]);
  assert.deepEqual(build.prompts, library);
});
