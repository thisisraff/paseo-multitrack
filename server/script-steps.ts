import type { EnvVar, TaskView } from "../shared/rpc.ts";
import { stepLabel, type Step, type TrackSource } from "../shared/tracks.ts";
import { scriptReport } from "../shared/script-report.ts";
import { capped, reportTail, type CommandRuns, type FinishedRun } from "./command-runs.ts";
import type { RunRequest, Store } from "./store.ts";

/** A script step's time limit when its file sets none, as for a script hook. */
export const DEFAULT_SCRIPT_MINUTES = 15;

/** A finished run's outcome, still to be routed. */
export interface ScriptResult {
  taskId: string;
  runId: string;
  stepId: string;
  outcome: { kind: "done" | "issues"; message: string };
}

/**
 * Script steps' own runs (FEAT-390): a command in the tracker's command runner, held as the task's
 * step run (the slot the Deploy step's run uses), so the board, restart recovery and archive refusal
 * see it. A run with an exit code becomes the step's outcome; one without (a failed run: timed out,
 * couldn't start, stopped, interrupted) only waits for you. Routing is Workflow's.
 */
export class ScriptSteps {
  private readonly store: Store;
  private readonly runs: CommandRuns;
  private readonly tracks: TrackSource;

  constructor(store: Store, runs: CommandRuns, tracks: TrackSource) {
    this.store = store;
    this.runs = runs;
    this.tracks = tracks;
  }

  /**
   * Starts the step's command as the task's step run, recorded as one of the step's runs. A run
   * that can't start is a failed run, recorded, not thrown. Refused while the task's step run is still going.
   */
  begin(task: TaskView, step: Step, input: { command: string; cwd: string; env: EnvVar[]; request?: RunRequest }): void {
    if (this.running(task.id)) throw new Error(`${step.name} is already running.`);
    const run = () => {
      this.runs.begin(
        { taskId: task.id, kind: "script", command: input.command, cwd: input.cwd, env: input.env, timeoutMinutes: step.script?.timeoutMinutes ?? DEFAULT_SCRIPT_MINUTES, summary: `${step.name} started: ${input.command}` },
        (message) => ({ state: "unknown", reason: `${step.name} failed: couldn't start: ${message}`, summary: `${step.name} couldn't start: ${message}` }),
      );
    };
    try {
      run();
    } catch {
      // Recorded as a failed run: the ball says why, and Run retries it.
    } finally {
      const id = this.store.currentDeploy(task.id)?.id;
      if (id) this.store.recordRun(task.id, step.id, id, input.request);
    }
  }

  /** The step can't run its command (its project lacks a command it names): recorded as a run that never started, so Run retries it. */
  refuse(task: TaskView, step: Step, command: string, why: string): void {
    const id = this.store.beginDeploy({ taskId: task.id, kind: "script", command, env: [], deadline: this.runs.now(), timeoutMinutes: 0, summary: `${step.name} can't run: ${why}` });
    this.store.finishDeploy(id, { state: "unknown", reason: `${step.name} can't run: ${why}`, summary: `${step.name} didn't run` });
  }

  /** Records every script step run that has ended: its verdict, or why there's none. The whole output goes on the timeline. */
  collect(): void {
    for (const finished of this.runs.collect(["script"])) {
      this.record(finished);
      this.runs.discard(finished.run);
    }
  }

  /** Finished runs still to route, with their outcome: exit 0 is done, anything else issues. */
  unrouted(): ScriptResult[] {
    return this.store.unroutedScriptRuns().map((r) => ({
      taskId: r.taskId,
      runId: r.runId,
      stepId: r.stepId,
      outcome: { kind: r.exitCode === 0 ? "done" : "issues", message: scriptReport(r.command, r.exitCode, r.outputTail) },
    }));
  }

  /** Whether the task's step run is a script still going. */
  running(taskId: string): boolean {
    const run = this.store.currentDeploy(taskId);
    return run?.kind === "script" && run.state === "running";
  }

  /** Stops the task's running script: a failed run, routed nowhere. By you, or because the task left the step. */
  stop(taskId: string, why: "you" | { left: string }): void {
    const run = this.store.currentDeploy(taskId);
    if (run?.kind !== "script" || run.state !== "running") {
      if (why === "you") throw new Error("Nothing is running for this task.");
      return;
    }
    const name = this.stepName(run.id, taskId);
    const output = this.runs.kill(run);
    this.store.finishDeploy(run.id, {
      state: "unknown",
      reason: `${name} failed: stopped`,
      outputTail: reportTail(output),
      summary: why === "you" ? `${name} stopped by you` : `${name} stopped: the task left ${why.left}`,
      detail: capped(output),
    });
    this.runs.discard(run);
  }

  /** The live output of the task's running script, or null when none runs. */
  output(taskId: string): string | null {
    const run = this.store.currentDeploy(taskId);
    // Only the saved tail's size, as the page shows it: a poll never sends everything captured so far.
    return run?.kind === "script" && run.state === "running" ? (reportTail(this.runs.peek(run)) ?? "") : null;
  }

  private record(finished: FinishedRun): void {
    const { run, output } = finished;
    const name = this.stepName(run.id, run.taskId);
    const result = (state: "succeeded" | "failed" | "unknown", reason: string, summary: string, exitCode: number | null = null) =>
      this.store.finishDeploy(run.id, { state, exitCode, reason, outputTail: reportTail(output), summary, detail: capped(output) });
    if (finished.kind === "timeout") result("unknown", `${name} failed: timed out after ${run.timeoutMinutes} min`, `${name} timed out after ${run.timeoutMinutes} min`);
    // The runner's processes outlive a restart, so one that's gone was interrupted (a reboot, or killed).
    else if (finished.kind === "gone") result("unknown", `${name} failed: interrupted by a restart`, `${name} didn't finish: interrupted by a restart`);
    else if (finished.code === 0) result("succeeded", `${name} passed`, `${name} passed: ${run.command}`, 0);
    else result("failed", `${name} failed (exit ${finished.code})`, `${name} failed (exit ${finished.code}): ${run.command}`, finished.code);
  }

  private stepName(runId: string, taskId: string): string {
    const task = this.store.getTask(taskId);
    return stepLabel(this.tracks.find(task.trackId), this.store.scriptRunStep(runId) ?? task.stepId);
  }
}
