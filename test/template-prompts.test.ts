import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATES } from "../server/templates.ts";
import { SHIPPED_PROMPTS } from "./fixtures/templates.ts";
import { renderPrompt, type PromptValues } from "../shared/tracks.ts";

// Every template prompt exactly as an agent gets it, against golden files: moving the prompt text
// around (into the shipped library) mustn't change a word of it. `UPDATE_GOLDENS=1` rewrites them.

const DIR = join(import.meta.dirname, "fixtures", "template-prompts");
const VALUES: PromptValues = {
  key: "FEAT-1",
  title: "The title",
  description: "The definition.",
  prevOutcome: "The previous report.",
  base: "main",
  outcomes: { plan: "The plan.", build: "Build's report.", fix: "Fix's report.", diagnose: "The diagnosis.", judge: "The judgment." },
  round: 2,
  feedback: "The feedback.",
  hooks: "- Lint: passed",
};
const COMMANDS = { test: { command: "npm test" }, lint: { command: "npm run lint" }, qa: { command: "npm run dev", url: "http://127.0.0.1:4100/" } };
const PROJECT_PROMPTS = { deploy: "Deploy it." };

function rendered(): Map<string, string> {
  const out = new Map<string, string>();
  for (const track of TEMPLATES) {
    const prompts: { name: string; prompt: string }[] = [];
    for (const step of track.steps) {
      if (step.prompt !== undefined) prompts.push({ name: `${track.id}.${step.id}`, prompt: step.prompt });
      for (const hook of step.before ?? []) {
        if (hook.kind === "agent") prompts.push({ name: `${track.id}.${step.id}.${hook.name.toLowerCase().replaceAll(" ", "-")}`, prompt: hook.prompt });
      }
    }
    for (const { name, prompt } of prompts) {
      out.set(`${name}.txt`, renderPrompt(prompt, track, { ...VALUES, commands: COMMANDS, prompts: { ...SHIPPED_PROMPTS, ...PROJECT_PROMPTS } }));
      out.set(`${name}.no-commands.txt`, renderPrompt(prompt, track, { ...VALUES, prompts: SHIPPED_PROMPTS }));
    }
  }
  return out;
}

test("every template prompt renders exactly as its golden file", () => {
  const all = rendered();
  if (process.env.UPDATE_GOLDENS) {
    mkdirSync(DIR, { recursive: true });
    for (const [file, text] of all) writeFileSync(join(DIR, file), text);
  }
  assert.ok(all.size > 20);
  for (const [file, text] of all) assert.equal(text, readFileSync(join(DIR, file), "utf8"), file);
});
