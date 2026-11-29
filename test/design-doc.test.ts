import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// DESIGN.md states the current design, one numbered decision per topic. Code cites decisions by number,
// so numbers must stay stable, and a changed decision is edited in place rather than layered with notes (AGENTS.md).
const root = join(import.meta.dirname, "..");
const design = readFileSync(join(root, "DESIGN.md"), "utf8");

function decisionNumbers(): number[] {
  const section = design.split(/^## Decisions$/m)[1]?.split(/^## /m)[0] ?? "";
  return [...section.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "vendor" || name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mjs|js|sh|md|ya?ml)$/.test(name) ? [path] : [];
  });
}

test("the decisions are numbered 1..N in order, with no gaps or duplicates", () => {
  const numbers = decisionNumbers();
  assert.ok(numbers.length > 50, `found only ${numbers.length} decisions`);
  assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
});

test("every decision the code and docs cite exists", () => {
  const known = new Set(decisionNumbers());
  const files = [
    ...["server", "shared", "client", "test", "scripts", "docs"].flatMap((d) => sourceFiles(join(root, d))),
    ...readdirSync(root).filter((n) => /^index\./.test(n)).map((n) => join(root, n)),
    join(root, "AGENTS.md"),
    join(root, "README.md"),
    join(root, "DESIGN.md"),
  ];
  const dangling: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    // "decision 14", "decisions 50 and 51", "decisions 29, 41 and 49"
    for (const m of text.matchAll(/\bdecisions?\s+(\d+(?:(?:,\s*|,?\s+and\s+)\d+)*)/gi)) {
      for (const n of m[1]!.match(/\d+/g)!) if (!known.has(Number(n))) dangling.push(`${file.slice(root.length + 1)}: ${m[0]}`);
    }
  }
  assert.deepEqual(dangling, []);
});

test("DESIGN.md has no revision notes: a changed decision is edited in place", () => {
  const markers = [...design.matchAll(/revised by decision|\*revised:\*|\*changed:\*|revises decision|\(revised|\*\(corrected/gi)].map((m) => {
    const line = design.slice(0, m.index).split("\n").length;
    return `line ${line}: ${m[0]}`;
  });
  assert.deepEqual(markers, []);
});
