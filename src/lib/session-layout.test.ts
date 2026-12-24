import { test } from "node:test"
import assert from "node:assert/strict"
import {
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  QUESTION_BODY_SCROLL_PROPS,
  composerMaxHeight,
  estimateMessageRowHeightPx,
} from "./session-layout.ts"
import { buildLayoutTable } from "./list-layout.ts"
import type { Message, Part } from "./sdk.ts"

test("composer keeps its established cap while the Android IME is hidden", () => {
  assert.equal(composerMaxHeight("android", 768, null, 39), COMPOSER_MAX_HEIGHT)
  assert.equal(composerMaxHeight("ios", 768, 377, 39), COMPOSER_MAX_HEIGHT)
})

test("composer keeps multiple lines visible on compact Android IME geometry", () => {
  assert.equal(composerMaxHeight("android", 768, 377, 39), COMPOSER_MIN_HEIGHT)
  assert.equal(composerMaxHeight("android", 480, 250, 24), COMPOSER_MIN_HEIGHT)
})

test("composer preserves multiple draft lines at Android accessibility text scaling", () => {
  assert.equal(composerMaxHeight("android", 768, 377, 39, 1.5), COMPOSER_MIN_HEIGHT)
  assert.equal(composerMaxHeight("android", 768, 377, 39, 2), 100)
})

test("composer responds to keyboard resize without exceeding the established cap", () => {
  assert.equal(composerMaxHeight("android", 900, 700, 24), COMPOSER_MAX_HEIGHT)
  assert.equal(composerMaxHeight("android", 700, 380, 24), 106)
})

test("question body uses the only vertical overflow owner and retains navigation taps", () => {
  assert.deepEqual(QUESTION_BODY_SCROLL_PROPS, {
    keyboardShouldPersistTaps: "handled",
    nestedScrollEnabled: true,
    showsVerticalScrollIndicator: true,
  })
})

const msg = (over: Partial<Message> = {}): Message => ({
  id: "m1",
  sessionID: "s1",
  role: "assistant",
  time: { created: 1 },
  ...over,
})
const part = (over: Partial<Part>): Part => ({ id: "p1", messageID: "m1", type: "text", ...over })

test("row height estimate: a capped huge text part estimates thousands of px, not the constant fallback", () => {
  const huge = estimateMessageRowHeightPx(msg(), [
    part({ text: "x".repeat(2_000_000), truncated: { originalBytes: 30_000_000, headChars: 1_000_000 } }),
  ])
  assert.ok(huge > 4000, `huge text row must estimate tall, got ${huge}`)
  const small = estimateMessageRowHeightPx(msg(), [part({ text: "hello" })])
  assert.ok(small < 200, `small text row must estimate short, got ${small}`)
})

test("row height estimate: collapsed tool/reasoning/stub parts stay short", () => {
  const tool = estimateMessageRowHeightPx(msg(), [
    part({ type: "tool", tool: "bash", state: { status: "completed", output: "y".repeat(1_000_000) } }),
  ])
  assert.ok(tool < 250, `collapsed tool card must estimate short, got ${tool}`)
  const stub = estimateMessageRowHeightPx(msg(), [
    part({ type: "tool", truncated: { originalBytes: 9_000_000, stub: true } }),
  ])
  assert.ok(stub < 250, `stub row must estimate short, got ${stub}`)
})

test("layout table: per-row estimate seeds unmeasured rows, measured height wins", () => {
  const estimates = new Map([["a", 5000]])
  const table = buildLayoutTable(["a", "b"], new Map(), 0, 120, estimates)
  assert.equal(table.lengths[0], 5000)
  assert.equal(table.lengths[1], 120)
  const measured = buildLayoutTable(["a", "b"], new Map([["a", 300]]), 0, 120, estimates)
  assert.equal(measured.lengths[0], 300)
})
