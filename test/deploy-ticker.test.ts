import { test } from "node:test";
import assert from "node:assert/strict";
import { Ticker } from "../server/ticker.ts";

/** Timers the test fires by hand. */
function fakeTimers() {
  const live = new Map<number, () => void>();
  let next = 1;
  return {
    live,
    timers: {
      setInterval: (fn: () => void) => {
        live.set(next, fn);
        return next++;
      },
      clearInterval: (id: number) => void live.delete(id),
    },
    async fire() {
      for (const fn of [...live.values()]) fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("the ticker runs only while a deploy runs, and stops once none does", async () => {
  const t = fakeTimers();
  let running = false;
  let ticks = 0;
  const ticker = new Ticker(() => running, async () => void ticks++, t.timers);
  ticker.poke();
  assert.equal(t.live.size, 0, "nothing running, no timer");
  running = true;
  ticker.poke();
  ticker.poke();
  assert.equal(t.live.size, 1, "one timer, however often it's poked");
  await t.fire();
  assert.equal(ticks, 1);
  running = false;
  await t.fire();
  assert.equal(ticks, 2, "the last tick records the result");
  assert.equal(t.live.size, 0, "then the timer is gone");
});

test("disposing clears the timer, and a tick still in flight doesn't overlap the next", async () => {
  const t = fakeTimers();
  let release: () => void = () => {};
  let ticks = 0;
  const ticker = new Ticker(() => true, () => {
    ticks++;
    return new Promise<void>((resolve) => (release = resolve));
  }, t.timers);
  ticker.poke();
  await t.fire();
  await t.fire();
  assert.equal(ticks, 1, "the second fire waits for the first tick");
  release();
  ticker.dispose();
  assert.equal(t.live.size, 0);
  ticker.poke();
  assert.equal(t.live.size, 0, "a disposed ticker stays off");
});
