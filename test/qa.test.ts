import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fillPort, renderCommand, withPort } from "../shared/qa.ts";
import { freePort } from "../server/qa.ts";

test("a command with a URL renders its start command, the URL and the notes; a bare one renders its command line", () => {
  assert.equal(
    renderCommand({ command: "npm run dev -- --port 4567", url: "http://127.0.0.1:4567/", notes: "Sign in as demo/demo." }),
    "- Start command (run it in the worktree): `npm run dev -- --port 4567`\n- URL to open once the app answers: http://127.0.0.1:4567/\n- Notes from the developer:\n\nSign in as demo/demo.",
  );
  assert.equal(
    renderCommand({ command: "make serve", url: "http://localhost:8080", notes: "  " }),
    "- Start command (run it in the worktree): `make serve`\n- URL to open once the app answers: http://localhost:8080\n- Notes from the developer: none",
  );
  assert.equal(renderCommand({ command: "npm run lint" }), "npm run lint");
});

test("{port} becomes the same port everywhere in the command and the URL", () => {
  const app = { command: "PORT={port} npm run dev -- --port {port}", url: "http://127.0.0.1:{port}/app", notes: "Port {port} is yours" };
  assert.deepEqual(fillPort(app, 51234), { command: "PORT=51234 npm run dev -- --port 51234", url: "http://127.0.0.1:51234/app", notes: "Port {port} is yours" });
  assert.deepEqual(withPort({ qa: app, lint: { command: "lint --port {port}" } }, 7), {
    qa: { command: "PORT=7 npm run dev -- --port 7", url: "http://127.0.0.1:7/app", notes: "Port {port} is yours" },
    lint: { command: "lint --port 7" },
  });
});

test("a free port can be listened on, and the same one isn't handed out twice in a row", async () => {
  const ports = new Set<number>();
  for (let i = 0; i < 5; i++) ports.add(await freePort());
  assert.equal(ports.size, 5);
  const port = [...ports][0]!;
  const server = createServer();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  await new Promise((done) => server.close(done));
});
