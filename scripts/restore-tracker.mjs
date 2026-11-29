#!/usr/bin/env node
// Lists the tracker's backups, or restores one (DESIGN.md decision 65, AGENTS.md "Restoring the tracker").
//   node scripts/restore-tracker.mjs           lists the backups, newest first
//   node scripts/restore-tracker.mjs <backup>  restores it; the current state is set aside and the undo command printed
// PASEO_HOME selects the Paseo home. The CLI is PASEO_CLI, then PASEO_BIN, then paseo on the PATH, then the
// macOS app's, as the server's paseoCli() finds it.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP_CLI = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const onPath = (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, "paseo")));
const paseo = process.env.PASEO_CLI || process.env.PASEO_BIN || (!onPath && existsSync(APP_CLI) ? APP_CLI : "paseo");
let root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Paseo's npm install puts the plugin under node_modules, where Node won't strip types: run a copy of the
// TypeScript from a temporary folder, with its dependencies (only zod at runtime) linked from where npm put them.
if (root.split(sep).includes("node_modules")) {
  const copy = mkdtempSync(join(tmpdir(), "multitrack-restore-"));
  process.on("exit", () => rmSync(copy, { recursive: true, force: true }));
  for (const dir of ["server", "shared"]) cpSync(join(root, dir), join(copy, dir), { recursive: true });
  const zod = fileURLToPath(import.meta.resolve("zod"));
  symlinkSync(zod.slice(0, zod.lastIndexOf(`${sep}node_modules${sep}`) + `${sep}node_modules`.length), join(copy, "node_modules"));
  root = copy;
}
const { describeBackups, restoreBackup, RestoreError, undoCommand } = await import(pathToFileURL(join(root, "server", "restore.ts")).href);

const dataDir = join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "multitrack");
const script = fileURLToPath(import.meta.url);
const name = process.argv[2];

const backups = describeBackups(dataDir);

if (!name) {
  if (!backups.length) {
    console.log(`No backups in ${join(dataDir, "backups")}.`);
    process.exit(0);
  }
  console.log(`Backups in ${join(dataDir, "backups")}, newest first:\n`);
  for (const b of backups) {
    const mb = (b.dbBytes / 1024 / 1024).toFixed(1);
    const counts = b.problem ? `⚠ fails its check: ${b.problem}` : `${b.tasks} tasks, ${b.attachments} attachments, database ${mb} MB${b.refusal ? ` · ⚠ ${b.refusal}` : ""}`;
    console.log(`  ${b.name}\n    ${b.at.toLocaleString()} · ${b.kind} · ${counts}`);
  }
  console.log(`\nRestore one with: node ${script} <name>`);
  process.exit(0);
}

const backup = backups.find((b) => b.name === name);
if (!backup) fail(`No backup named ${name}. Run node ${script} to list them.`);
if (backup.problem) fail(`Backup ${name} fails its check, so nothing was changed: ${backup.problem}`);
if (backup.refusal) fail(`Backup ${name} is ${backup.refusal}, so nothing was changed.`);

console.log(`Restoring ${name} (${backup.tasks} tasks). Running task sessions lose Multitrack's tools until the plugin is back.`);
try {
  cli("plugin", "disable", "multitrack");
} catch (err) {
  const hint = err.code === "ENOENT" ? `. Set PASEO_CLI or PASEO_BIN to the Paseo CLI, or put paseo on the PATH.` : "";
  fail(`Couldn't disable the multitrack plugin, so nothing was changed: ${err.message}${hint}`);
}
// Moving the database while the plugin still has it open could lose its last writes.
if (!waitFor((status) => status !== "running")) fail("The multitrack plugin is still running, so nothing was changed. Is the Paseo app running?");

let result;
try {
  result = restoreBackup(dataDir, name);
} catch (err) {
  if (!(err instanceof RestoreError)) throw err;
  console.error(`\n${err.message}`);
  if (err.done.length) console.error(`Done before that:\n${err.done.map((s) => `  - ${s}`).join("\n")}`);
  if (err.beforeRestore) {
    console.error(`The replaced state is in ${err.beforeRestore}.`);
    console.error(`Undo with: ${undoCommand(script, err.beforeRestore)}`);
  }
  console.error("The multitrack plugin is left disabled.");
  process.exit(1);
}

try {
  cli("plugin", "enable", "multitrack");
  if (!waitFor((status) => status === "running")) console.error("The multitrack plugin didn't report running yet: check Settings → Plugins.");
} catch (err) {
  console.error(`Couldn't re-enable the multitrack plugin: ${err.message}\nEnable it in Settings → Plugins.`);
}
console.log(`Restored ${name}. The replaced state is in ${result.beforeRestore}.`);
if (result.onlyInReplaced.length) {
  console.log("\nThese tasks were only in the replaced database. Their worktrees, branches and sessions are untouched:");
  for (const t of result.onlyInReplaced) console.log(`  ${t.key} ${t.title}${t.worktree ? `\n    worktree ${t.worktree}` : ""}${t.branch ? `\n    branch ${t.branch}` : ""}`);
}
if (result.warning) console.log(`\n⚠ ${result.warning}`);
console.log(`\nUndo with: ${undoCommand(script, result.beforeRestore)}`);
// While the plugin was disabled, an open board turned into Paseo's "This plugin surface is unavailable." for good.
console.log("\nReload the board in the Paseo app: close the board and open Multitrack again from the sidebar.");

function cli(...args) {
  return execFileSync(paseo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function waitFor(ok) {
  for (let i = 0; i < 40; i++) {
    let status;
    try {
      status = JSON.parse(cli("plugin", "ls", "--json")).find((p) => p.id === "multitrack")?.status ?? "none";
    } catch {
      // The daemon may be busy reloading: ask again rather than read a failure as a status.
    }
    if (status !== undefined && ok(status)) return true;
    execFileSync("sleep", ["0.25"]);
  }
  return false;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
