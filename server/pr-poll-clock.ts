const FAST_MS = 60_000;
const SLOW_MS = 5 * 60_000;
/** A check can stay pending forever: after this long with no change it stops earning the fast rate. */
const STUCK_MS = 30 * 60_000;

/** What a lookup told the clock. `failed` didn't reach GitHub, so it can't lift a hold. */
export type LookupResult = "changed" | "unchanged" | "failed" | "unavailable";

/**
 * When a task's PR is next due a poll: about a minute while a check is pending or right after a change,
 * about 5 minutes otherwise, and everyone waits 5 minutes while gh is missing or signed out. In memory, so
 * a reload only means an early poll. Every lookup feeds it, turn ends and Refresh too.
 */
export class PrPollClock {
  private readonly now: () => number;
  // shortcut: entries of deleted tasks stay until a reload; bounded by the task count, so prune only if that ever matters.
  private readonly tasks = new Map<string, { at: number; changedAt: number; changed: boolean }>();
  private heldUntil = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  looked(taskId: string, result: LookupResult): void {
    const at = this.now();
    if (result === "unavailable") {
      this.heldUntil = at + SLOW_MS;
      return;
    }
    if (result !== "failed") this.heldUntil = 0;
    const changed = result === "changed";
    this.tasks.set(taskId, { at, changed, changedAt: changed ? at : (this.tasks.get(taskId)?.changedAt ?? at) });
  }

  due(taskId: string, pending: boolean): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return true;
    const now = this.now();
    const fast = task.changed || (pending && now - task.changedAt < STUCK_MS);
    return now - task.at >= (fast ? FAST_MS : SLOW_MS);
  }

  /** gh is missing or signed out: the whole sweep waits, rather than failing once per task. */
  held(): boolean {
    return this.now() < this.heldUntil;
  }
}
