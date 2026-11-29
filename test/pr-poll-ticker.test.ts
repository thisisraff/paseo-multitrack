// Polling runs on its own timer with no Paseo client, right after a load (FEAT-275).
// Boots the real plugin entry on a fake PluginServerContext in a throwaway PASEO_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import contribute from "../index.server.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const POLL_MS = 15_000;

async function boot(t: import("node:test").TestContext) {
  const home = mkdtempSync(join(tmpdir(), "wt-prpoll-"));
  const dataDir = join(home, "plugin-data", "multitrack");
  mkdirSync(dataDir, { recursive: true });

  const worktree = join(home, "worktree");
  mkdirSync(worktree);
  execFileSync("git", ["init", "-q", "-b", "task/x"], { cwd: worktree });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: worktree });

  const list = [{ number: 42, url: "https://github.com/o/r/pull/42", state: "OPEN", isDraft: false, additions: 446, deletions: 69, changedFiles: 17, statusCheckRollup: [] }];
  const gh = join(home, "gh");
  writeFileSync(gh, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(list)}\nJSON\n`);
  chmodSync(gh, 0o755);

  const seed = new DatabaseSync(join(dataDir, "tracker.db"));
  const store = new Store(seed, builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  store.bindWorkspace(task.id, "wks_1", worktree);
  store.recordPullRequest(task.id, { number: 42, url: "https://github.com/o/r/pull/42", state: "open" });
  seed.close();

  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
    handle: () => {},
    on: () => () => {},
    before: () => () => {},
  };
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const timers = {
    setInterval: (fn: () => void, ms: number) => (intervals.set(++next, { fn, ms }), next),
    clearInterval: (id: unknown) => void intervals.delete(id as number),
  };
  const previousHome = process.env.PASEO_HOME;
  const previousGh = process.env.GH_CLI;
  process.env.PASEO_HOME = home;
  process.env.GH_CLI = gh;
  const unload = contribute(server as never, { timers });
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  let unloaded = false;
  const dispose = () => {
    if (!unloaded) unload();
    unloaded = true;
  };
  t.after(() => {
    dispose();
    if (previousGh === undefined) delete process.env.GH_CLI;
    else process.env.GH_CLI = previousGh;
  });
  const size = () => {
    const db = new DatabaseSync(join(dataDir, "tracker.db"));
    try {
      return new Store(db, builtinTracks).getTask(task.id).prSize;
    } finally {
      db.close();
    }
  };
  return { intervals, size, dispose };
}

const pollers = (plugin: Awaited<ReturnType<typeof boot>>) => [...plugin.intervals.values()].filter((i) => i.ms === POLL_MS);

test("a tick looks up the task's PR with no Paseo client and no board open", async (t) => {
  const plugin = await boot(t);
  assert.equal(pollers(plugin).length, 1, "the timer starts at load");
  assert.equal(plugin.size(), null);
  pollers(plugin)[0]!.fn();
  for (let i = 0; i < 400 && !plugin.size(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(plugin.size(), { files: 17, additions: 446, deletions: 69 });
});

test("unloading the plugin stops the polling timer", async (t) => {
  const plugin = await boot(t);
  plugin.dispose();
  assert.equal(pollers(plugin).length, 0);
});
