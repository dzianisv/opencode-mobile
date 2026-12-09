import { test } from "node:test"
import assert from "node:assert/strict"
import { COMPOSER_MAX_LENGTH, extractPromptFromParts, isRevertTooLarge } from "./prompt-from-parts.ts"
import type { Part } from "./sdk.ts"

test("extractPromptFromParts: joins multiple text parts with newlines", () => {
  const parts: Part[] = [
    { id: "p1", messageID: "m1", type: "text", text: "hello" },
    { id: "p2", messageID: "m1", type: "text", text: "world" },
  ]
  assert.deepEqual(extractPromptFromParts(parts), { text: "hello\nworld", files: [] })
})

test("extractPromptFromParts: collects file parts separately from text", () => {
  const filePart: Part = { id: "p2", messageID: "m1", type: "file", mime: "image/jpeg", url: "data:..." }
  const parts: Part[] = [{ id: "p1", messageID: "m1", type: "text", text: "check this" }, filePart]
  assert.deepEqual(extractPromptFromParts(parts), { text: "check this", files: [filePart] })
})

test("extractPromptFromParts: ignores non-text/file parts (tool, reasoning)", () => {
  const parts: Part[] = [
    { id: "p1", messageID: "m1", type: "reasoning", text: "thinking..." },
    { id: "p2", messageID: "m1", type: "tool", tool: "bash" },
    { id: "p3", messageID: "m1", type: "text", text: "final answer" },
  ]
  assert.deepEqual(extractPromptFromParts(parts), { text: "final answer", files: [] })
})

test("extractPromptFromParts: handles undefined/empty input", () => {
  assert.deepEqual(extractPromptFromParts(undefined), { text: "", files: [] })
  assert.deepEqual(extractPromptFromParts([]), { text: "", files: [] })
})

// --- revert prefill guard (#331 §2.6) ---

test("isRevertTooLarge: composer cap boundary", () => {
  assert.equal(COMPOSER_MAX_LENGTH, 10000)
  assert.equal(isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "x".repeat(10000) }]), false)
  assert.equal(isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "x".repeat(10001) }]), true)
  assert.equal(isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "x".repeat(50 * 1024) }]), true)
  // Joined across parts counts too.
  assert.equal(
    isRevertTooLarge([
      { id: "a", messageID: "m", type: "text", text: "x".repeat(6000) },
      { id: "b", messageID: "m", type: "text", text: "y".repeat(6000) },
    ]),
    true,
  )
  // Separators count (#331 Stage 4 F7): two 5,000-char parts extract
  // to 10,001 chars — over the composer cap — so the guard must trip.
  const two5000: Part[] = [
    { id: "a", messageID: "m", type: "text", text: "x".repeat(5000) },
    { id: "b", messageID: "m", type: "text", text: "y".repeat(5000) },
  ]
  assert.equal(extractPromptFromParts(two5000).text.length, 10001)
  assert.equal(isRevertTooLarge(two5000), true)
  // 4,999 + separator + 5,000 = exactly 10,000: fits.
  assert.equal(
    isRevertTooLarge([
      { id: "a", messageID: "m", type: "text", text: "x".repeat(4999) },
      { id: "b", messageID: "m", type: "text", text: "y".repeat(5000) },
    ]),
    false,
  )
  // Empty text parts add no separator (extract filters them out).
  assert.equal(
    isRevertTooLarge([
      { id: "a", messageID: "m", type: "text", text: "x".repeat(10000) },
      { id: "b", messageID: "m", type: "text", text: "" },
    ]),
    false,
  )
})

test("isRevertTooLarge: truncated, stubbed, placeholder, and dropped parts", () => {
  assert.equal(
    isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "head", truncated: { originalBytes: 99999, headChars: 4 } }]),
    true,
  )
  assert.equal(
    isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "prev", truncated: { originalBytes: 99999, stub: true } }]),
    true,
  )
  assert.equal(
    isRevertTooLarge([{ id: "f", messageID: "m", type: "file", filename: "big.png", truncated: { originalBytes: 9999999 } }]),
    true,
  )
  assert.equal(isRevertTooLarge([{ id: "f", messageID: "m", type: "file", filename: "big.png" }]), true)
  // 300-part message: 256 kept + 44 dropped (R1) — prefill must skip.
  assert.equal(isRevertTooLarge([{ id: "p", messageID: "m", type: "text", text: "hi" }], 44), true)
  assert.equal(
    isRevertTooLarge([
      { id: "p", messageID: "m", type: "text", text: "hi" },
      { id: "f", messageID: "m", type: "file", mime: "image/png", url: "data:image/png;base64,AAA" },
    ]),
    false,
  )
})
