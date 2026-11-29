import { join } from "node:path";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { expandPrompts } from "../shared/library.ts";
import { valuesNeeded } from "../shared/prompt-placeholders.ts";
import { missingValue, type Commands } from "../shared/qa.ts";
import { readProjectFile } from "./project-file.ts";

/**
 * A project's values for prompts and scripts (decisions 51 and 72): its commands and prompts. A file
 * that doesn't read is an error, never "nothing defined": a typo mustn't skip an optional deploy.
 * `{port}` is still in the commands: a session fills in its own with `withPort`.
 */
export type ProjectLookup = { state: "ok"; commands: Commands; prompts: Readonly<Record<string, string>> } | { state: "error"; error: string; file: string };

export const NO_VALUES: ProjectLookup = { state: "ok", commands: {}, prompts: {} };

/**
 * The project file of the task's worktree, or the main checkout's when the worktree has none. With
 * no worktree (an `in: project` script) only the main checkout's counts: an unmerged branch mustn't
 * change a command that runs outside its worktree.
 */
export function projectValues(worktree: string | null, projectPath: string): ProjectLookup {
  const dir = worktree && readProjectFile(worktree).state !== "missing" ? worktree : projectPath;
  const read = readProjectFile(dir);
  if (read.state === "error") return { state: "error", error: read.error, file: join(dir, PROJECT_FILE) };
  return read.state === "ok" ? { state: "ok", commands: read.file.commands, prompts: read.file.prompts } : NO_VALUES;
}

/** What a prompt or script needs from the project: the values, or why it can't have them. */
export interface NeededValues {
  commands: Commands;
  prompts: Readonly<Record<string, string>>;
  /** What's missing, or that the file doesn't read. */
  problem: string | null;
  /** The value that's missing, when one is. */
  missing?: { kind: "command" | "prompt"; name: string };
  /** The file doesn't read: an optional step isn't skipped for that, so a typo can't skip a deploy. */
  broken: boolean;
}

export const NOTHING_NEEDED: NeededValues = { commands: {}, prompts: {}, problem: null, broken: false };

/** Whether the template names any project value, so it needs a lookup. */
export function namesValues(template: string): boolean {
  const needed = valuesNeeded(template);
  return needed.commands.length > 0 || needed.optional.length > 0 || needed.prompts.length > 0;
}

/**
 * The values `template` needs from `lookup`, its prompts looked up in the project file, then in `library`
 * (your library over the shipped one), so a project prompt can use library prompts too. The first problem
 * is the problem: a missing prompt, then a loop or a reference too deep, then a missing command. A file
 * that doesn't read is broken only when the expanded text needs a project value: library prompts alone
 * still render.
 */
export function neededValues(template: string, lookup: ProjectLookup, library: Readonly<Record<string, string>> = {}): NeededValues {
  const prompts = { ...library, ...(lookup.state === "ok" ? lookup.prompts : {}) };
  const expanded = expandPrompts(template, prompts);
  const needed = valuesNeeded(template, prompts);
  if (lookup.state === "error" && (expanded.missing.length > 0 || needed.commands.length > 0 || needed.optional.length > 0)) {
    return { ...NOTHING_NEEDED, prompts, problem: `${lookup.file} doesn't read: ${lookup.error}`, broken: true };
  }
  const commands = lookup.state === "ok" ? lookup.commands : {};
  const prompt = expanded.missing[0];
  const command = needed.commands.find((name) => !commands[name]);
  const missing = prompt ? { kind: "prompt" as const, name: prompt } : !expanded.problems.length && command ? { kind: "command" as const, name: command } : undefined;
  const problem = missing?.kind === "prompt" ? missingValue("prompt", missing.name) : (expanded.problems[0] ?? (missing ? missingValue("command", missing.name) : null));
  return { commands, prompts, problem, broken: false, ...(missing ? { missing } : {}) };
}
