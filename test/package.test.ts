import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PLUGIN_ID, PLUGIN_VERSION } from "../server/mcp.ts";

const root = resolve(import.meta.dirname, "..");
const read = (name: string) => readFileSync(join(root, name), "utf8");
const manifest = JSON.parse(read("paseo-plugin.json")) as { id: string; icon: string; media: string[] };
const pkg = JSON.parse(read("package.json")) as { files: string[]; version: string };

test("the listing's icon and media exist and ship in the npm package", () => {
  for (const path of [manifest.icon, ...manifest.media]) {
    assert.ok(existsSync(join(root, path)), `${path} is missing`);
    assert.ok(pkg.files.some((entry) => path === entry || (entry.endsWith("/") && path.startsWith(entry))), `${path} isn't in package.json's files`);
  }
  assert.ok(/\.(png|jpe?g|webp|gif)$/.test(manifest.media[0]!), "the first media entry is the card's image");
});

test("every template and every shipped library prompt ships in the npm package", () => {
  const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const files = new Set((JSON.parse(packed.stdout) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path));
  const shipped = ["templates", "library"].flatMap((dir) => readdirSync(join(root, "server", dir)).map((f) => `server/${dir}/${f}`));
  assert.ok(shipped.length > 20);
  for (const path of shipped) assert.ok(files.has(path), `${path} isn't in the package`);
});

test("the server's PLUGIN_ID is the manifest's id", () => {
  assert.equal(PLUGIN_ID, manifest.id, "set PLUGIN_ID in server/mcp.ts to paseo-plugin.json's id");
});

test("package.json, npm-shrinkwrap.json and PLUGIN_VERSION give one version", () => {
  const shrinkwrap = JSON.parse(read("npm-shrinkwrap.json")) as { version: string; packages: { "": { version: string } } };
  assert.equal(shrinkwrap.version, pkg.version, "run npm install after changing package.json's version, or use npm version");
  assert.equal(shrinkwrap.packages[""].version, pkg.version, "run npm install after changing package.json's version, or use npm version");
  assert.equal(PLUGIN_VERSION, pkg.version, "set PLUGIN_VERSION in server/mcp.ts to package.json's version");
});

test("the overview ships, and has none of the commands the registry's validator rejects", () => {
  assert.ok(pkg.files.includes("OVERVIEW.md"));
  assert.deepEqual(read("OVERVIEW.md").match(/paseo plugin add|npm install|npm i\b/g), null);
});

test("the third-party notices ship, with the MIT notice of the prompts' source", () => {
  assert.ok(pkg.files.includes("THIRD-PARTY-NOTICES.md"));
  const notices = read("THIRD-PARTY-NOTICES.md");
  assert.ok(notices.includes("https://github.com/mattpocock/skills"));
  assert.ok(notices.includes("Copyright (c) 2026 Matt Pocock"));
  assert.ok(notices.includes("Permission is hereby granted, free of charge"));
});
