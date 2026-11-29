import { expandPrompts } from "./library.ts";

// The placeholders a prompt can use, in one list, so the checks and the renderer
// (`renderPrompt` in shared/tracks.ts) can't drift apart.

/**
 * Every fixed placeholder; `{outcome.<step id>}`, `{commands.<name>}` and `{prompts.<name>}` come on top. `{round}` and
 * `{feedback}`: this session's round in its step (or hook) and your Request changes feedback since
 * its last one.
 */
export const PLACEHOLDER_NAMES = ["task.key", "task.title", "task.description", "task.base", "task.attachments", "prev.outcome", "round", "feedback", "hooks"] as const;

/** Placeholders that were removed, with what to write instead. */
const REMOVED: Readonly<Record<string, string>> = { "qa.app": "{commands.qa}", "qa.round": "{round}", "qa.feedback": "{feedback}" };

/** The scopes a dotted placeholder can start with; `qa` only for the removed `{qa.*}` names. */
const SCOPES = ["task", "prev", "qa", "outcome", "commands", "prompts"] as const;

/** A command name, as the project file writes it. */
export const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

/** One problem with a placeholder; `line` is 1-based inside the prompt. */
export interface PlaceholderProblem {
  message: string;
  line: number;
  suggestion?: string;
}

type StepRef = { id: string; name: string; agent: boolean; script?: unknown };
/** A step that reports outcomes: an agent or a script step. */
const reports = (c: StepRef) => c.agent || c.script !== undefined;

/**
 * Placeholders in `prompt` that won't render: unknown names, and `{outcome.<id>}` naming no step
 * or a human step. Only braces starting with a placeholder's scope (`{task.`, `{commands.`…) or one
 * letter off it count, so code samples such as `{ done: done }` stay legal. Looser than the renderer,
 * so `{outcome.Plan}` is reported too. `{commands.<name>}` passes for any valid name: the project
 * file, not the track, says which commands exist.
 */
export function placeholderProblems(prompt: string, steps: readonly StepRef[], stepId: string): PlaceholderProblem[] {
  const problems: PlaceholderProblem[] = [];
  const names: readonly string[] = PLACEHOLDER_NAMES;
  for (const match of prompt.matchAll(/\{([a-z]+)\.([^}]*)\}/gi)) {
    const [text, scope, name] = match as unknown as [string, string, string];
    const line = prompt.slice(0, match.index).split("\n").length;
    const report = (why: string, candidates: readonly string[]) => {
      const suggestion = closest(text, candidates);
      problems.push({ message: `${stepId}: prompt uses ${text}, ${why}`, line, ...(suggestion ? { suggestion } : {}) });
    };
    if (!(SCOPES as readonly string[]).includes(scope)) {
      // A scope one letter off a real one ({commandz.lint}) is a typo; anything further is someone's own braces.
      const near = scope.length >= 4 ? SCOPES.find((s) => distance(scope, s) === 1) : undefined;
      if (near) problems.push({ message: `${stepId}: prompt uses ${text}, which isn't a placeholder`, line, suggestion: `{${near}.${name}}` });
      continue;
    }
    if (scope === "commands" || scope === "prompts") {
      // An optional command ({commands.test?}) renders "(none set)" without one; prompts have no optional form.
      if (!COMMAND_NAME.test(scope === "commands" ? name.replace(/\?$/, "") : name)) problems.push({ message: `${stepId}: prompt uses ${text}, but ${scope.slice(0, -1)} names are lowercase letters, digits and dashes`, line });
      continue;
    }
    const removed = REMOVED[`${scope}.${name}`];
    if (removed) {
      problems.push({ message: `${stepId}: prompt uses ${text}, which was removed: use ${removed}`, line, suggestion: removed });
      continue;
    }
    if (scope !== "outcome") {
      if (!names.includes(`${scope}.${name}`)) report("which isn't a placeholder", names.map((n) => `{${n}}`));
      continue;
    }
    const step = steps.find((c) => c.id === name);
    if (!step) report("which isn't a step", steps.filter(reports).map((c) => `{outcome.${c.id}}`));
    else if (!reports(step)) problems.push({ message: `${stepId}: prompt uses ${text}, but ${step.name} is a human step, which reports no outcome`, line });
  }
  // A bare name one letter off a bare placeholder ({hoks}) is a typo; anything further is someone's own braces.
  const bare = names.filter((n) => !n.includes("."));
  for (const match of prompt.matchAll(/\{([a-z]+)\}/g)) {
    const [text, name] = match as unknown as [string, string];
    const near = name.length >= 4 && !bare.includes(name) ? bare.find((n) => distance(name, n) === 1) : undefined;
    if (near) problems.push({ message: `${stepId}: prompt uses ${text}, which isn't a placeholder`, line: prompt.slice(0, match.index).split("\n").length, suggestion: `{${near}}` });
  }
  return problems;
}

/**
 * The prompts and commands a prompt names, each once (`optional`: the `{commands.x?}` ones). With
 * `prompts`, the commands inside the prompts it names count too, at any depth, as they render.
 */
export function valuesNeeded(template: string, prompts: Readonly<Record<string, string>> = {}): { commands: string[]; optional: string[]; prompts: string[] } {
  const named = [...new Set([...template.matchAll(/\{prompts\.([a-z][a-z0-9-]*)\}/g)].map((m) => m[1]!))];
  const expanded = expandPrompts(template, prompts).text;
  const commands = [...expanded.matchAll(/\{commands\.([a-z][a-z0-9-]*)\}/g)].map((m) => m[1]!);
  const optional = [...expanded.matchAll(/\{commands\.([a-z][a-z0-9-]*)\?\}/g)].map((m) => m[1]!);
  return { commands: [...new Set(commands)], optional: [...new Set(optional)], prompts: named };
}

/** A chip of the prompt editor: what it inserts, what that gives in a line, and the part to select after inserting it (a name to type). */
export interface PlaceholderChip {
  text: string;
  description: string;
  /** Where the Insert menu lists it. */
  group: PlaceholderGroup;
  select?: [number, number];
}

/** The Insert menu's groups, in its order. */
export const PLACEHOLDER_GROUPS = ["The task", "This run", "Reports", "Project"] as const;
export type PlaceholderGroup = (typeof PLACEHOLDER_GROUPS)[number];

const DESCRIPTIONS: Record<(typeof PLACEHOLDER_NAMES)[number], string> = {
  "task.key": "The task's key, e.g. FEAT-12",
  "task.title": "The task's title",
  "task.description": "The task's definition",
  "task.base": "The branch the task's worktree started from",
  "task.attachments": "The task's attached files",
  "prev.outcome": "The report of the step the task came from",
  round: "How many times this step has run on the task, plus one",
  feedback: "The newest Request changes feedback since this step last ran",
  hooks: "What this step's hooks found, before its own work",
};

/** A named placeholder whose name is left selected, to type over. */
function namedChip(scope: string, description: string): PlaceholderChip {
  const text = `{${scope}.name}`;
  return { text, description, group: "Project", select: [scope.length + 2, text.length - 1] };
}

/** The chip for a project command, the one placeholder a script's command can use. */
export const COMMAND_CHIP: PlaceholderChip = namedChip("commands", "A project command by its name; without it the step fails, unless it's optional");

/**
 * What the prompt editor's chips insert: every placeholder valid on this track, the optional
 * commands the built-in prompts use, and a project command or prompt by name (the editor doesn't
 * know the project's).
 */
export function placeholderChips(steps: readonly StepRef[]): PlaceholderChip[] {
  return [
    ...PLACEHOLDER_NAMES.map((n): PlaceholderChip => ({ text: `{${n}}`, description: DESCRIPTIONS[n], group: n.startsWith("task.") ? "The task" : "This run" })),
    ...steps.filter(reports).map((c): PlaceholderChip => ({ text: `{outcome.${c.id}}`, description: `${c.name}'s latest report`, group: "Reports" })),
    { text: "{commands.test?}", description: "The project's test command, or (none set)", group: "Project" },
    { text: "{commands.lint?}", description: "The project's lint command, or (none set)", group: "Project" },
    COMMAND_CHIP,
    namedChip("prompts", "A project prompt by its name, its text placed here"),
  ];
}

/** The placeholders whose name holds `query` (braces ignored, any case), for the Insert menu's search and { completion. */
export function matchPlaceholders(chips: readonly PlaceholderChip[], query: string): PlaceholderChip[] {
  const q = query.replace(/[{}]/g, "").toLowerCase();
  return chips.filter((c) => c.text.slice(1, -1).toLowerCase().includes(q));
}

/** The placeholder being typed at `cursor`: its { and the name typed after it, or null outside one. */
export function openPlaceholder(text: string, cursor: number): { start: number; query: string } | null {
  const m = /\{([a-z0-9.?-]*)$/i.exec(text.slice(0, cursor));
  return m ? { start: m.index, query: m[1]! } : null;
}

/** A script can't follow a prompt's "if none is set" fallback, so it can't use an optional command. */
export function scriptPlaceholderProblems(command: string): string[] {
  return [...command.matchAll(/\{commands\.([a-z][a-z0-9-]*)\?\}/g)].map((m) => `a script can't use the optional {commands.${m[1]}?}: write {commands.${m[1]}}, and optional: true on the hook to skip it without one`);
}

/** The one candidate within edit distance 2, when exactly one is closest. */
function closest(text: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  let tie = false;
  for (const candidate of candidates) {
    const d = distance(text, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
      tie = false;
    } else if (d === bestDistance) tie = true;
  }
  return tie ? undefined : best;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = row;
  }
  return previous[b.length]!;
}

/**
 * A script hook's command line as it runs: each `{commands.<name>}` becomes that command's line only
 * (its `{port}` already filled for the session), never an app's whole entry. A name the project lacks
 * stays as written: the hook fails on it before it runs.
 */
export function renderScript(script: string, commands: Readonly<Record<string, { command: string }>>): string {
  return script.replace(/\{commands\.([a-z][a-z0-9-]*)\}/g, (whole, name: string) => commands[name]?.command ?? whole);
}
