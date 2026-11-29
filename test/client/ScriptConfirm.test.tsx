import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { useScriptRun } from "../../client/ScriptConfirm.tsx";
import { hookPrepareRpc } from "../../shared/rpc.ts";
import { act, on, renderHookWithClient } from "./render.tsx";

const SHOWN = { name: "Deploy", command: "./ship.sh", cwd: "/repo", timeoutMinutes: 15, env: [], warnings: [], waitingFor: null };
// React Query delivers its updates on a zero timeout, which the mocked clock only runs when ticked.
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => mock.timers.tick(0));
};

test("a confirmation waiting on another task asks again until the project is free, then stops", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let prepared = 0;
    const held = { taskId: "tsk_2", key: "FEAT-2", title: "Search" };
    const { result } = renderHookWithClient(() => useScriptRun({ id: "tsk_1" }, () => {}), {
      rpc: [on(hookPrepareRpc, () => (++prepared < 3 ? { ...SHOWN, waitingFor: held } : SHOWN))],
    });
    act(() => result.current.open());
    await flush();
    assert.equal(result.current.confirming?.waitingFor?.key, "FEAT-2");
    for (let i = 0; i < 2; i++) {
      act(() => mock.timers.tick(6000));
      await flush();
    }
    assert.equal(prepared, 3);
    assert.equal(result.current.confirming?.waitingFor, null);
    act(() => mock.timers.tick(60_000));
    await flush();
    assert.equal(prepared, 3);
  } finally {
    mock.timers.reset();
  }
});

test("a refresh keeps the confirmation shown while it's on its way, and a failed one keeps it and asks again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let prepared = 0;
    let answer: (() => void) | undefined;
    const held = { ...SHOWN, waitingFor: { taskId: "tsk_2", key: "FEAT-2", title: "Search" } };
    const { result } = renderHookWithClient(() => useScriptRun({ id: "tsk_1" }, () => {}), {
      rpc: [
        on(hookPrepareRpc, () => {
          prepared++;
          if (prepared === 2) throw new Error("daemon away");
          if (prepared === 3) return new Promise((resolve) => (answer = () => resolve(SHOWN)));
          return held;
        }),
      ],
    });
    act(() => result.current.open());
    await flush();
    act(() => mock.timers.tick(6000));
    await flush();
    assert.equal(prepared, 2);
    assert.equal(result.current.confirming?.waitingFor?.key, "FEAT-2");
    act(() => mock.timers.tick(6000));
    await flush();
    assert.equal(prepared, 3);
    assert.equal(result.current.confirming?.waitingFor?.key, "FEAT-2");
    answer!();
    await flush();
    assert.equal(result.current.confirming?.waitingFor, null);
  } finally {
    mock.timers.reset();
  }
});
