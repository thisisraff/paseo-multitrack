import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createLiveSessionsFeed } from "../../client/live-sessions.ts";
import type { LiveSessionView } from "../../shared/rpc.ts";

const session = (over: Partial<LiveSessionView> = {}): LiveSessionView => ({
  agentId: "agent-1",
  workspaceId: "wks_1",
  taskId: "tsk_1",
  key: "FEAT-12",
  title: "Playlist import",
  ball: "working",
  step: "Build",
  hasPr: false,
  ...over,
});

/** A client whose `sessions.live` answers are scripted: each call waits until the test resolves it. */
function scriptedClient() {
  const calls: { resolve(sessions: LiveSessionView[]): void; reject(err: Error): void }[] = [];
  const client = {
    rpc: () =>
      new Promise((resolve, reject) => {
        calls.push({ resolve: (sessions) => resolve({ sessions }), reject });
      }),
  } as unknown as Pick<PluginClientContext, "rpc">;
  return { client, calls };
}

const tick = () => new Promise((r) => setImmediate(r));

test("a refresh fetches the live sessions at once, without waiting for the first round", async () => {
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  const stop = feed.start(client);
  feed.refresh();
  assert.equal(calls.length, 1);
  calls[0]!.resolve([session()]);
  await tick();
  assert.deepEqual(feed.get().map((s) => s.key), ["FEAT-12"]);
  stop();
});

test("a refresh during a round runs one more round after it, and its answer is the one kept", async () => {
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  const stop = feed.start(client);
  feed.refresh();
  feed.refresh();
  feed.refresh();
  assert.equal(calls.length, 1, "one round at a time");
  calls[0]!.resolve([session({ ball: "working" })]);
  await tick();
  assert.equal(calls.length, 2, "one more round, however many refreshes landed");
  calls[1]!.resolve([session({ ball: "needs_me" })]);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(feed.get()[0]!.ball, "needs_me");
  stop();
});

test("subscribers hear of a changed answer only, and a failed round keeps the list", async () => {
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  const stop = feed.start(client);
  let notified = 0;
  feed.subscribe(() => notified++);
  feed.refresh();
  calls[0]!.resolve([session()]);
  await tick();
  assert.equal(notified, 1);
  feed.refresh();
  calls[1]!.resolve([session()]);
  await tick();
  assert.equal(notified, 1, "the same answer notifies no one");
  feed.refresh();
  calls[2]!.reject(new Error("daemon restarting"));
  await tick();
  assert.equal(notified, 1);
  assert.deepEqual(feed.get().map((s) => s.key), ["FEAT-12"]);
  stop();
});

test("the first round runs 3 s after the start, then every 15 s, and a refresh restarts the wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  const stop = feed.start(client);
  t.mock.timers.tick(2_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(calls.length, 1);
  calls[0]!.resolve([]);
  await tick();
  t.mock.timers.tick(10_000);
  feed.refresh();
  assert.equal(calls.length, 2);
  calls[1]!.resolve([]);
  await tick();
  t.mock.timers.tick(14_999);
  assert.equal(calls.length, 2, "the 15 s wait starts again after the refresh");
  t.mock.timers.tick(1);
  assert.equal(calls.length, 3);
  stop();
});

test("once stopped, the feed fetches no more", async () => {
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  feed.start(client)();
  feed.refresh();
  assert.equal(calls.length, 0);
});

test("a feed stopped and started again mid-round keeps fetching, whatever the old round does", async () => {
  const feed = createLiveSessionsFeed();
  const { client, calls } = scriptedClient();
  const stopFirst = feed.start(client);
  feed.refresh();
  stopFirst();
  const stop = feed.start(client);
  feed.refresh();
  assert.equal(calls.length, 2, "the restarted feed does not wait for the old round");
  calls[0]!.resolve([session({ key: "OLD-1" })]);
  await tick();
  calls[1]!.resolve([session()]);
  await tick();
  assert.deepEqual(feed.get().map((s) => s.key), ["FEAT-12"]);
  feed.refresh();
  assert.equal(calls.length, 3, "the feed still fetches after the old round settles");
  stop();
});
