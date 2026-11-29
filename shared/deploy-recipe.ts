import { z } from "zod";

// A deploy recipe is a project's own definition of how it deploys (CONTEXT.md): the `deploy` section
// of its project file.

export const DEFAULT_DEPLOY_MINUTES = 15;
export const DEFAULT_CHECK_MINUTES = 2;

const minutes = z.number().positive().max(24 * 60);

export interface DeployCheck {
  command: string;
  /** The exit code that means "nothing to deploy for this task". */
  skipExit: number;
  timeoutMinutes: number;
}

export interface CommandRecipe {
  command: string;
  timeoutMinutes: number;
  check: DeployCheck | null;
}

export interface NothingToDeployRecipe {
  nothingToDeploy: true;
}

/** Deploy starts an agent with this prompt, which reports and deploys nothing; you ship and finish the step. */
export interface PromptRecipe {
  prompt: string;
}

export type DeployRecipe = CommandRecipe | PromptRecipe | NothingToDeployRecipe;

/** The `deploy` section of a project file: validated, and with its defaults filled in. */
export const recipeSchema = z
  .strictObject({
    command: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).optional(),
    nothingToDeploy: z.literal(true).optional(),
    timeoutMinutes: minutes.optional(),
    check: z
      .strictObject({
        command: z.string().trim().min(1),
        /** No default: exit 0 is a natural "no diff" answer, so the recipe says which code means skip. */
        skipExit: z.number().int().min(0).max(255),
        timeoutMinutes: minutes.optional(),
      })
      .optional(),
  })
  .transform((r, ctx): DeployRecipe => {
    const refuse = (message: string) => {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    };
    if ([r.command, r.prompt, r.nothingToDeploy].filter((form) => form !== undefined).length !== 1) {
      return refuse("a recipe has one of command, prompt or nothingToDeploy: true");
    }
    if (r.command === undefined) {
      if (r.check) return refuse("check only goes with a command");
      if (r.timeoutMinutes !== undefined) return refuse("timeoutMinutes only goes with a command");
      return r.prompt !== undefined ? { prompt: r.prompt } : { nothingToDeploy: true };
    }
    return {
      command: r.command,
      timeoutMinutes: r.timeoutMinutes ?? DEFAULT_DEPLOY_MINUTES,
      check: r.check ? { command: r.check.command, skipExit: r.check.skipExit, timeoutMinutes: r.check.timeoutMinutes ?? DEFAULT_CHECK_MINUTES } : null,
    };
  });
