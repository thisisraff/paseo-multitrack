import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptLibrary } from "../server/prompt-library.ts";

function dirs() {
  const root = mkdtempSync(join(tmpdir(), "prompt-library-"));
  const shipped = { review: "Shipped review.\n", header: "# {task.key}\n" };
  return { shipped, yours: join(root, "prompts") };
}

test("the shipped library's prompts, by name, without the file's final newline", () => {
  const { shipped, yours } = dirs();
  const library = new PromptLibrary(shipped, yours);
  assert.deepEqual(library.prompts(), {
    header: { text: "# {task.key}", source: "shipped", path: "server/library/header.md" },
    review: { text: "Shipped review.", source: "shipped", path: "server/library/review.md" },
  });
  assert.deepEqual(library.errors(), []);
});

test("a file in your library overrides the shipped one of the same name, read live", () => {
  const { shipped, yours } = dirs();
  const library = new PromptLibrary(shipped, yours);
  assert.equal(library.prompts().review?.source, "shipped");
  mkdirSync(yours);
  writeFileSync(join(yours, "review.md"), "My review.");
  assert.deepEqual(library.prompts().review, { text: "My review.", source: "yours", path: join(yours, "review.md") });
  writeFileSync(join(yours, "review.md"), "My review, edited.");
  // Same second as the first write on some filesystems: bump the mtime so the change shows.
  utimesSync(join(yours, "review.md"), new Date(), new Date(Date.now() + 2000));
  assert.equal(library.prompts().review?.text, "My review, edited.");
  rmSync(join(yours, "review.md"));
  assert.equal(library.prompts().review?.source, "shipped");
});

test("your library ignores files with other names and subfolders, and lists the bad names; README.md is exempt", () => {
  const { shipped, yours } = dirs();
  mkdirSync(join(yours, "sub"), { recursive: true });
  writeFileSync(join(yours, "sub", "nested.md"), "x");
  writeFileSync(join(yours, "Foo.md"), "x");
  writeFileSync(join(yours, "notes.txt"), "x");
  writeFileSync(join(yours, "README.md"), "Readme");
  writeFileSync(join(yours, "ok-2.md"), "Fine");
  const library = new PromptLibrary(shipped, yours);
  assert.deepEqual(Object.keys(library.prompts()).sort(), ["header", "ok-2", "review"]);
  assert.deepEqual(
    library.errors().map((e) => e.file),
    ["Foo.md", "notes.txt"],
  );
  assert.match(library.errors()[0]!.error, /lowercase letters, digits and dashes/);
});
