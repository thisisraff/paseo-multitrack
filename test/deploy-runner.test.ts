import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployPoll, DeployRun } from "../server/deploy-runner.ts";
import { ShellDeployRunner } from "../server/deploy-runner.ts";

function dirs() {
  const root = mkdtempSync(join(tmpdir(), "deploy-runner-"));
  return { runs: join(root, "runs"), cwd: root };
}

async function until(runner: ShellDeployRunner, run: DeployRun, want: DeployPoll["kind"], ms = 5000): Promise<DeployPoll> {
  const end = Date.now() + ms;
  for (;;) {
    const poll = runner.poll(run);
    if (poll.kind === want) return poll;
    if (Date.now() > end) assert.fail(`still ${poll.kind} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("captures the exit code and the output, in the given directory", async () => {
  const { runs, cwd } = dirs();
  const runner = new ShellDeployRunner(runs);
  const run = runner.start({ id: "dpl_a", command: "pwd -P; echo oops >&2; exit 3", cwd, env: {} });
  const poll = await until(runner, run, "exited");
  assert.deepEqual(poll, { kind: "exited", code: 3, output: `${realpathSync(cwd)}\noops\n` });
  runner.discard(run);
  assert.ok(!existsSync(run.dir));
});

test("the command is passed to the shell as written, and the task's facts stay values", async () => {
  const { runs, cwd } = dirs();
  const runner = new ShellDeployRunner(runs);
  const run = runner.start({
    id: "dpl_b",
    command: `printf '%s\\n' 'a"b' "$MULTITRACK_BRANCH"`,
    cwd,
    env: { MULTITRACK_BRANCH: "task/$(echo pwned); exit 9" },
  });
  const poll = await until(runner, run, "exited");
  assert.deepEqual(poll, { kind: "exited", code: 0, output: `a"b\ntask/$(echo pwned); exit 9\n` });
});

test("stop kills the whole process group, and the run is gone without an exit code", async () => {
  const { runs, cwd } = dirs();
  const runner = new ShellDeployRunner(runs);
  const pidFile = join(cwd, "child.pid");
  const run = runner.start({ id: "dpl_c", command: `sleep 30 & echo $! > "${pidFile}"; echo started; wait`, cwd, env: {} });
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const child = Number(readFileSync(pidFile, "utf8"));
  assert.equal(runner.poll(run).kind, "running");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runner.stop(run), "started\n");
  const poll = await until(runner, run, "gone");
  assert.equal(poll.kind, "gone");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.throws(() => process.kill(child, 0), /ESRCH/, "the background sleep was killed too");
});

test("a run started by a process that has exited is still polled to its result", async () => {
  const { runs, cwd } = dirs();
  const script = `
    import { ShellDeployRunner } from ${JSON.stringify(new URL("../server/deploy-runner.ts", import.meta.url).href)};
    const runner = new ShellDeployRunner(${JSON.stringify(runs)});
    const run = runner.start({ id: "dpl_d", command: "sleep 0.5; echo finished; exit 4", cwd: ${JSON.stringify(cwd)}, env: {} });
    console.log(JSON.stringify(run));
  `;
  const run = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })) as DeployRun;
  const runner = new ShellDeployRunner(runs);
  assert.equal(runner.poll(run).kind, "running", "the starter is gone; the deploy isn't");
  assert.deepEqual(await until(runner, run, "exited"), { kind: "exited", code: 4, output: "finished\n" });
});

test("a run from another boot is gone, and its pid is never signalled", async () => {
  const { runs, cwd } = dirs();
  const runner = new ShellDeployRunner(runs);
  const run = runner.start({ id: "dpl_e", command: "sleep 2", cwd, env: {} });
  const old = { ...run, bootTime: run.bootTime - 3_600_000 };
  assert.equal(runner.poll(old).kind, "gone");
  assert.equal(runner.stop(old), "");
  assert.equal(runner.poll(run).kind, "running", "not signalled");
  runner.stop(run);
});

test("a directory that doesn't exist fails the start", () => {
  const { runs, cwd } = dirs();
  const runner = new ShellDeployRunner(runs);
  assert.throws(() => runner.start({ id: "dpl_f", command: "true", cwd: join(cwd, "missing"), env: {} }), /missing/);
});
