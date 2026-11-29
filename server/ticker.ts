export type Timers = { setInterval(fn: () => void, ms: number): unknown; clearInterval(id: unknown): void };

/**
 * Polls every few seconds, only while there's something to poll (a running deploy, a busy session). A plugin
 * reload drops the timer; whatever starts that something, or the startup reconcile, pokes a new one.
 */
export class Ticker {
  private readonly running: () => boolean;
  private readonly tick: () => Promise<void>;
  private readonly timers: Timers;
  private readonly every: number;
  private timer: unknown = null;
  private busy = false;
  private disposed = false;

  constructor(running: () => boolean, tick: () => Promise<void>, timers: Timers = globalThis as unknown as Timers, every = 2000) {
    this.running = running;
    this.tick = tick;
    this.timers = timers;
    this.every = every;
  }

  /** Starts ticking if there's something to poll and the ticker isn't already. */
  poke(): void {
    if (this.disposed || this.timer !== null || !this.running()) return;
    this.timer = this.timers.setInterval(() => void this.fire(), this.every);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private async fire(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.tick();
    } catch {
      // The next tick tries again.
    } finally {
      this.busy = false;
    }
    if (!this.running()) this.clear();
  }

  private clear(): void {
    if (this.timer === null) return;
    this.timers.clearInterval(this.timer);
    this.timer = null;
  }
}
