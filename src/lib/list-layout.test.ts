import { test } from "node:test"
import assert from "node:assert/strict"
import { loadOlderDistTrigger, isOldestRowViewable, edgeIntentNext } from "./list-layout.ts"

// #331 Stage 3: distance-based load-older trigger (hp5/hp7b chain stall).
// Viewport 1000px, offset 5000px (reader has scrolled toward older).
test("loadOlderDistTrigger: within 2.5 viewports of the end always triggers", () => {
  assert.equal(loadOlderDistTrigger(0, 1000, 0, 5000), true)
  assert.equal(loadOlderDistTrigger(2499, 1000, 0, 5000), true)
  assert.equal(loadOlderDistTrigger(2500, 1000, 0, 5000), false)
})

test("loadOlderDistTrigger: parked reader within 8 viewports triggers (lost trailing scroll event)", () => {
  assert.equal(loadOlderDistTrigger(5000, 1000, 1, 5000), false)
  assert.equal(loadOlderDistTrigger(5000, 1000, 2, 5000), true)
  assert.equal(loadOlderDistTrigger(7999, 1000, 5, 5000), true)
  assert.equal(loadOlderDistTrigger(8000, 1000, 5, 5000), false)
})

test("loadOlderDistTrigger: reader parked mid-transcript never triggers", () => {
  assert.equal(loadOlderDistTrigger(50000, 1000, 100, 5000), false)
})

test("loadOlderDistTrigger: invalid metrics never trigger", () => {
  assert.equal(loadOlderDistTrigger(0, 0, 10, 5000), false)
  assert.equal(loadOlderDistTrigger(-1, 1000, 10, 5000), false)
})

test("loadOlderDistTrigger: no prefetch at rest at newest (offset 0)", () => {
  assert.equal(loadOlderDistTrigger(100, 1000, 5, 0), false)
  assert.equal(loadOlderDistTrigger(0, 1000, 5, 0), false)
  assert.equal(loadOlderDistTrigger(100, 1000, 0, 1), true)
})

test("isOldestRowViewable: oldest data index viewable means reader at older edge", () => {
  assert.equal(isOldestRowViewable([0, 1, 2], 1500), false)
  assert.equal(isOldestRowViewable([1495, 1496, 1499], 1500), true)
  assert.equal(isOldestRowViewable([], 1500), false)
  assert.equal(isOldestRowViewable([0], 0), false)
  assert.equal(isOldestRowViewable([0], 1), true)
})

// #331 Stage 3 round 6: edge intent holds across prepends (hp7b).
// Viewport 355px; intent engaged at offset 100000.
test("edgeIntentNext: engagement sets intent", () => {
  assert.equal(edgeIntentNext(false, true, 100000, 100000, 355, true), true)
})
test("edgeIntentNext: holds while traversing toward older after a prepend", () => {
  assert.equal(edgeIntentNext(true, false, 130000, 100000, 355, true), true)
})
test("edgeIntentNext: holds inside the 2-viewport deadband", () => {
  assert.equal(edgeIntentNext(true, false, 99500, 100000, 355, true), true)
})
test("edgeIntentNext: clears when the reader scrolls back toward newer", () => {
  assert.equal(edgeIntentNext(true, false, 99000, 100000, 355, true), false)
})
test("edgeIntentNext: never engages without a trigger", () => {
  assert.equal(edgeIntentNext(false, false, 100000, 100000, 355, true), false)
})
test("edgeIntentNext: clears when no older pages remain", () => {
  assert.equal(edgeIntentNext(true, true, 100000, 100000, 355, false), false)
})
