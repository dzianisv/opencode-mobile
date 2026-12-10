import assert from "node:assert/strict"
import test from "node:test"

import { hasSelectableContent, messagePartsToSelectableText } from "./message-text.ts"

import type { Part } from "./sdk.ts"

test("flattens text, reasoning and tool parts in order", () => {
  const parts: Part[] = [
    { id: "t1", messageID: "m1", type: "text", text: "Working on it." },
    { id: "r1", messageID: "m1", type: "reasoning", text: "Need to read the file first." },
    {
      id: "tool1",
      messageID: "m1",
      type: "tool",
      tool: "read",
      callID: "call_1",
      state: { status: "completed", input: { path: "a.ts" }, output: "file contents" },
    },
    { id: "t2", messageID: "m1", type: "text", text: "Done." },
  ]

  const text = messagePartsToSelectableText(parts)
  assert.equal(
    text,
    [
      "Working on it.",
      "Thinking:\nNeed to read the file first.",
      'Tool: read\nInput:\n{\n  "path": "a.ts"\n}\nResult:\nfile contents',
      "Done.",
    ].join("\n\n"),
  )
})

test("tool errors render as Error blocks", () => {
  const parts: Part[] = [
    {
      id: "tool1",
      messageID: "m1",
      type: "tool",
      tool: "bash",
      state: { status: "error", input: { command: "exit 1" }, error: { message: "exit code 1" } },
    },
  ]

  const text = messagePartsToSelectableText(parts)
  assert.equal(text, "Tool: bash\nInput:\n{\n  \"command\": \"exit 1\"\n}\nError:\nexit code 1")
})

test("custom labels are used (i18n)", () => {
  const parts: Part[] = [{ id: "r1", messageID: "m1", type: "reasoning", text: "hmm" }]
  const text = messagePartsToSelectableText(parts, {
    thinking: "思考过程",
    tool: "工具",
    input: "输入",
    result: "结果",
    error: "错误",
    file: "文件",
    truncated: (size) => `已截断 ${size}`,
    stub: (size) => `未加载 ${size}`,
    fileTooLarge: (size) => `太大 ${size}`,
    partsDropped: (count) => `丢弃 ${count}`,
    sheetTruncated: "已截断",
  })
  assert.equal(text, "思考过程:\nhmm")
})

test("empty and non-content parts produce empty text", () => {
  const parts: Part[] = [
    { id: "s1", messageID: "m1", type: "step-start" },
    { id: "t1", messageID: "m1", type: "text", text: "" },
  ]
  assert.equal(messagePartsToSelectableText(parts), "")
  assert.equal(hasSelectableContent(parts), false)
})

test("hasSelectableContent detects reasoning-only and tool-only messages", () => {
  assert.equal(hasSelectableContent([{ id: "r", messageID: "m", type: "reasoning", text: "x" }]), true)
  assert.equal(hasSelectableContent([{ id: "t", messageID: "m", type: "tool", tool: "read" }]), true)
  assert.equal(hasSelectableContent([{ id: "f", messageID: "m", type: "file", filename: "shot.png" }]), true)
})

// --- byte-bound sheet rendering (#331 §3) ---

test("truncated text renders head + marker + tail", () => {
  const parts: Part[] = [
    {
      id: "t1",
      messageID: "m1",
      type: "text",
      text: "HEADTAIL",
      truncated: { originalBytes: 5 * 1024 * 1024, headChars: 4 },
    },
  ]
  const text = messagePartsToSelectableText(parts)
  assert.equal(text, "HEAD\nTruncated — original 5.0 MiB. The middle of this content was not loaded.\nTAIL")
})

test("stub renders preview + stub marker and counts as selectable", () => {
  const parts: Part[] = [
    { id: "t1", messageID: "m1", type: "text", text: "preview", truncated: { originalBytes: 2048, stub: true } },
  ]
  const text = messagePartsToSelectableText(parts)
  assert.equal(text, "preview\nNot loaded — original 2 KiB. Load the message to see the full content.")
  assert.equal(hasSelectableContent(parts), true)
  assert.equal(hasSelectableContent([{ id: "t2", messageID: "m1", type: "text", text: "", truncated: { originalBytes: 9, stub: true } }]), true)
})

test("file placeholder renders a too-large line", () => {
  const parts: Part[] = [
    { id: "f1", messageID: "m1", type: "file", filename: "big.png", truncated: { originalBytes: 9 * 1024 * 1024 } },
  ]
  assert.equal(messagePartsToSelectableText(parts), "File: big.png — File too large to show (9.0 MiB)")
})

test("dropped parts append a count line", () => {
  const parts: Part[] = [{ id: "t1", messageID: "m1", type: "text", text: "hi" }]
  assert.equal(messagePartsToSelectableText(parts, undefined, 44), "hi\n\n44 parts of this message were not loaded.")
})

test("sheet slices at 256 Ki with a final marker", () => {
  const parts: Part[] = [{ id: "t1", messageID: "m1", type: "text", text: "x".repeat(300 * 1024) }]
  const text = messagePartsToSelectableText(parts)
  assert.equal(text.length, 256 * 1024 + 1 + "Truncated — the rest of this message was not loaded.".length)
  assert.ok(text.endsWith("Truncated — the rest of this message was not loaded."))
})

test("tool values render through bounded stringify", () => {
  const big: Record<string, string> = {}
  for (let i = 0; i < 500; i++) big[`k${i}`] = "y".repeat(5000)
  const parts: Part[] = [
    { id: "tool1", messageID: "m1", type: "tool", tool: "bash", state: { status: "completed", input: big, output: "ok" } },
  ]
  const text = messagePartsToSelectableText(parts)
  assert.ok(text.length <= 256 * 1024 + 200, `sheet text ${text.length} exceeds bound`)
  assert.ok(!text.includes("y".repeat(5000)), "per-string cap not applied")
})
