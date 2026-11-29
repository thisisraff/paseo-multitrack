import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MERGES_CLEANLY_HOOK } from "../shared/tracks.ts";

// Feature's Merges cleanly hook (FEAT-426), run with real git: it fails only when the task's branch
// conflicts with a fresh fetch of its base branch, and passes with a note when it can't tell.

/** A clone of a bare "origin" with main pushed, on a task branch that changed a.txt and b.txt. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "wt-merges-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "pipe" }).toString().trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "pipe" });
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "one\n");
  writeFileSync(join(work, "b.txt"), "one\n");
  writeFileSync(join(work, "c.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "task/playlist-import");
  writeFileSync(join(work, "a.txt"), "task\n");
  writeFileSync(join(work, "b.txt"), "task\n");
  git("commit", "-qam", "task work");
  /** Pushes a commit to origin's main that writes `files`, leaving the task branch checked out. */
  const advanceMain = (files: Record<string, string>) => {
    git("checkout", "-q", "main");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text);
    git("commit", "-qam", "main moved on");
    git("push", "-q", "origin", "main");
    git("checkout", "-q", "task/playlist-import");
  };
  return { work, git, advanceMain };
}

function hook(cwd: string, base: string) {
  const run = spawnSync("/bin/sh", ["-c", MERGES_CLEANLY_HOOK.command], { cwd, env: { ...process.env, MULTITRACK_BASE: base }, encoding: "utf8" });
  return { code: run.status, out: run.stdout.trim() };
}

test("Merges cleanly passes on a branch that merges without conflicts", () => {
  const { work } = repo();
  assert.deepEqual(hook(work, "main"), { code: 0, out: "Merges cleanly into origin/main." });
});

test("Merges cleanly passes on a branch that is only behind its base", () => {
  const { work, advanceMain } = repo();
  advanceMain({ "c.txt": "main\n" });
  assert.deepEqual(hook(work, "main"), { code: 0, out: "Merges cleanly into origin/main." });
});

test("Merges cleanly fails on a conflict, listing the conflicted files and saying to rebase", () => {
  const { work, advanceMain } = repo();
  advanceMain({ "a.txt": "main\n", "b.txt": "main\n" });
  assert.deepEqual(hook(work, "main"), { code: 1, out: "Conflicts with origin/main in:\na.txt\nb.txt\nRebase onto origin/main." });
});

test("Merges cleanly passes with a one-line note when it can't tell: no base branch, no origin, or a failed fetch", () => {
  const { work, git } = repo();
  assert.deepEqual(hook(work, ""), { code: 0, out: "Can't tell: the task's base branch is unknown." });
  assert.deepEqual(hook(work, "release/9"), { code: 0, out: "Can't tell: couldn't fetch release/9 from origin." });
  git("remote", "remove", "origin");
  assert.deepEqual(hook(work, "main"), { code: 0, out: "Can't tell: couldn't fetch main from origin." });
});
