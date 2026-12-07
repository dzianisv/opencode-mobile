import { test } from "node:test"
import assert from "node:assert/strict"
import { loadOlderDistTrigger } from "./list-layout.ts"

// #331 parked-edge load-older recovery (hp5/hp7b chain stall): the
// trigger is evaluated from live metrics on a timer, independent of
// scroll-event engagement history.

test("loadOlderDistTrigger: within 1.5 viewports of the end always triggers", () => {
  assert.equal(loadOlderDistTrigger(0, 1000, 0), true)
  assert.equal(loadOlderDistTrigger(1499, 1000, 0), true)
  assert.equal(loadOlderDistTrigger(1500, 1000, 0), false)
})

test("loadOlderDistTrigger: parked reader within 8 viewports triggers (lost trailing scroll event)", () => {
  assert.equal(loadOlderDistTrigger(5000, 1000, 1), false)
  assert.equal(loadOlderDistTrigger(5000, 1000, 2), true)
  assert.equal(loadOlderDistTrigger(7999, 1000, 5), true)
  assert.equal(loadOlderDistTrigger(8000, 1000, 5), false)
})

test("loadOlderDistTrigger: reader parked mid-transcript never triggers", () => {
  assert.equal(loadOlderDistTrigger(50000, 1000, 100), false)
})

test("loadOlderDistTrigger: invalid metrics never trigger", () => {
  assert.equal(loadOlderDistTrigger(0, 0, 10), false)
  assert.equal(loadOlderDistTrigger(-1, 1000, 10), false)
})
