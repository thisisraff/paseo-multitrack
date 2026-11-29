import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { projectFileRecipes } from "../server/deploy-recipes.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { checkout } from "./fakes.ts";

// What's left of deploy recipes (decision 43): the board's list of project files that don't read.

test("errors are the given projects' broken files, with their paths", () => {
  const broken = checkout("deploy: [unclosed");
  const invalid = checkout("deploy:\n  comand: typo\n");
  const notAsked = checkout("deploy: [unclosed");
  const errors = projectFileRecipes.errors([broken, checkout(), invalid, checkout("deploy:\n  nothingToDeploy: true\n")]);
  assert.deepEqual(errors.map((e) => e.file), [join(broken, PROJECT_FILE), join(invalid, PROJECT_FILE)]);
  assert.match(errors[1]!.error, /comand/);
  assert.ok(!errors.some((e) => e.file.startsWith(notAsked)));
});

test("a project file's deploy section gives the old Deploy step no recipe: it reads as commands.deploy and prompts.deploy", () => {
  assert.deepEqual(projectFileRecipes.forProject(checkout("deploy:\n  command: make deploy\n")), { kind: "none", recipe: null });
  assert.deepEqual(projectFileRecipes.forProject(checkout("deploy: [unclosed")), { kind: "manual" });
});
