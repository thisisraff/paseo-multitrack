import { test } from "node:test";
import assert from "node:assert/strict";
import { fitsRow, requestLine } from "../shared/request-text.ts";

test("the one-line form marks line breaks with ⏎ and drops blank lines", () => {
  assert.equal(requestLine("echo ok\nrm -rf ~"), "echo ok ⏎ rm -rf ~");
  assert.equal(requestLine("echo ok\r\n\n  \n  rm -rf ~  \n"), "echo ok ⏎ rm -rf ~");
});

test("the one-line form keeps the spacing inside a line", () => {
  assert.equal(requestLine("grep  'a   b'  c"), "grep  'a   b'  c");
});

test("a request fits a row up to 300 characters on its one-line form", () => {
  assert.equal(fitsRow({ summary: "x".repeat(300) }), true);
  assert.equal(fitsRow({ summary: "x".repeat(301) }), false);
  assert.equal(fitsRow({ summary: null }), true);
});

test("each line break counts as its ⏎ form, not one character", () => {
  // 148 + " ⏎ " + 149 is 300; one more character on the second line is 301.
  assert.equal(fitsRow({ summary: `${"x".repeat(148)}\n${"y".repeat(149)}` }), true);
  assert.equal(fitsRow({ summary: `${"x".repeat(148)}\n${"y".repeat(150)}` }), false);
});

test("a cut request never fits a row, however short", () => {
  assert.equal(fitsRow({ summary: "x", cut: true }), false);
});
