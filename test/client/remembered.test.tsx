import assert from "node:assert/strict";
import { test } from "node:test";
import { useRemembered } from "../../client/remembered.ts";
import { act, renderHookWithClient } from "./render.tsx";

test("a view mounted again starts from the width it last measured, not from 0", () => {
  const first = renderHookWithClient(() => useRemembered("board.surfaceWidth", 0));
  assert.equal(first.result.current[0], 0);
  act(() => first.result.current[1](1400));
  first.unmount();

  const again = renderHookWithClient(() => useRemembered("board.surfaceWidth", 0));
  assert.equal(again.result.current[0], 1400);
});

test("each key remembers its own value", () => {
  const a = renderHookWithClient(() => useRemembered("grid.width:feature", 0));
  act(() => a.result.current[1](800));
  a.unmount();
  const b = renderHookWithClient(() => useRemembered("grid.width:bugfix", 0));
  assert.equal(b.result.current[0], 0);
});
