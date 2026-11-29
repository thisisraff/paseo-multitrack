import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";
import { TEMPLATES } from "../server/templates.ts";
import { SHIPPED_PROMPTS } from "./fixtures/templates.ts";

// The mobile app evaluates the client bundle with eval on React Native 0.81's Hermes, which runs
// with ES6 classes off. A small bundle with a class fails with a SyntaxError; a bundle over 64 KiB
// is compiled lazily and every class silently becomes undefined, so the plugin dies at load with
// "right operand of 'in' is not an object". Desktop runs V8 and never notices.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// The client target of Paseo 0.10.3's plugin compiler (compileTarget in the daemon), minus its
// import-boundary plugin. Keep in step with the Paseo version in package.json.
const result = await build({
  entryPoints: [path.join(root, "index.client.tsx")],
  bundle: true,
  format: "cjs",
  jsx: "automatic",
  platform: "neutral",
  target: "es2020",
  supported: { "async-await": false },
  external: [
    "@getpaseo/plugin",
    "@getpaseo/plugin/client",
    "@getpaseo/plugin/client/ui",
    "@getpaseo/plugin/client/react-native",
    "@tanstack/react-query",
    "react",
    "react/jsx-runtime",
    "react-native",
    "zod",
  ],
  logLevel: "silent",
  treeShaking: true,
  write: false,
});
const bundle = result.outputFiles[0]!.text;
// What the app evaluates: the daemon wraps the CommonJS output in a function taking `require`.
const evaluated = `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${bundle}\nreturn module.exports;\n})`;

test("the client bundle has no class syntax", () => {
  const source = ts.createSourceFile("client.js", bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  // esbuild marks where each bundled module starts with a `// path` comment.
  const starts = [...bundle.matchAll(/^\/\/ (\S+)$/gm)].map((m) => ({ at: m.index, module: m[1]! }));
  const classes: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const at = node.getStart(source);
      const module = starts.filter((s) => s.at < at).at(-1)?.module ?? "?";
      const { line } = source.getLineAndCharacterOfPosition(at);
      classes.push(`${module} (bundle line ${line + 1})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(classes, [], "classes break the plugin on mobile: lower them or drop the dependency");
});

// Step prompts stay on the server (decision 37): the client only learns whether a step is an agent step.
test("the client bundle carries no shipped library prompt text", () => {
  assert.deepEqual([...bundle.matchAll(/^\/\/ (server\/\S+)$/gm)].map((m) => m[1]), [], "a server module was bundled");
  for (const [name, prompt] of Object.entries(SHIPPED_PROMPTS)) {
    // The opening sentence is specific to each prompt; the header's placeholders aren't.
    const opening = prompt.split("\n")[0]!.slice(0, 60);
    if (name !== "header") assert.ok(!bundle.includes(opening), `the ${name} prompt is in the client bundle`);
  }
});

// The server sends the templates in tracks.list: the client holds none of their structure.
test("the client bundle carries no template", () => {
  for (const template of TEMPLATES) assert.ok(!bundle.includes(template.description), `the ${template.id} template is in the client bundle`);
});

const hermesc = path.join(
  root,
  "node_modules/react-native/sdks/hermesc",
  process.platform === "darwin" ? "osx-bin" : "linux64-bin",
  "hermesc",
);

test("React Native's Hermes compiles the client bundle with its default flags", { skip: !existsSync(hermesc) && "no hermesc for this platform" }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "client-bundle-"));
  try {
    const file = path.join(dir, "client.js");
    writeFileSync(file, evaluated);
    const run = spawnSync(hermesc, ["-emit-binary", "-out", path.join(dir, "client.hbc"), file], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr.split("\n").slice(0, 6).join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// client/vendor/marked.d.ts re-exports the installed marked's types, but the runtime is the
// vendored copy. A marked bump without rerunning scripts/vendor-marked.mjs would let the two
// disagree silently, so tie the vendored banner to the installed version.
test("the vendored marked matches the installed marked version", () => {
  const vendored = readFileSync(path.join(root, "client/vendor/marked.js"), "utf8").match(/marked v(\d+\.\d+\.\d+\S*)/)?.[1];
  const installed = (JSON.parse(readFileSync(path.join(root, "node_modules/marked/package.json"), "utf8")) as { version: string }).version;
  assert.equal(vendored, installed, "rerun scripts/vendor-marked.mjs after changing the marked version");
});
