// The reconciler runs on its own timer, not only when a board asks for `board.get` (BUG-183 C).
// Boots the real plugin entry on a fake PluginServerContext in a throwaway PASEO_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import contribute from "../index.server.ts";
import { builtinTracks } from "./fixtures/templates.ts";

/** A Plan agent that reported done and whose turn_ended was missed during a plugin reload. */
async function boot(t: import("node:test").TestContext, refresh: () => Promise<unknown> = async () => ({ agent: { status: "idle" } })) {
  const home = mkdtempSync(join(tmpdir(), "wt-ticker-"));
  const dataDir = join(home, "plugin-data", "multitrack");
  mkdirSync(dataDir, { recursive: true });
  const seed = new DatabaseSync(join(dataDir, "tracker.db"));
  const store = new Store(seed, builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "plan");
  store.attachAgent({ taskId: task.id, agentId: "plan-1", stepId: "plan", role: "step", title: "Plan", state: "working" });
  store.setOutcome("plan-1", { kind: "done", message: "The plan" });
  seed.close();

  const paseo = {
    agents: {
      ref: () => ({
        refresh,
        timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "The plan" }, turnId: "t1" }] }) },
      }),
    },
  };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const on = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
    handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => void handlers.set(contract.name, fn),
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => (on.set(name, fn), () => {}),
    before: () => () => {},
  };
  // Every interval the plugin starts, so the test fires them by hand.
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const timers = {
    setInterval: (fn: () => void, ms: number) => (intervals.set(++next, { fn, ms }), next),
    clearInterval: (id: unknown) => void intervals.delete(id as number),
  };
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const unload = contribute(server as never, { timers });
  process.env.PASEO_HOME = previousHome;
  let unloaded = false;
  const dispose = () => {
    if (!unloaded) unload();
    unloaded = true;
  };
  t.after(dispose);
  // Hooks are registered once the MCP server is up.
  while (!on.has("agent.permission_resolved")) await new Promise((r) => setTimeout(r, 5));

  const gate = () => {
    const db = new DatabaseSync(join(dataDir, "tracker.db"));
    try {
      return new Store(db, builtinTracks).getTask(task.id).gate;
    } finally {
      db.close();
    }
  };
  return { on, handlers, paseo, intervals, gate, dispose };
}

const settle = async (until: () => boolean) => {
  for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("a missed turn end is routed by the reconciler's timer, with no board open", async (t) => {
  const plugin = await boot(t);
  const reconcilers = () => [...plugin.intervals.values()].filter((i) => i.ms === 30_000);
  assert.equal(reconcilers().length, 1, "a busy session starts the timer at load");
  // Until a hook or RPC hands over a Paseo client, a tick has nothing to read Paseo with.
  reconcilers()[0]!.fn();
  // Any lifecycle event after a reload hands the plugin its Paseo client.
  await plugin.on.get("agent.permission_resolved")!({ agent: { id: "someone-else" }, requestId: "r" }, { paseo: plugin.paseo });
  reconcilers()[0]!.fn();
  await settle(() => plugin.gate() === "approval");
  assert.equal(plugin.gate(), "approval");
});

test("unloading the plugin stops the reconciler's timer", async (t) => {
  const plugin = await boot(t);
  plugin.dispose();
  assert.equal([...plugin.intervals.values()].filter((i) => i.ms === 30_000).length, 0);
});

test("a board load answers while a reconcile pass waits on a Paseo read that never settles", async (t) => {
  const plugin = await boot(t, () => new Promise(() => {}));
  const answer = plugin.handlers.get("board.get")!({}, { paseo: plugin.paseo }) as Promise<{ tasks: unknown[] }>;
  const late = new Promise((r) => setTimeout(() => r("timed out"), 5_000));
  const result = await Promise.race([answer, late]);
  assert.notEqual(result, "timed out");
  assert.equal((result as { tasks: unknown[] }).tasks.length, 1);
});
