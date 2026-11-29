import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PANE_SHARE, boardShowsList, createPaneShareStore, dragPaneShare, paneWidth } from "../client/pane-width.ts";

test("the pane opens at 40% of the board", () => {
  assert.equal(createPaneShareStore().share(), DEFAULT_PANE_SHARE);
  assert.equal(paneWidth(DEFAULT_PANE_SHARE, 1500), 600);
  assert.equal(paneWidth(DEFAULT_PANE_SHARE, 2000), 800);
});

test("the same share scales with the window", () => {
  const share = dragPaneShare(600, -150, 1500);
  assert.equal(paneWidth(share, 1500), 750);
  assert.equal(paneWidth(share, 2000), 1000);
});

test("dragging the border rightwards narrows the pane", () => {
  assert.equal(paneWidth(dragPaneShare(600, 60, 1500), 1500), 540);
});

test("the pane never gets narrower than 320 px", () => {
  assert.equal(paneWidth(dragPaneShare(600, 500, 1500), 1500), 320);
  assert.equal(paneWidth(0.1, 1400), 320);
});

test("the pane never squeezes the board below 400 px", () => {
  assert.equal(paneWidth(dragPaneShare(600, -1000, 1500), 1500), 1100);
  assert.equal(paneWidth(0.9, 1400), 1000);
});

test("on a surface too narrow for both, the pane keeps its minimum", () => {
  assert.equal(paneWidth(DEFAULT_PANE_SHARE, 600), 320);
});

test("before the surface is measured, the pane sizes against a typical board", () => {
  assert.equal(paneWidth(DEFAULT_PANE_SHARE, 0), 420);
  assert.equal(paneWidth(dragPaneShare(420, -100, 0), 0), 520);
});

test("one share serves both panes, and listeners hear about changes", () => {
  const shares = createPaneShareStore();
  let calls = 0;
  const off = shares.subscribe(() => calls++);
  shares.set(0.5);
  assert.equal(shares.share(), 0.5);
  off();
  shares.set(0.3);
  assert.equal(shares.share(), 0.3);
  assert.equal(calls, 1);
});

test("a board narrower than 640 px shows the list instead of lanes; an unmeasured one shows lanes", () => {
  assert.equal(boardShowsList(639), true);
  assert.equal(boardShowsList(400), true);
  assert.equal(boardShowsList(640), false);
  assert.equal(boardShowsList(0), false);
});

