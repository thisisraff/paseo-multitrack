import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Paseo's plugin compiler refuses a bundle whose local imports leave client/, server/ and
// shared/, or cross between client and server, and checks type-only imports too. The failure
// only shows at `paseo plugin reload`, so neither typecheck nor the bundle test notices.
// Mirrors directoryTarget and moduleBoundaryError in Paseo 0.10.3's daemon.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

type Location = "client" | "server" | "shared" | "invalid";

function locationOf(file: string): Location {
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "invalid";
  const top = relative.split(path.sep)[0];
  if (top === "client" || top === "server" || top === "shared") return top;
  if (/^index\.client\.tsx?$/.test(relative)) return "client";
  if (/^index\.server\.tsx?$/.test(relative)) return "server";
  return "invalid";
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [file] : [];
  });
}

test("plugin modules import only what Paseo's compiler lets each bundle reach", () => {
  const files = [
    path.join(root, "index.client.tsx"),
    path.join(root, "index.server.ts"),
    ...["client", "server", "shared"].flatMap((dir) => sources(path.join(root, dir))),
  ];
  const violations: string[] = [];
  for (const file of files) {
    const owner = locationOf(file);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
    for (const { fileName: specifier } of importedFiles) {
      if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) continue;
      const target = locationOf(path.resolve(path.dirname(file), specifier));
      if (target === "invalid" || (target !== "shared" && target !== owner)) {
        violations.push(`${path.relative(root, file)} imports ${specifier} (${target})`);
      }
    }
  }
  assert.deepEqual(violations, [], "move the module into shared/, or into the importing side's folder");
});
