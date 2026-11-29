#!/usr/bin/env node
// This repo's QA app (DESIGN.md decision 51): a throwaway Paseo daemon that loads the multitrack
// plugin from this checkout, seeded with a few tasks, and Paseo's web app connected to it.
//
//   node scripts/qa-app.mjs --port 4567 [--video path/to/file.webm] [--project path/to/repo]
//
// The web app answers on http://127.0.0.1:<port>/ and the daemon takes another free port. Everything
// lives in a temporary Paseo home, removed on Ctrl-C: the live ~/.paseo and its plugin are never touched.
// --video attaches a file to the seeded Tests & QA task and references it from its QA report.
// --project registers another repo as the project and starts with an empty board, for demos and
// screenshots (docs/media/README.md): tasks created there start real agents in that repo.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(import.meta.url), "../..");
const PASEO_APP = process.env.PASEO_APP ?? "/Applications/Paseo.app/Contents/Resources";
const paseoBin = process.env.PASEO_BIN ?? join(PASEO_APP, "bin/paseo");
const webRoot = process.env.PASEO_WEB_DIST ?? join(PASEO_APP, "app-dist");

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(option("--port"));
const video = option("--video");
const project = option("--project") ? resolve(option("--project")) : null;
if (!Number.isInteger(port) || port <= 0 || port > 65535) fail("Usage: node scripts/qa-app.mjs --port <port> [--video <file>] [--project <repo>]");
if (!existsSync(paseoBin)) fail(`No paseo CLI at ${paseoBin}. Set PASEO_BIN.`);
if (!existsSync(join(webRoot, "index.html"))) fail(`No Paseo web build at ${webRoot}. Set PASEO_WEB_DIST.`);
if (video && !existsSync(video)) fail(`No file at ${video}`);
if (project && !existsSync(join(project, ".git"))) fail(`No git repository at ${project}`);

const home = mkdtempSync(join(tmpdir(), "paseo-qa-"));
let daemon = null;
let web = null;
let stopping = false;

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  const daemonPort = await freePort();
  writeConfig(daemonPort);
  if (!project) await seed();
  await startDaemon();
  await addProject(daemonPort);
  web = await serveWebApp(daemonPort);
  console.log(`QA app ready: http://127.0.0.1:${port}/ (daemon on 127.0.0.1:${daemonPort}, home ${home})`);
} catch (err) {
  console.error(`qa-app: ${err instanceof Error ? err.message : err}`);
  await stop(1);
}

function writeConfig(daemonPort) {
  const config = {
    version: 1,
    daemon: {
      listen: `127.0.0.1:${daemonPort}`,
      mcp: { injectIntoAgents: false },
      // The web app is served from another origin than the daemon's: without this the daemon refuses its socket.
      cors: { allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] },
      relay: { enabled: false },
    },
    // Voice features would download speech models into the throwaway home on every run.
    features: { dictation: { enabled: false }, voiceMode: { enabled: false } },
    pluginsEnabled: true,
    plugins: { "multitrack": { source: "directory", path: repo, enabled: true } },
  };
  writeFileSync(join(home, "config.json"), JSON.stringify(config, null, 2));
}

/** Writes the tasks straight into the plugin's database, before the daemon opens it. */
async function seed() {
  const dataDir = join(home, "plugin-data", "multitrack");
  mkdirSync(dataDir, { recursive: true });
  const { Store } = await import(join(repo, "server/store.ts"));
  const { TrackRegistry } = await import(join(repo, "server/tracks-registry.ts"));
  const db = new DatabaseSync(join(dataDir, "tracker.db"));
  const store = new Store(db, new TrackRegistry(join(dataDir, "tracks")));
  const project = { projectPath: repo, projectName: basename(repo) };
  const task = (title, description, trackId = "feature") => store.createTask({ title, description, trackId, ...project });

  task("Group the backlog by project", "Cards in Backlog should be grouped under their project's name.");
  const building = task("Show the PR's checks on the card", "A small status dot next to the PR chip.");
  store.moveTask(building.id, "build", "workflow");
  const bug = task("Board flickers when a task moves", "Moving a card re-renders every step.", "quick");
  store.moveTask(bug.id, "review", "workflow");

  const qa = task("Add keyboard shortcuts to the board", "`j`/`k` move between cards, `Enter` opens one.");
  store.moveTask(qa.id, "qa", "workflow");
  const agentId = "qa-seed-agent";
  // The QA step's agent (ADR 0006): it reported, and the task went on to Tests & QA, which shows its report.
  store.attachAgent({ taskId: qa.id, agentId, stepId: "qa", role: "step", title: `${qa.key} · ${qa.title} · QA`, state: "working", provider: "claude" });
  let ref = "(no video attached)";
  if (video) {
    const name = `QA recording, round 1${extname(video)}`;
    const dir = join(dataDir, "attachments", qa.id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(video, join(dir, name));
    store.addAttachment(qa.id, { name, size: statSync(video).size, mime: extname(video) === ".mp4" ? "video/mp4" : "video/webm" });
    ref = `[${name}](attachment:${encodeURIComponent(name)})`;
  }
  const report = [
    `Recorded the change: ${ref}`,
    "",
    "Command: `npm run dev -- --port 51234`, URL: http://127.0.0.1:51234/",
    "",
    "1. Open the board.",
    "2. Press `j` twice: the second card is selected.",
    "3. Press `Enter`: the task opens.",
    "",
    "Nothing odd.",
  ].join("\n");
  store.setOutcome(agentId, {
    kind: "done",
    message: report,
    suggestions: [
      {
        title: "Show a task's suggested follow-ups in the board's search results, with the suggesting task's key beside each match",
        description: [
          "## Why",
          "",
          "Search only matches task titles, keys and definitions. A suggestion that was never filed is invisible to it, so the same idea gets suggested again by the next agent, or retyped by hand.",
          "",
          "## What to change",
          "",
          "1. `shared/task-search.ts`: match a query against the task's **open** suggestions too (title and description).",
          "2. `client/TaskCard.tsx`: when a card matched only through a suggestion, show the suggestion's title under the card title, muted.",
          "3. `server/store.ts`: `searchTasks` joins `suggestions` where `state = 'open'`.",
          "",
          "## Not in scope",
          "",
          "- Filed and dismissed suggestions: a filed one is already a task, and a dismissed one shouldn't come back.",
          "- Ranking. Matches through a suggestion sort after direct matches, and that's all.",
          "",
          "## Findings so far",
          "",
          "```ts",
          "// shared/task-search.ts",
          "export function taskMatcher(query: string): (task: CardView) => boolean",
          "```",
          "",
          "The matcher only gets a `CardView`, which has `suggested` (a count) but not the suggestions themselves, so the card needs their titles, or the match has to happen on the server.",
          "",
          "> The server route is probably simpler: the board poll already runs `searchTasks` for definitions.",
          "",
          "## How to check",
          "",
          "- Search for a word that's only in a suggestion's description: the suggesting task shows.",
          "- Dismiss the suggestion: the task no longer matches.",
          "- `npm test` and `npm run typecheck`.",
        ].join("\n"),
        trackId: "feature",
      },
      { title: "List the board's keyboard shortcuts in a help sheet", description: "The new shortcuts are invisible. A `?` key could open a sheet listing them, so people find them without reading the code.", trackId: "feature" },
      { title: "Keep keyboard focus on the card after it moves", description: "Moving a card with the keyboard drops focus to the page, so `j`/`k` start from the top again. Keep focus on the moved card.", trackId: "quick" },
    ],
  });
  store.setAgentState(agentId, "finished", { summary: "Agent finished", lastMessage: report });
  store.moveTask(qa.id, "test", "workflow");

  // A task in QA: its QA agent is still recording.
  const recording = task("Remember the board's scroll position", "Coming back to the board keeps where you were.", "quick");
  store.moveTask(recording.id, "qa", "workflow");
  store.attachAgent({ taskId: recording.id, agentId: "qa-seed-recording", stepId: "qa", role: "step", title: `${recording.key} · ${recording.title} · QA`, state: "working", provider: "claude" });

  const done = task("Rename Test to Tests & QA", "The last step of Feature and Bug fix.");
  store.moveTask(done.id, "done", "workflow");
  db.close();
}

function startDaemon() {
  return new Promise((ready, failed) => {
    // PASEO_HOME as well as --home: the plugin finds its data folder through the environment.
    daemon = spawn(paseoBin, ["daemon", "run", "--home", home], { env: { ...process.env, PASEO_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => failed(new Error(`The daemon didn't load the plugin within 60 s:\n${output.slice(-2000)}`)), 60_000);
    const watch = (chunk) => {
      output += chunk;
      if (/MCP server listening/.test(output)) {
        clearTimeout(timer);
        ready();
      }
    };
    daemon.stdout.setEncoding("utf8").on("data", watch);
    daemon.stderr.setEncoding("utf8").on("data", watch);
    daemon.on("exit", (code) => {
      clearTimeout(timer);
      if (!stopping) {
        failed(new Error(`The daemon exited (${code}):\n${output.slice(-2000)}`));
        void stop(1);
      }
    });
  });
}

/** Registers this checkout as a project of the throwaway daemon, so the settings screen and New task list it. */
async function addProject(daemonPort) {
  const { DaemonClient } = await import("@getpaseo/client/internal/daemon-client");
  const credential = readFileSync(join(home, "local-credential"), "utf8").trim();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemonPort}/ws`, clientType: "cli", clientId: "qa-app", localCredential: () => credential });
  try {
    await client.connect();
    await client.addProject(project ?? repo);
  } catch (err) {
    console.error(`qa-app: couldn't add ${project ?? repo} as a project (${err instanceof Error ? err.message : err}); the board still works.`);
  } finally {
    await Promise.resolve(client.close?.()).catch(() => undefined);
  }
}

/** Paseo's web build, told which daemon to connect to before its own code runs. */
function serveWebApp(daemonPort) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".ttf": "font/ttf", ".wasm": "application/wasm" };
  const inject = `<script>globalThis.__PASEO_INITIAL_DAEMON_CONNECTION__ = { listen: "127.0.0.1:${daemonPort}" };</script>`;
  const root = resolve(webRoot);
  const server = createServer((req, res) => {
    let file = resolve(root, "." + decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname));
    // Unknown paths are the app's own routes.
    if (!file.startsWith(root + sep) || !existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    const body = readFileSync(file);
    const html = file.endsWith("index.html");
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(html ? body.toString("utf8").replace("<head>", `<head>${inject}`) : body);
  });
  return new Promise((ready, failed) => {
    server.once("error", failed);
    server.listen(port, "127.0.0.1", () => ready(server));
  });
}

function freePort() {
  return new Promise((ready, failed) => {
    const probe = createServer();
    probe.once("error", failed);
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => ready(free));
    });
  });
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  web?.close();
  if (daemon && daemon.exitCode === null) {
    const exited = new Promise((done) => daemon.once("exit", done));
    daemon.kill("SIGTERM");
    const timeout = setTimeout(() => daemon.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timeout);
  }
  rmSync(home, { recursive: true, force: true });
  process.exit(code);
}

function fail(message) {
  console.error(`qa-app: ${message}`);
  process.exit(1);
}
