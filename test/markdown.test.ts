import { test } from "node:test";
import assert from "node:assert/strict";
import { Lexer, type Token } from "../client/vendor/marked.js";
import { parseRef, pathsToRefs, refMarkdown, refUrl, refsToPaths, referencedNames, rewriteRefs } from "../shared/attachment-refs.ts";
import { fileKind } from "../shared/file-kind.ts";
import { lineDiff } from "../shared/line-diff.ts";
import { code, continueListOnEnter, indent, insertAt, insertLink, outdent, toggleLinePrefix, wrap, type Edit } from "../shared/markdown-edit.ts";
import { countTasks, toggleTask } from "../shared/markdown-tasks.ts";
import { plainText } from "../shared/plain-text.ts";
import { attachmentList, renderPrompt } from "../shared/tracks.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

/** "a|b" → text "ab" with the cursor at 1; "a«b»c" → "b" selected. */
function at(marked: string) {
  const cursor = marked.indexOf("|");
  if (cursor !== -1) return { text: marked.replace("|", ""), sel: { start: cursor, end: cursor } };
  const start = marked.indexOf("«");
  const end = marked.indexOf("»") - 1;
  return { text: marked.replace("«", "").replace("»", ""), sel: { start, end } };
}

function show(edit: Edit): string {
  const { text, selection } = edit;
  if (selection.start === selection.end) return text.slice(0, selection.start) + "|" + text.slice(selection.start);
  return text.slice(0, selection.start) + "«" + text.slice(selection.start, selection.end) + "»" + text.slice(selection.end);
}

// --- attachment references ---

test("references encode spaces and parentheses and decode back", () => {
  assert.equal(refUrl("log (2).txt"), "attachment:log%20%282%29.txt");
  assert.equal(parseRef(refUrl("log (2).txt")), "log (2).txt");
  assert.equal(refUrl("John's notes.pdf"), "attachment:John%27s%20notes.pdf");
  assert.deepEqual(referencedNames(refMarkdown("John's notes.pdf", false)), ["John's notes.pdf"]);
  assert.equal(parseRef("https://x"), null);
  assert.equal(parseRef("attachment:%E0%A4%A"), null, "bad encoding");
  assert.equal(refMarkdown("a [b].png", true), "![a \\[b\\].png](attachment:a%20%5Bb%5D.png)");
  assert.equal(refMarkdown("x.pdf", false), "[x.pdf](attachment:x.pdf)");
});

test("references inside code are left alone", () => {
  const md = "![a](attachment:a.png)\n\n`attachment:a.png`\n\n```\n![a](attachment:a.png)\n```\n\n[a](attachment:a.png)";
  assert.deepEqual(referencedNames(md), ["a.png", "a.png"]);
  const rewritten = rewriteRefs(md, () => "attachment:b.png");
  assert.equal(rewritten, "![a](attachment:b.png)\n\n`attachment:a.png`\n\n```\n![a](attachment:a.png)\n```\n\n[a](attachment:b.png)");
});

test("prompts turn references into paths, and agents' writes turn paths back", () => {
  const files = [
    { name: "shot.png", path: "/data/attachments/tsk_1/shot.png" },
    { name: "log (2).txt", path: "/data/attachments/tsk_1/log (2).txt" },
  ];
  const md = "See ![s](attachment:shot.png) and [log](attachment:log%20%282%29.txt) and [gone](attachment:gone.pdf).";
  const forAgent = refsToPaths(md, files);
  assert.equal(forAgent, "See ![s](/data/attachments/tsk_1/shot.png) and [log](/data/attachments/tsk_1/log (2).txt) and [gone](attachment:gone.pdf).");
  assert.equal(pathsToRefs(forAgent, files), md);
  assert.equal(pathsToRefs("`/data/attachments/tsk_1/shot.png`", files), "`/data/attachments/tsk_1/shot.png`", "code stays as written");
});

test("renderPrompt fills the description with paths and lists attachments", () => {
  const attachments = [{ name: "a.png", path: "/d/a.png" }];
  const out = renderPrompt("{task.title}: {task.description}\n{task.attachments}", BUILTIN_TRACKS[0]!, {
    key: "FEAT-1",
    title: "T",
    description: "![a](attachment:a.png)",
    prevOutcome: null,
    base: null,
    outcomes: {},
    attachments,
  });
  assert.equal(out, "T: ![a](/d/a.png)\n- a.png: /d/a.png");
  assert.equal(attachmentList([]), "(no attached files)");
});

// --- editor operations ---

test("wrap toggles inline markers around the selection", () => {
  assert.equal(show(wrap(at("make «bold» now").text, at("make «bold» now").sel, "**")), "make **«bold»** now");
  const wrapped = at("make **«bold»** now");
  assert.equal(show(wrap(wrapped.text, wrapped.sel, "**")), "make «bold» now");
  const empty = at("a | b");
  assert.equal(show(wrap(empty.text, empty.sel, "*")), "a *|* b");
  const multi = at("«one\ntwo»");
  assert.equal(code(multi.text, multi.sel).text, "```\none\ntwo\n```\n");
});

test("line prefixes toggle on every selected line", () => {
  const one = at("hel|lo");
  assert.equal(show(toggleLinePrefix(one.text, one.sel, "# ")), "# hel|lo");
  const heading = at("# hel|lo");
  assert.equal(show(toggleLinePrefix(heading.text, heading.sel, "# ")), "hel|lo");
  const lines = at("«a\nb»");
  assert.equal(toggleLinePrefix(lines.text, lines.sel, "- [ ] ").text, "- [ ] a\n- [ ] b");
  const bullets = at("«- a\n- b»");
  assert.equal(toggleLinePrefix(bullets.text, bullets.sel, "- [ ] ").text, "- [ ] a\n- [ ] b", "a list becomes a checklist");
  const checks = at("«- [x] a\n- [ ] b»");
  assert.equal(toggleLinePrefix(checks.text, checks.sel, "- [ ] ").text, "a\nb");
});

test("line prefixes go onto an empty line", () => {
  for (const prefix of ["## ", "- ", "- [ ] "]) {
    const empty = at("|");
    assert.equal(show(toggleLinePrefix(empty.text, empty.sel, prefix)), prefix + "|", `empty text gets ${JSON.stringify(prefix)}`);
  }
  const between = at("a\n|\nb");
  assert.equal(show(toggleLinePrefix(between.text, between.sel, "- ")), "a\n- |\nb");
  const first = at("|\nb");
  assert.equal(show(toggleLinePrefix(first.text, first.sel, "## ")), "## |\nb", "the cursor's line, not the next one");
});

test("blank lines inside a multi-line selection stay blank", () => {
  const adding = at("«a\n\nb»");
  assert.equal(toggleLinePrefix(adding.text, adding.sel, "- ").text, "- a\n\n- b");
  const removing = at("«- a\n\n- b»");
  assert.equal(toggleLinePrefix(removing.text, removing.sel, "- ").text, "a\n\nb");
});

test("links wrap the selection and select the URL", () => {
  const sel = at("see «docs»");
  assert.equal(show(insertLink(sel.text, sel.sel)), "see [docs](«https://»)");
});

test("Enter continues lists and ends them on an empty item", () => {
  const bullet = at("- one|");
  assert.equal(show(continueListOnEnter(bullet.text, bullet.sel)!), "- one\n- |");
  const num = at("  9. nine|");
  assert.equal(show(continueListOnEnter(num.text, num.sel)!), "  9. nine\n  10. |");
  const check = at("- [x] done|");
  assert.equal(show(continueListOnEnter(check.text, check.sel)!), "- [x] done\n- [ ] |");
  const empty = at("- one\n- |");
  assert.equal(show(continueListOnEnter(empty.text, empty.sel)!), "- one\n|");
  const prose = at("text|");
  assert.equal(continueListOnEnter(prose.text, prose.sel), null);
});

test("Tab and Shift+Tab indent and outdent selected lines", () => {
  const item = at("- a|");
  assert.equal(show(indent(item.text, item.sel)), "  - a|");
  const prose = at("ab|c");
  assert.equal(show(indent(prose.text, prose.sel)), "ab  |c");
  const lines = at("«a\nb»");
  assert.equal(indent(lines.text, lines.sel).text, "  a\n  b");
  const back = at("«  a\n b»");
  assert.equal(outdent(back.text, back.sel).text, "a\nb");
  const blankFirst = at("«\nb»");
  assert.equal(indent(blankFirst.text, blankFirst.sel).text, "  \n  b", "a selection from offset 0 includes the blank first line");
  const ins = at("a|b");
  assert.equal(show(insertAt(ins.text, ins.sel, "XY")), "aXY|b");
});

// --- checkboxes ---

/** Checkbox states in the order the renderer numbers them: a pre-order walk of marked's tokens. */
function markedTasks(md: string): boolean[] {
  const out: boolean[] = [];
  const walk = (tokens: Token[]) => {
    for (const t of tokens) {
      if (t.type === "checkbox") out.push((t as { checked: boolean }).checked);
      if (t.type === "list") for (const item of (t as { items: { tokens: Token[] }[] }).items) walk(item.tokens);
      else if ("tokens" in t && Array.isArray(t.tokens)) walk(t.tokens as Token[]);
    }
  };
  walk(Lexer.lex(md, { gfm: true }));
  return out;
}

const TASK_DOCS = [
  "- [ ] a\n- [x] b\n  - [ ] nested\n    - [X] deeper\n- c",
  "1. [ ] one\n2. [x] two\n\n* [ ] star\n+ [ ] plus",
  "```\n- [ ] in a fence\n```\n- [ ] after the fence\n\n    ~~~\n",
  "> - [ ] quoted\n> - [x] quoted too\n\nText with `- [ ] code` inline\n- [ ] last",
  "- [ ] first\n\n  ```md\n  - [ ] fenced in an item\n  ```\n- [x] second",
  "Not a task: [ ] here\n-[ ] no space\n- [ ]\n- [ ]  two spaces",
];

test("checkbox numbering matches the renderer's walk of marked's tokens", () => {
  for (const md of TASK_DOCS) {
    const expected = markedTasks(md);
    assert.equal(countTasks(md), expected.length, md);
    for (let i = 0; i < expected.length; i++) {
      const toggled = markedTasks(toggleTask(md, i));
      assert.deepEqual(toggled, expected.map((c, j) => (j === i ? !c : c)), `${md} @${i}`);
    }
  }
});

test("toggling a missing checkbox changes nothing", () => {
  assert.equal(toggleTask("- [ ] a", 3), "- [ ] a");
});

// --- diff, plain text, file kinds ---

test("line diff marks removed and added lines", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nc\nd"), [
    { kind: "same", text: "a" },
    { kind: "del", text: "b" },
    { kind: "same", text: "c" },
    { kind: "add", text: "d" },
  ]);
  assert.deepEqual(lineDiff("", ""), [{ kind: "same", text: "" }]);
});

test("line diff puts a replaced line's removal before its addition, and handles both ends", () => {
  assert.deepEqual(lineDiff("a\nb", "a\nc"), [
    { kind: "same", text: "a" },
    { kind: "del", text: "b" },
    { kind: "add", text: "c" },
  ]);
  assert.deepEqual(lineDiff("b", "a\nb\nc"), [
    { kind: "add", text: "a" },
    { kind: "same", text: "b" },
    { kind: "add", text: "c" },
  ]);
  assert.deepEqual(lineDiff("a\nb\nc", "b"), [
    { kind: "del", text: "a" },
    { kind: "same", text: "b" },
    { kind: "del", text: "c" },
  ]);
});

test("line diff keeps repeated lines in order and treats empty text as one empty line", () => {
  assert.deepEqual(lineDiff("x\nx\ny", "x\ny\ny"), [
    { kind: "same", text: "x" },
    { kind: "del", text: "x" },
    { kind: "same", text: "y" },
    { kind: "add", text: "y" },
  ]);
  assert.deepEqual(lineDiff("", "a\nb"), [
    { kind: "del", text: "" },
    { kind: "add", text: "a" },
    { kind: "add", text: "b" },
  ]);
});

test("line diff still diffs just under its size limit, and falls back to all removed, all added above it", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`);
  // 1999 × 2000 lines: just under 4,000,000 cells. Line 1000 is rewritten and a line is added at the end.
  const before = lines(1999);
  const after = [...before.slice(0, 1000), "changed", ...before.slice(1001), "extra"];
  assert.deepEqual(lineDiff(before.join("\n"), after.join("\n")), [
    ...before.slice(0, 1000).map((text) => ({ kind: "same", text })),
    { kind: "del", text: "line 1000" },
    { kind: "add", text: "changed" },
    ...before.slice(1001).map((text) => ({ kind: "same", text })),
    { kind: "add", text: "extra" },
  ]);
  const big = lines(2001);
  const bigAfter = [...big.slice(0, 2000)];
  assert.deepEqual(lineDiff(big.join("\n"), bigAfter.join("\n")), [
    ...big.map((text) => ({ kind: "del", text })),
    ...bigAfter.map((text) => ({ kind: "add", text })),
  ]);
});

test("plain text drops markdown syntax for card snippets", () => {
  assert.equal(
    plainText("## Plan\n\n- **Bold** and *em*\n- [x] done\n> quote with `code`\n![shot](attachment:shot%201.png)"),
    "Plan\n\n• Bold and em\n☑ done\nquote with code\nshot",
  );
  assert.equal(plainText("![](attachment:shot%201.png)"), "shot 1.png");
});

test("file kinds pick icons and spot images", () => {
  assert.equal(fileKind("a.PNG").isImage, true);
  assert.equal(fileKind("a.png").mime, "image/png");
  assert.equal(fileKind("clip", "image/heic").isImage, true);
  assert.equal(fileKind("spec.pdf").icon, "FileText");
  assert.equal(fileKind("Makefile").icon, "File");
});

test("webm and mp4 files are playable videos; other video files aren't", () => {
  assert.deepEqual([fileKind("QA video, round 1.webm").isVideo, fileKind("QA video, round 1.webm").mime], [true, "video/webm"]);
  assert.deepEqual([fileKind("clip.MP4").isVideo, fileKind("clip.MP4").mime], [true, "video/mp4"]);
  assert.equal(fileKind("clip.mov").isVideo, false);
  assert.equal(fileKind("a.png").isVideo, false);
});
