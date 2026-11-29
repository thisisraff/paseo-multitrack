import { errorMessage } from "../shared/errors.ts";
import type { DeployKind, DeployState, EnvVar } from "../shared/rpc.ts";
import type { DeployPoll, DeployRunner } from "./deploy-runner.ts";
import type { DeployRecord, Store } from "./store.ts";

/** The whole output kept on the timeline. */
export const MAX_OUTPUT_BYTES = 256 * 1024;
const TAIL_LINES = 30;
const TAIL_BYTES = 4 * 1024;

/** Used when nothing can run (a Workflow built without a runner): every start fails. */
export const noRunner: DeployRunner = {
  start: () => {
    throw new Error("Commands can't run here.");
  },
  poll: () => ({ kind: "gone", output: "" }),
  peek: () => "",
  stop: () => "",
  discard: () => undefined,
  bootTime: () => 0,
};

/** How a run ended, as `collect` found it. Its owner records the result, then discards the run. */
export type FinishedRun =
  | { run: DeployRecord; kind: "exited"; code: number; output: string }
  | { run: DeployRecord; kind: "timeout"; output: string }
  | { run: DeployRecord; kind: "gone"; output: string };

/** What a run that couldn't start is recorded as: its kind's own failed state and summary. */
type StartFailure = (message: string) => { state: Exclude<DeployState, "running">; summary: string; reason?: string };

/**
 * Durable command runs, whatever they're for (a deploy, a deploy check, a Done action): recorded
 * before they start, found again by a later tracker, stopped at their deadline. What a run's
 * result means is its owner's business (Deploys, StepHooks); this only says how it ended.
 */
export class CommandRuns {
  private readonly store: Store;
  private readonly runner: DeployRunner;
  readonly now: () => number;

  constructor(store: Store, runner: DeployRunner = noRunner, now: () => number = Date.now) {
    this.store = store;
    this.runner = runner;
    this.now = now;
  }

  /**
   * Records the run as the task's current one of its kind, then starts it in `cwd`. A command that
   * can't start is recorded as `failed` says, and the error is thrown. Returns the run's id.
   */
  begin(
    input: { taskId: string; kind: DeployKind; command: string; cwd: string; env: EnvVar[]; timeoutMinutes: number; skipExit?: number; summary: string },
    failed: StartFailure,
  ): string {
    // Recorded before the command starts, so a tracker that stops right after still knows it ran.
    const id = this.store.beginDeploy({
      taskId: input.taskId,
      kind: input.kind,
      command: input.command,
      env: input.env,
      deadline: this.now() + input.timeoutMinutes * 60_000,
      timeoutMinutes: input.timeoutMinutes,
      skipExit: input.skipExit,
      summary: input.summary,
    });
    try {
      const run = this.runner.start({ id, command: input.command, cwd: input.cwd, env: Object.fromEntries(input.env.map((e) => [e.name, e.value])) });
      this.store.deployStarted(id, { pid: run.pid, bootTime: run.bootTime, dir: run.dir });
    } catch (err) {
      const message = errorMessage(err);
      this.store.finishDeploy(id, { reason: message, ...failed(message) });
      throw err;
    }
    return id;
  }

  /**
   * The runs of `kinds` that have ended: exited, past their deadline (stopped here), or whose
   * process is gone. Runs still going are left alone.
   */
  collect(kinds: readonly DeployKind[]): FinishedRun[] {
    const finished: FinishedRun[] = [];
    for (const run of this.store.runningDeploys()) {
      if (!kinds.includes(run.kind)) continue;
      const poll = this.poll(run);
      if (poll.kind === "running") {
        if (this.now() < run.deadline) continue;
        finished.push({ run, kind: "timeout", output: this.kill(run) });
      } else if (poll.kind === "gone") {
        finished.push({ run, kind: "gone", output: poll.output });
      } else {
        finished.push({ run, kind: "exited", code: poll.code, output: poll.output });
      }
    }
    return finished;
  }

  /** Whether any run still runs: the tracker polls only then. */
  running(): boolean {
    return this.store.runningDeploys().length > 0;
  }

  /** Signals the run's process group, unless a reboot means its pid may be someone else's now. Returns the output so far. */
  kill(run: DeployRecord): string {
    if (!run.process || !this.sameBoot(run)) return "";
    try {
      return this.runner.stop({ id: run.id, ...run.process });
    } catch {
      return "";
    }
  }

  /** The output of a run still going, so far. */
  peek(run: DeployRecord): string {
    if (!run.process) return "";
    try {
      return this.runner.peek({ id: run.id, ...run.process });
    } catch {
      return "";
    }
  }

  /** Removes the run's directory once its result is recorded. */
  discard(run: DeployRecord): void {
    if (!run.process) return;
    try {
      this.runner.discard({ id: run.id, ...run.process });
    } catch {
      // A leftover run dir is harmless.
    }
  }

  private poll(run: DeployRecord): DeployPoll {
    if (!run.process) return { kind: "gone", output: "" };
    const poll = this.runner.poll({ id: run.id, ...run.process });
    // After a reboot the pid may belong to another process: only a recorded exit counts.
    if (poll.kind === "running" && !this.sameBoot(run)) return { kind: "gone", output: "" };
    return poll;
  }

  private sameBoot(run: DeployRecord): boolean {
    return run.process?.bootTime === this.runner.bootTime();
  }
}

/** The output kept on the timeline: the last MAX_OUTPUT_BYTES, marked when cut. */
export function capped(output: string): string | null {
  if (!output) return null;
  if (Buffer.byteLength(output) <= MAX_OUTPUT_BYTES) return output;
  const kept = Buffer.from(output).subarray(-MAX_OUTPUT_BYTES).toString("utf8");
  return `… (earlier output cut: showing the last ${MAX_OUTPUT_BYTES / 1024} KB)\n${kept.slice(kept.indexOf("\n") + 1)}`;
}

/** The last lines of the output, shown on the task. */
export function tail(output: string): string | null {
  const lines = output.replace(/\s+$/, "").split("\n").slice(-TAIL_LINES).join("\n");
  if (!lines) return null;
  return lines.length > TAIL_BYTES ? lines.slice(-TAIL_BYTES) : lines;
}

/** How much of a script step's output its outcome carries (FEAT-390): what a send-back hands the agent. */
const REPORT_LINES = 200;
const REPORT_BYTES = 16 * 1024;

/** The output's last lines for a script step's outcome: at most REPORT_LINES and REPORT_BYTES, cut at a line boundary. */
export function reportTail(output: string): string | null {
  const lines = output.replace(/\s+$/, "").split("\n").slice(-REPORT_LINES);
  while (lines.length > 1 && Buffer.byteLength(lines.join("\n")) > REPORT_BYTES) lines.shift();
  // One line longer than the limit keeps its end.
  const kept = lines.join("\n");
  let text = kept;
  if (Buffer.byteLength(kept) > REPORT_BYTES) {
    const bytes = Buffer.from(kept).subarray(-REPORT_BYTES);
    // Start at a character's first byte, not inside a multi-byte one.
    let start = 0;
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
    text = bytes.subarray(start).toString("utf8");
  }
  return text || null;
}

/** A check's skip output, kept whole up to the tail's size. */
export function skipOutput(output: string): string {
  return output.trim().slice(-TAIL_BYTES);
}
