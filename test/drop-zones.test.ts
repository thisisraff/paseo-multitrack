import { test } from "node:test";
import assert from "node:assert/strict";
import { stepAt, createDropZones, inFrame, type DropTarget, type Frame } from "../client/drop-zones.ts";

function lane(trackId: string, frame: Frame, steps: Record<string, { x: number; width: number }>) {
  let measured = 0;
  return {
    measured: () => measured,
    zone: {
      measure: () => void measured++,
      at: (x: number, y: number): DropTarget | null => {
        if (!inFrame(frame, x, y)) return null;
        const stepId = stepAt(steps, x - frame.x);
        return stepId ? { trackId, stepId } : null;
      },
    },
  };
}

test("the pointer picks the lane under it and that lane's step", () => {
  const zones = createDropZones();
  zones.add(lane("feature", { x: 0, y: 0, width: 800, height: 200 }, { backlog: { x: 24, width: 200 }, build: { x: 234, width: 200 } }).zone);
  zones.add(lane("quick", { x: 0, y: 300, width: 800, height: 200 }, { backlog: { x: 24, width: 200 }, build: { x: 234, width: 200 } }).zone);
  assert.deepEqual(zones.at(100, 100), { trackId: "feature", stepId: "backlog" });
  assert.deepEqual(zones.at(300, 400), { trackId: "quick", stepId: "build" });
  // Between the lanes, or beside the steps, there's nothing to drop on.
  assert.equal(zones.at(100, 250), null);
  assert.equal(zones.at(10, 100), null);
});

test("measuring asks every zone, and a removed zone is gone", () => {
  const zones = createDropZones();
  const a = lane("feature", { x: 0, y: 0, width: 100, height: 100 }, { backlog: { x: 0, width: 100 } });
  const b = lane("quick", { x: 0, y: 200, width: 100, height: 100 }, { backlog: { x: 0, width: 100 } });
  zones.add(a.zone);
  const remove = zones.add(b.zone);
  zones.measure();
  assert.equal(a.measured(), 1);
  assert.equal(b.measured(), 1);
  remove();
  assert.equal(zones.at(50, 250), null);
});

test("hovering notifies only when the target changes", () => {
  const zones = createDropZones();
  let notified = 0;
  zones.subscribe(() => notified++);
  zones.hover({ trackId: "quick", stepId: "backlog" });
  zones.hover({ trackId: "quick", stepId: "backlog" });
  assert.equal(notified, 1);
  assert.deepEqual(zones.hovered(), { trackId: "quick", stepId: "backlog" });
  zones.hover(null);
  assert.equal(notified, 2);
  assert.equal(zones.hovered(), null);
});
