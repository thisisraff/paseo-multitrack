// Your library (CONTEXT.md): `prompts/` in Multitrack's data folder, read by the real plugin entry.
// Boots it on a fake PluginServerContext in a throwaway PASEO_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server.ts";

test("a badly named file in your library is listed with the track errors, under prompts/", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "your-library-"));
  const prompts = join(home, "plugin-data", "multitrack", "prompts");
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, "Foo.md"), "x");
  writeFileSync(join(prompts, "review.md"), "My review.");
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const on = new Map<string, unknown>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
    handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => void handlers.set(contract.name, fn),
    on: (name: string, fn: unknown) => (on.set(name, fn), () => {}),
    before: () => () => {},
  };
  const timers = { setInterval: () => 0, clearInterval: () => {} };
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const unload = contribute(server as never, { timers: timers as never });
  process.env.PASEO_HOME = previousHome;
  t.after(() => unload());
  while (!on.has("agent.permission_resolved")) await new Promise((r) => setTimeout(r, 5));

  const reply = (await handlers.get("tracks.list")!({}, {})) as { errors: { file: string; error: string }[] };
  assert.deepEqual(
    reply.errors.map((e) => e.file),
    ["prompts/Foo.md"],
  );
});
