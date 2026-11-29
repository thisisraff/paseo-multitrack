import { z } from "zod";

// A project's named commands (decision 51): `lint`, `test`, and `qa`, the app the QA step records,
// which the QA agent starts in a task's worktree and opens at its URL.

/** One named command of a project file: a command line, with a URL and notes for an app (the QA shape). */
export interface ProjectCommand {
  /** Run in the task's worktree. `{port}` becomes a free port. */
  command: string;
  /** Opened once it answers. `{port}` becomes the same port. */
  url?: string;
  /** Free text for the agent: signing in, seed data, the page to start on. */
  notes?: string;
}

/** A project's commands by name. */
export type Commands = Readonly<Record<string, ProjectCommand>>;

/** What a step or hook needing a command or prompt the project lacks says. */
export function missingValue(kind: "command" | "prompt", name: string): string {
  // A prompt can also come from the prompt library: a typo in its name lands here too.
  if (kind === "prompt") return `this project defines no ${name} prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name`;
  return `this project defines no ${name} ${kind}; add one to .paseo/multitrack.yaml`;
}

export function missingCommand(name: string): string {
  return missingValue("command", name);
}

/** Whether a report or event says the project has no qa command. */
export function saysNoQaSetting(text: string | null): boolean {
  return text?.toLowerCase().includes("defines no qa command") ?? false;
}

/** A command entry of a project file: a bare command line, or the three-field shape. */
export const projectCommandSchema = z.union([
  z.string().trim().min(1, "a command is needed"),
  z.strictObject({
    command: z.string().trim().min(1, "a start command is needed"),
    url: z.string().trim().regex(/^https?:\/\/\S+$/i, "the URL must start with http:// or https://").optional(),
    notes: z.string().optional(),
  }),
]);

/** Fills one port into every `{port}` of the command and the URL, so two tasks can record side by side. */
export function fillPort(cmd: ProjectCommand, port: number): ProjectCommand {
  const fill = (text: string) => text.replaceAll("{port}", String(port));
  return { ...cmd, command: fill(cmd.command), ...(cmd.url !== undefined ? { url: fill(cmd.url) } : {}) };
}

/** Every command with the same port: one session gets one port. */
export function withPort(commands: Commands, port: number): Commands {
  return Object.fromEntries(Object.entries(commands).map(([name, cmd]) => [name, fillPort(cmd, port)]));
}

/** What `{commands.<name>}` renders in a prompt: a bare command line as it is, an app's whole entry. */
export function renderCommand(cmd: ProjectCommand): string {
  const notes = cmd.notes?.trim();
  if (cmd.url === undefined && cmd.notes === undefined) return cmd.command;
  return [
    `- Start command (run it in the worktree): \`${cmd.command}\``,
    ...(cmd.url !== undefined ? [`- URL to open once the app answers: ${cmd.url}`] : []),
    notes ? `- Notes from the developer:\n\n${notes}` : "- Notes from the developer: none",
  ].join("\n");
}
