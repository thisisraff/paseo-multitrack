import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { SHIPPED_JSON, shippedJson } from "../scripts/embed-shipped.ts";

// Paseo doesn't run index.server.ts as a file: its daemon bundles it with esbuild as CommonJS and
// evaluates the text with eval (compileTarget and evaluateBundle in Paseo 0.17's plugin host). So
// `import.meta` is empty and `__dirname` unset, and the plugin is never told its folder. Module code
// that reads the plugin's own files throws there while every test under plain Node passes.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

test("the server bundle loads as Paseo's plugin host loads it", async () => {
  const result = await build({
    entryPoints: [path.join(root, "index.server.ts")],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    loader: { ".svg": "text" },
    platform: "node",
    target: "node20",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/server", "@getpaseo/plugin/server/provider", "@getpaseo/plugin/server/usage", "@getpaseo/plugin/server/acp", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "@getpaseo/plugin/client/react-native", "zod"],
    logLevel: "silent",
    write: false,
  });
  const bundle = result.outputFiles[0]!.text;
  // The host wraps the CommonJS output in a factory taking its require; this does the same.
  const factory = (0, eval)(`(function (require) { const module = { exports: {} }; const exports = module.exports; ${bundle}\nreturn module.exports; })`);
  const exports = factory(require) as { default?: unknown };
  assert.equal(typeof exports.default, "function");
});

test("shipped.json holds the shipped library and the templates exactly as their files say: run node scripts/embed-shipped.ts after editing one", () => {
  assert.equal(readFileSync(SHIPPED_JSON, "utf8"), shippedJson());
});
