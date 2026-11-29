import { test } from "node:test";
import assert from "node:assert/strict";
import { roomInScroller } from "../../client/web.ts";

// happy-dom has no layout, so the boxes are plain objects with the sizes a browser would report.
test("a text box can grow to the scroll view's visible height less everything else in it", (t) => {
  const g = globalThis as { getComputedStyle?: unknown };
  const saved = g.getComputedStyle;
  t.after(() => void (g.getComputedStyle = saved));
  g.getComputedStyle = (el: { scrolls?: boolean }) => ({ overflowY: el.scrolls ? "auto" : "visible" });
  const scroller = { scrolls: true, clientHeight: 800, firstElementChild: { offsetHeight: 700 } as { offsetHeight: number }, parentElement: null };
  const area = { offsetHeight: 300, parentElement: { parentElement: scroller } };
  assert.equal(roomInScroller(area), 400, "the rest takes 400 of the 800");
  scroller.firstElementChild.offsetHeight = 1100; // the box at 700 pushes the content past the fold
  area.offsetHeight = 700;
  assert.equal(roomInScroller(area), 400, "the same room, however tall the box is now");
  assert.equal(roomInScroller({ offsetHeight: 10, parentElement: null }), null, "outside a scroll view");
});
