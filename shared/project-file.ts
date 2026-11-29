import { z } from "zod";
import { projectCommandSchema, type ProjectCommand } from "./qa.ts";
import { COMMAND_NAME } from "./prompt-placeholders.ts";
import { DEFAULT_COMMAND_TIMEOUT_MINUTES } from "./done-actions.ts";

// The project file (CONTEXT.md): a project's named commands and prompts, in its own repo.

export const PROJECT_FILE = ".paseo/multitrack.yaml";

export interface ProjectFile {
  commands: Record<string, ProjectCommand>;
  /** Text for `{prompts.<name>}`, filled like the prompt it sits in. */
  prompts: Record<string, string>;
  /** What the file says that does nothing now, for the settings screen. */
  warnings: string[];
}

/**
 * The deploy section older files have (decision 43): `command` reads as `commands.deploy`, `prompt` as
 * `prompts.deploy`, and `nothingToDeploy: true` as neither.
 */
const deploySchema = z
  .strictObject({
    command: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).optional(),
    nothingToDeploy: z.literal(true).optional(),
    timeoutMinutes: z.number().positive().max(24 * 60).optional(),
    check: z.unknown().optional(),
  })
  .superRefine((d, ctx) => {
    if (d.check !== undefined) {
      ctx.addIssue({ code: "custom", path: ["check"], message: "deploy.check was removed: Deploy no longer asks whether a change needs deploying. Remove it; a deploy script can exit early itself" });
    }
    if (d.nothingToDeploy && (d.command !== undefined || d.prompt !== undefined)) ctx.addIssue({ code: "custom", message: "nothingToDeploy means there's nothing to deploy: drop it, or the command and prompt" });
    if (!d.nothingToDeploy && d.command === undefined && d.prompt === undefined) ctx.addIssue({ code: "custom", message: "a deploy section has a command, a prompt or nothingToDeploy: true" });
  });

const fileSchema = z
  .strictObject({
    // Kept only to say where it went, rather than "unrecognized key".
    qa: z.unknown().optional(),
    commands: z.record(z.string().regex(COMMAND_NAME, "command names are lowercase letters, digits and dashes"), projectCommandSchema).nullish(),
    prompts: z.record(z.string().regex(COMMAND_NAME, "prompt names are lowercase letters, digits and dashes"), z.string().trim().min(1, "a prompt needs text")).nullish(),
    deploy: deploySchema.nullish(),
  })
  .superRefine((file, ctx) => {
    if (file.qa !== undefined) ctx.addIssue({ code: "custom", path: ["qa"], message: "moved under commands: write it as commands.qa" });
    if (file.deploy?.command !== undefined && file.commands?.deploy) ctx.addIssue({ code: "custom", path: ["deploy"], message: "write the deploy command as commands.deploy or as deploy.command, not both" });
    if (file.deploy?.prompt !== undefined && file.prompts?.deploy) ctx.addIssue({ code: "custom", path: ["deploy"], message: "write the deploy prompt as prompts.deploy or as deploy.prompt, not both" });
  });

/** Validates a parsed project file. Throws with a readable message. One bad section fails the whole file. */
export function parseProjectFile(raw: unknown): ProjectFile {
  const result = fileSchema.safeParse(raw ?? {});
  if (!result.success) throw new Error(result.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "));
  const { commands, prompts, deploy } = result.data;
  const entries = Object.entries({ ...(deploy?.command ? { deploy: deploy.command } : {}), ...commands });
  const warnings =
    deploy?.timeoutMinutes !== undefined ? [`deploy.timeoutMinutes is ignored: the deploy script's time limit is its hook's minutes in the track (${DEFAULT_COMMAND_TIMEOUT_MINUTES} by default)`] : [];
  return {
    commands: Object.fromEntries(entries.map(([name, c]) => [name, typeof c === "string" ? { command: c } : c])),
    prompts: { ...(deploy?.prompt ? { deploy: deploy.prompt } : {}), ...prompts },
    warnings,
  };
}

/** What the settings screen offers to copy into a project with no file. */
export const SAMPLE_PROJECT_FILE = `# Multitrack's settings for this project. Commit this file; its format is in https://github.com/thisisraff/paseo-multitrack/blob/main/docs/project-file.md
commands:                                               # use them in prompts as {commands.<name>}, or {commands.<name>?} if optional
  lint: npm run lint                                    # the built-in steps run test and lint when they're set
  test: npm test
  qa:                                                   # how to start what {commands.qa} steps show: an app, a CLI, a service
    command: npm install && npm run dev -- --port {port}  # run in the task's worktree
    url: http://127.0.0.1:{port}/                         # optional: opened once it answers, for a browser recording
    notes: Sign in as demo/demo.                          # optional, for the agent
  deploy: git pull --ff-only && ./scripts/deploy.sh     # hooks with {commands.deploy} run it in the main checkout, after you confirm it
prompts:                                                # use them in prompts as {prompts.<name>}
  deploy: |                                             # for hooks with {prompts.deploy}: say what deploying the change takes
    Read the diff against the base branch and say what deploying it takes. Don't deploy anything.
# Leave out a command or prompt you don't need: steps whose hooks use it are skipped.
`;
