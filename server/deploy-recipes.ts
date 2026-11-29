import { join, resolve } from "node:path";
import type { CommandRecipe, DeployRecipe, NothingToDeployRecipe, PromptRecipe } from "../shared/deploy-recipe.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { readProjectFile } from "./project-file.ts";
import type { YamlFileError } from "./yaml-dir.ts";

/**
 * What Deploy does for a project: you ship it yourself (its project file is broken), nothing to
 * deploy (`nothingToDeploy`, or no recipe: `recipe` is null), the recipe's command, or its prompt
 * (an agent says what deploying takes, and you ship it yourself).
 */
export type ProjectRecipe =
  | { kind: "manual" }
  | { kind: "none"; recipe: NothingToDeployRecipe | null }
  | { kind: "command"; recipe: CommandRecipe }
  | { kind: "agent"; recipe: PromptRecipe };

export interface RecipeSource {
  forProject(projectPath: string): ProjectRecipe;
  errors(projects: readonly string[]): YamlFileError[];
}

function projectRecipe(recipe: DeployRecipe | null | undefined): ProjectRecipe {
  if (!recipe) return { kind: "none", recipe: null };
  if ("prompt" in recipe) return { kind: "agent", recipe };
  return "nothingToDeploy" in recipe ? { kind: "none", recipe } : { kind: "command", recipe };
}

/** Fixed recipes, for tests. A project in `broken` has a project file that doesn't read. */
export function recipeSource(recipes: readonly (DeployRecipe & { project: string })[], broken: readonly string[] = []): RecipeSource {
  return {
    forProject: (path) =>
      broken.some((b) => resolve(b) === resolve(path)) ? { kind: "manual" } : projectRecipe(recipes.find((r) => resolve(r.project) === resolve(path))),
    errors: () => [],
  };
}

/**
 * Each project's recipe, from the project file in its main checkout only (decision 43): that's where
 * the command runs, and an unmerged branch mustn't change the command that ships it.
 */
export const projectFileRecipes: RecipeSource = {
  forProject(projectPath) {
    const read = readProjectFile(projectPath);
    // A broken file stays a manual step: a typo in a real recipe mustn't skip its deploy.
    if (read.state === "error") return { kind: "manual" };
    // The deploy section is an alias of commands.deploy and prompts.deploy now (decision 43): the old Deploy step has no recipe.
    return projectRecipe(null);
  },
  errors(projects) {
    return projects.flatMap((path) => {
      const read = readProjectFile(path);
      return read.state === "error" ? [{ file: join(path, PROJECT_FILE), error: read.error }] : [];
    });
  },
};
