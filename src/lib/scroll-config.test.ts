import { test } from "node:test"
import assert from "node:assert/strict"
import { wideTextSelection } from "./scroll-config.ts"
import { boundForDisplay, chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_LINES, MAX_TEXT_CHARS } from "./text-bounds.ts"

// wideTextSelection is the single place CodeBlock and DiffView decide whether
// their text is inline-selectable. See src/lib/scroll-config.ts for the gesture
// history behind the decision; wide-content-wrap.regression.test.ts is what proves
// both components actually call this helper rather than keeping a private copy.

test("android gets no inline selection in wide content", () => {
  assert.deepEqual(wideTextSelection("android"), { selectable: false })
})

test("ios keeps inline selection (no gesture conflict there)", () => {
  assert.deepEqual(wideTextSelection("ios"), { selectable: true })
})

test("every other platform falls back to non-selectable", () => {
  for (const platform of ["web", "windows", "macos", "unknown"]) {
    assert.deepEqual(wideTextSelection(platform), { selectable: false }, platform)
  }
})

test("the decision is only about selection", () => {
  // Wrapping replaced horizontal scrolling, so there is no scroll knob left to
  // freeze. `scrollEnabled` in this shape is what made the reverted 0.5.6 attempt
  // trade one bug for a worse one; it must not come back.
  assert.deepEqual(Object.keys(wideTextSelection("android")), ["selectable"])
  assert.deepEqual(Object.keys(wideTextSelection("ios")), ["selectable"])
})

// --- text-bounds (issue #335): the per-Text measure bound every chat surface
// shares. chunkText must be lossless (split rendering may never drop
// content — issue #21) and every chunk must fit the cap (the ANR bound).

test("chunkText is lossless and bounded on large fixtures", () => {
  const fixtures: Array<[string, string]> = [
    ["empty", ""],
    ["short", "hello world"],
    ["exactly at cap", "x".repeat(MAX_TEXT_CHARS)],
    ["long prose", "alpha bravo charlie delta echo foxtrot ".repeat(1500)],
    ["single 100k token (minified/base64 shape)", "A".repeat(100_000)],
    ["whitespace-heavy", "word ".repeat(5000) + "  \n\n  " + "tail ".repeat(5000)],
    ["newlines", Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n")],
    ["surrogate pairs", "😀".repeat(5000)],
  ]
  for (const [name, input] of fixtures) {
    const chunks = chunkText(input)
    assert.equal(chunks.join(""), input, `${name}: chunks must concatenate to the input exactly`)
    for (const chunk of chunks) {
      assert.ok(chunk.length <= MAX_TEXT_CHARS, `${name}: chunk of ${chunk.length} chars exceeds MAX_TEXT_CHARS`)
    }
    if (input.length > MAX_TEXT_CHARS) {
      assert.ok(chunks.length > 1, `${name}: input over the cap must split`)
    }
  }
})

test("chunkText splits at whitespace near the boundary when possible", () => {
  const input = "word ".repeat(2000)
  const chunks = chunkText(input)
  // Every chunk except the last ends at a whitespace boundary, so no word
  // is cut in half when whitespace is available near the cap.
  for (const chunk of chunks.slice(0, -1)) {
    assert.ok(/\s$/.test(chunk), `chunk must end on whitespace, got tail ${JSON.stringify(chunk.slice(-10))}`)
  }
})

test("chunkText hard-splits a token longer than the cap without splitting surrogate pairs", () => {
  const input = "😀".repeat(5000)
  const chunks = chunkText(input)
  assert.equal(chunks.join(""), input)
  for (const chunk of chunks) {
    // A chunk that starts or ends mid-pair would contain a lone surrogate.
    assert.ok(!/^[\udc00-\udfff]/.test(chunk), "chunk must not start with a lone low surrogate")
    assert.ok(!/[\ud800-\udbff]$/.test(chunk), "chunk must not end with a lone high surrogate")
  }
})

test("chunkText honors a custom cap and documents the empty-string case", () => {
  assert.deepEqual(chunkText(""), [""], "empty input is one empty chunk (blank-line rule)")
  const chunks = chunkText("abcdefghij", 3)
  assert.equal(chunks.join(""), "abcdefghij")
  assert.ok(chunks.every((c) => c.length <= 3))
})

test("boundForDisplay caps numberOfLines inputs without touching short text", () => {
  assert.equal(boundForDisplay("short"), "short")
  const long = "y".repeat(50_000)
  const bounded = boundForDisplay(long)
  assert.ok(bounded.length <= MAX_TEXT_CHARS * 4, "default bound is 4 chunks")
  assert.equal(bounded, long.slice(0, bounded.length), "bounding is a prefix cap, never a rewrite")
  assert.equal(boundForDisplay(long, 100).length, 100)
  const emoji = boundForDisplay("😀".repeat(100), 51)
  assert.ok(!/[\ud800-\udbff]$/.test(emoji), "bounding must not split a surrogate pair")
})

test("bound constants keep initial mounts small", () => {
  // The initial window is what mounts before any expand tap; it must stay
  // orders of magnitude below the multi-thousand-line content in #335.
  assert.equal(MAX_TEXT_CHARS, 2000)
  assert.equal(MAX_INITIAL_LINES, 100)
  assert.equal(MAX_INITIAL_CHUNKS, 5)
  assert.ok(MAX_INITIAL_CHUNKS * MAX_TEXT_CHARS <= 10_000, "initial prose window is at most ~10k chars")
})
