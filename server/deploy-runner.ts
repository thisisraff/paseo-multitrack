import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

/** A command started for a deploy (or a deploy check), as recorded so a later tracker can find it again. */
export interface DeployRun {
  id: string;
  /** Holds the run's output and, once it has finished, its exit code. */
  dir: string;
  /** The process group leader. */
  pid: number;
  /** When the machine booted, as `bootTime()` said at the start: a different one means a reboot since. */
  bootTime: number;
}

export type DeployPoll = { kind: "running" } | { kind: "exited"; code: number; output: string } | { kind: "gone"; output: string };

/**
 * The OS seam. The real runner starts detached processes that outlive the tracker (a deploy may
 * reload the plugin itself) and records their exit code in the run dir; tests use a fake.
 */
export interface DeployRunner {
  start(input: { id: string; command: string; cwd: string; env: Record<string, string> }): DeployRun;
  poll(run: DeployRun): DeployPoll;
  /** What the run has printed so far, as much as the timeline keeps: a script step's live output. */
  peek(run: DeployRun): string;
  /** SIGTERM to the process group, SIGKILL a few seconds later. Best-effort. Returns the output so far. */
  stop(run: DeployRun): string;
  /** Removes the run dir once its result is recorded. */
  discard(run: DeployRun): void;
  bootTime(): number;
}

/** The command's output, as much as the timeline keeps. */
const OUTPUT_BYTES = 256 * 1024;
const KILL_AFTER_MS = 5000;

// Runs the recipe command (`$1`) with its output in `$2/output.log`, then records its exit code.
// The rename makes the exit file appear whole or not at all. The command is an argument, never
// spliced into this script, and the task's facts reach it only as environment variables.
const WRAPPER = `/bin/sh -c "$1" >"$2/output.log" 2>&1 </dev/null; echo $? >"$2/exit.tmp" && mv "$2/exit.tmp" "$2/exit"`;

/**
 * Runs deploys with /bin/sh in their own process group (macOS and Linux). Detached and unref'd, so
 * a deploy outlives the tracker: it may reload the plugin, or the daemon may restart meanwhile.
 */
export class ShellDeployRunner implements DeployRunner {
  private readonly runsDir: string;
  private boot: number | null = null;

  constructor(runsDir: string) {
    this.runsDir = runsDir;
  }

  start({ id, command, cwd, env }: { id: string; command: string; cwd: string; env: Record<string, string> }): DeployRun {
    if (!existsSync(cwd)) throw new Error(`The project's directory doesn't exist: ${cwd}`);
    const dir = join(this.runsDir, id);
    mkdirSync(dir, { recursive: true });
    const child = spawn("/bin/sh", ["-c", WRAPPER, "tracker-deploy", command, dir], {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      stdio: "ignore",
    });
    // Spawn failures arrive as an event; without a listener they'd crash the daemon.
    child.on("error", () => undefined);
    child.unref();
    if (child.pid === undefined) throw new Error("Couldn't start /bin/sh for the deploy.");
    return { id, dir, pid: child.pid, bootTime: this.bootTime() };
  }

  poll(run: DeployRun): DeployPoll {
    const exited = this.exitCode(run);
    if (exited !== null) return { kind: "exited", code: exited, output: this.output(run) };
    if (run.bootTime !== this.bootTime() || !alive(run.pid)) {
      // It may have finished between the two checks.
      const code = this.exitCode(run);
      return code !== null ? { kind: "exited", code, output: this.output(run) } : { kind: "gone", output: this.output(run) };
    }
    return { kind: "running" };
  }

  peek(run: DeployRun): string {
    return this.output(run);
  }

  stop(run: DeployRun): string {
    // After a reboot the pid may be another process's.
    if (run.bootTime !== this.bootTime()) return "";
    const output = this.output(run);
    signal(run.pid, "SIGTERM");
    setTimeout(() => signal(run.pid, "SIGKILL"), KILL_AFTER_MS).unref();
    return output;
  }

  discard(run: DeployRun): void {
    rmSync(run.dir, { recursive: true, force: true });
  }

  bootTime(): number {
    this.boot ??= systemBootTime();
    return this.boot;
  }

  private exitCode(run: DeployRun): number | null {
    try {
      const code = Number.parseInt(readFileSync(join(run.dir, "exit"), "utf8"), 10);
      return Number.isNaN(code) ? null : code;
    } catch {
      return null;
    }
  }

  /** The last OUTPUT_BYTES of the output, marked when cut. */
  private output(run: DeployRun): string {
    const file = join(run.dir, "output.log");
    try {
      const size = statSync(file).size;
      const start = Math.max(0, size - OUTPUT_BYTES);
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(size - start);
        readSync(fd, buffer, 0, buffer.length, start);
        const text = buffer.toString("utf8");
        return start === 0 ? text : `… (earlier output cut: showing the last ${OUTPUT_BYTES / 1024} KB)\n${text.slice(text.indexOf("\n") + 1)}`;
      } finally {
        closeSync(fd);
      }
    } catch {
      return "";
    }
  }
}

/** Whether the process group still has a process. A group we may not signal still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(-pid, name);
  } catch {
    // Already gone.
  }
}

/** When the machine booted, in ms: exact from the kernel where possible, else from the uptime (to the minute). */
function systemBootTime(): number {
  try {
    const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    if (btime) return Number(btime[1]) * 1000;
  } catch {
    // Not Linux.
  }
  try {
    const sec = /sec = (\d+)/.exec(execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 2000 }));
    if (sec) return Number(sec[1]) * 1000;
  } catch {
    // Not macOS.
  }
  return Math.round((Date.now() - uptime() * 1000) / 60_000) * 60_000;
}
