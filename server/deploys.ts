import type { PullRequest } from "../shared/pull-request.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import type { DeployConfirmation, EnvVar, TaskView } from "../shared/rpc.ts";
import { capped, skipOutput, tail, type CommandRuns, type FinishedRun } from "./command-runs.ts";
import type { RecipeSource } from "./deploy-recipes.ts";
import type { Store } from "./store.ts";

/** What Workflow reads before a deploy: the task's branch from git, and its PR just refreshed. */
export interface DeployFacts {
  branch: string | null;
  pr: PullRequest | null;
}

/**
 * Deploy steps: what a project's recipe does for a task, the runs it starts, the project's deploy
 * slot, deadlines and results. Everything about a run is in the store, so a new tracker (after a
 * reload) picks up where the last one left off. It never moves tasks; Workflow does.
 */
export class Deploys {
  private readonly store: Store;
  private readonly recipes: RecipeSource;
  /** The durable runs behind deploys and checks, shared with Done's command actions. */
  readonly runs: CommandRuns;

  constructor(store: Store, recipes: RecipeSource, runs: CommandRuns) {
    this.store = store;
    this.recipes = recipes;
    this.runs = runs;
  }

  /**
   * The task just entered its deploy step. Returns why it passes straight through, if it does
   * right away. A recipe's deploy check starts here, unconfirmed: it only reads. Its answer comes
   * through `collect`. A check that can't start means deploy as usual.
   */
  async entered(task: TaskView, facts: () => Promise<DeployFacts>): Promise<{ skip: string } | null> {
    const recipe = this.recipes.forProject(task.projectPath);
    if (recipe.kind === "none") return { skip: `${task.projectName} ${recipe.recipe ? "has nothing to deploy" : "has no deploy recipe"}` };
    const check = recipe.kind === "command" ? recipe.recipe.check : null;
    if (!check) return null;
    const env = deployEnv(this.store, task, await facts());
    try {
      // A check doesn't take the project's slot: it changes nothing.
      this.runs.begin(
        {
          taskId: task.id,
          kind: "check",
          command: check.command,
          cwd: task.projectPath,
          env,
          timeoutMinutes: check.timeoutMinutes,
          skipExit: check.skipExit,
          summary: `Checking whether this needs a deploy: ${check.command}`,
        },
        (message) => ({ state: "proceed", summary: `Deploy check couldn't start: ${message}` }),
      );
    } catch {
      // Recorded as "deploy as usual".
    }
    return null;
  }

  /** The prompt of the project's deploy agent, when its recipe is one. */
  agentPrompt(task: TaskView): string | null {
    const recipe = this.recipes.forProject(task.projectPath);
    return recipe.kind === "agent" ? recipe.recipe.prompt : null;
  }

  /** What the "Are you sure?" shows. */
  prepare(task: TaskView, facts: DeployFacts): DeployConfirmation {
    const recipe = this.recipes.forProject(task.projectPath);
    const command = recipe.kind === "command" ? recipe.recipe : null;
    return {
      recipe: recipe.kind,
      projectName: task.projectName,
      cwd: task.projectPath,
      command: command?.command ?? null,
      timeoutMinutes: command?.timeoutMinutes ?? null,
      env: deployEnv(this.store, task, facts),
      warnings: facts.pr ? [] : ["No PR found for this task"],
      waitingFor: this.waitingFor(task),
    };
  }

  /**
   * Starts the project's deploy command for the task, as you confirmed it. Throws when the recipe
   * or the task's facts changed since, when the project's slot is taken, or when it can't start.
   */
  start(task: TaskView, facts: DeployFacts, confirmed: { command: string; timeoutMinutes: number; env: EnvVar[] }): void {
    const recipe = this.recipes.forProject(task.projectPath);
    if (recipe.kind !== "command") {
      const why =
        recipe.kind === "manual" ? `'s ${PROJECT_FILE} doesn't read` : recipe.kind === "agent" ? " has no deploy command" : recipe.recipe ? " has nothing to deploy" : " has no deploy recipe";
      throw new Error(`${task.projectName}${why}. Ship it yourself, then finish Deploy.`);
    }
    const current = this.prepare(task, facts);
    if (
      current.command !== confirmed.command ||
      current.timeoutMinutes !== confirmed.timeoutMinutes ||
      JSON.stringify(current.env) !== JSON.stringify(confirmed.env)
    ) {
      throw new Error("Changed since you confirmed. Confirm again.");
    }
    const { command, timeoutMinutes } = recipe.recipe;
    this.runs.begin(
      { taskId: task.id, kind: "deploy", command, cwd: task.projectPath, env: current.env, timeoutMinutes, summary: `Deploy started: ${command}` },
      (message) => ({ state: "failed", summary: `Deploy couldn't start: ${message}` }),
    );
  }

  /** Stops the task's running deploy. The result is unknown: it may be half done. */
  stop(taskId: string): void {
    const run = this.store.currentDeploy(taskId);
    if (run?.kind !== "deploy" || run.state !== "running") throw new Error("No deploy is running for this task.");
    const output = this.runs.kill(run);
    this.store.finishDeploy(run.id, {
      state: "unknown",
      reason: "Stopped by you",
      outputTail: tail(output),
      summary: "Deploy stopped by you · result unknown",
      detail: capped(output),
    });
    this.runs.discard(run);
  }

  /**
   * Records the result of every deploy and check that has finished, stops runs past their deadline,
   * and turns runs whose process is gone into "unknown". Returns the deploy checks that said "nothing
   * to deploy" for a task still in that Deploy visit, for Workflow to move on.
   */
  collect(): { taskId: string; skip: string }[] {
    for (const finished of this.runs.collect(["deploy", "check"])) {
      this.record(finished);
      this.runs.discard(finished.run);
    }
    return this.store.pendingCheckSkips().map(({ taskId, output }) => ({ taskId, skip: output.trim() || "the deploy check found nothing to deploy" }));
  }

  /** Whether any command still runs: the tracker polls only then. */
  running(): boolean {
    return this.runs.running();
  }

  private record(finished: FinishedRun): void {
    const { run } = finished;
    if (finished.kind === "timeout") {
      this.finishUnknown(finished, `Timed out after ${run.timeoutMinutes} min`, `timed out after ${run.timeoutMinutes} min`);
    } else if (finished.kind === "gone") {
      this.finishUnknown(finished, "The deploy's process is gone (the machine restarted, or it was killed)", "didn't finish");
    } else if (run.kind === "check") {
      const skip = finished.code === run.skipExit;
      this.store.finishDeploy(run.id, {
        state: skip ? "skip" : "proceed",
        exitCode: finished.code,
        outputTail: skip ? skipOutput(finished.output) : tail(finished.output),
        summary: skip ? `Deploy check: nothing to deploy (exit ${finished.code})` : `Deploy check: deploy as usual (exit ${finished.code})`,
        detail: capped(finished.output),
      });
    } else {
      const ok = finished.code === 0;
      this.store.finishDeploy(run.id, {
        state: ok ? "succeeded" : "failed",
        exitCode: finished.code,
        outputTail: tail(finished.output),
        summary: ok ? "Deploy succeeded" : `Deploy failed (exit ${finished.code})`,
        detail: capped(finished.output),
      });
    }
  }

  /** A deploy's result is unknown; a check that can't answer means deploy as usual. */
  private finishUnknown({ run, output }: FinishedRun, reason: string, checkWhat: string): void {
    if (run.kind === "check") {
      this.store.finishDeploy(run.id, { state: "proceed", reason, outputTail: tail(output), summary: `Deploy check ${checkWhat}: deploy as usual`, detail: capped(output) });
      return;
    }
    const summary = reason.startsWith("Timed out") ? `Deploy ${reason.toLowerCase()} · result unknown` : `Deploy result unknown: ${reason}`;
    this.store.finishDeploy(run.id, { state: "unknown", reason, outputTail: tail(output), summary, detail: capped(output) });
  }

  /** One deploy per project at a time (decision 43): another task's running deploy holds the slot. Nothing queues. */
  private waitingFor(task: TaskView): { taskId: string; title: string } | null {
    const holder = this.store.projectSlotHolder(task.projectPath);
    return holder && holder.taskId !== task.id ? holder : null;
  }
}

/** The task's facts for a command. The title and description aren't passed: an agent wrote them. */
export function deployEnv(store: Store, task: TaskView, facts: DeployFacts): EnvVar[] {
  return [
    { name: "MULTITRACK_TASK_ID", value: task.id },
    { name: "MULTITRACK_PR_NUMBER", value: facts.pr ? String(facts.pr.number) : "" },
    { name: "MULTITRACK_PR_URL", value: facts.pr?.url ?? "" },
    { name: "MULTITRACK_BRANCH", value: facts.branch ?? "" },
    { name: "MULTITRACK_BASE", value: store.baseBranch(task.id) ?? "" },
    { name: "MULTITRACK_WORKTREE", value: store.workspaceDir(task.id) ?? "" },
  ];
}
