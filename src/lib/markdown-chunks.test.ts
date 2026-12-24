import { test } from "node:test"
import assert from "node:assert/strict"
import { splitMarkdownChunks, MARKDOWN_CHUNK_MAX } from "./markdown-chunks.ts"

// #331 byte-bound design §6 A5: fence-aware chunking corpus.

const Ki = 1024

function assertChunksBounded(chunks: string[]) {
  for (const c of chunks) assert.ok(c.length <= MARKDOWN_CHUNK_MAX, `chunk ${c.length} > ${MARKDOWN_CHUNK_MAX}`)
}

/** Code content across chunks: strip fence lines, keep code lines in order. */
function codeContent(chunks: string[]): string {
  const out: string[] = []
  for (const chunk of chunks) {
    let fence: { char: string; len: number } | null = null
    for (const line of chunk.split("\n")) {
      const m = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/)
      if (!fence && m && !(m[2][0] === "`" && m[3].includes("`"))) {
        fence = { char: m[2][0], len: m[2].length }
        continue
      }
      if (fence && m && m[2][0] === fence.char && m[2].length >= fence.len && m[3].trim() === "") {
        fence = null
        continue
      }
      if (fence) out.push(line)
    }
  }
  return out.join("\n")
}

test("A5: short text is one chunk; empty text is none", () => {
  assert.deepEqual(splitMarkdownChunks("hello\n\nworld"), ["hello\n\nworld"])
  assert.deepEqual(splitMarkdownChunks(""), [])
})

test("A5: blank-line preference splits past 64 Ki outside fences", () => {
  const para = "word ".repeat(200) + "\n\n"
  const text = para.repeat(200) // ~200 Ki
  const chunks = splitMarkdownChunks(text)
  assert.ok(chunks.length >= 2)
  assertChunksBounded(chunks)
  assert.equal(chunks.join(""), text)
})

test("A5: single >128 Ki line hard-splits, chunks bounded, content preserved", () => {
  const text = "x".repeat(300 * Ki)
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.equal(chunks.join(""), text)
})

test("A5: >128 Ki fence with no blank lines — hard-split close/reopen preserves code", () => {
  const code = "c".repeat(200 * Ki)
  const text = "```js\n" + code + "\n```\n"
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.ok(chunks.length >= 2)
  // Every chunk renders its segment as code: starts/ends with fences.
  for (const c of chunks) {
    assert.ok(c.startsWith("```js"), "chunk reopens with marker+language")
    assert.ok(c.trimEnd().endsWith("```"), "chunk closes its fence")
  }
  assert.equal(codeContent(chunks).replace(/\n/g, ""), code)
})

test("A5: >128 Ki fence with line breaks but no blank lines — line-boundary reopen", () => {
  const line = "const x = 1;\n"
  const code = line.repeat(12000) // ~156 Ki
  const text = "~~~ts\n" + code + "~~~\n"
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.ok(chunks.length >= 2)
  for (const c of chunks) assert.ok(c.startsWith("~~~ts"))
  assert.equal(codeContent(chunks), code.replace(/\n$/, ""))
})

test("A5: four-backtick fence closes only on >=4 backticks", () => {
  const inner = "```\nnot a close\n```\n"
  const text = "````md\n" + inner.repeat(4000) + "````\n"
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.equal(codeContent(chunks), inner.repeat(4000).replace(/\n$/, ""))
})

test("A5: indented fence (<=3 spaces) is tracked", () => {
  const code = "y".repeat(150 * Ki)
  const text = "  ```py\n" + code + "\n  ```\n"
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.equal(codeContent(chunks).replace(/\n/g, ""), code)
})

test("A5: unclosed fence is closed for rendering in the final chunk", () => {
  const text = "intro\n\n```\ncode without end"
  const chunks = splitMarkdownChunks(text)
  assert.equal(chunks.length, 1)
  assert.ok(chunks[0].trimEnd().endsWith("```"))
})

test("A5 (Stage 4 F2): long fence info line at 32 Ki cap — chunks bounded, linear progress", () => {
  const cap = 32 * Ki
  const code = "c".repeat(200 * Ki)
  const text = "```" + "i".repeat(40 * Ki) + "\n" + code + "\n```\n"
  const chunks = splitMarkdownChunks(text, cap)
  for (const c of chunks) assert.ok(c.length <= cap, `chunk ${c.length} > ${cap}`)
  // Linear: ~200 Ki of code at 32 Ki per chunk, not one chunk per char.
  assert.ok(chunks.length <= 12, `chunks ${chunks.length}`)
  // Every chunk reopens with a bounded fence line.
  for (const c of chunks) assert.ok(c.split("\n")[0].length <= 512, "reopen line bounded")
  assert.equal(codeContent(chunks).replace(/\n/g, ""), code)
})

test("A5 (Stage 4 F2): marker run longer than the cap — chunks bounded", () => {
  const cap = 32 * Ki
  const marker = "`".repeat(40 * Ki)
  const code = "line();\n".repeat(8000) // 64 Ki
  const text = marker + "js\n" + code + marker + "\n"
  const chunks = splitMarkdownChunks(text, cap)
  for (const c of chunks) assert.ok(c.length <= cap, `chunk ${c.length} > ${cap}`)
  assert.ok(chunks.length <= 10, `chunks ${chunks.length}`)
  assert.equal(codeContent(chunks), code.replace(/\n$/, ""))
})

test("A5: mixed prose + fence + prose round-trips code content", () => {
  const prose = ("Paragraph text here. ".repeat(400) + "\n\n").repeat(10)
  const code = "line();\n".repeat(20000)
  const text = prose + "```js\n" + code + "```\n\n" + prose
  const chunks = splitMarkdownChunks(text)
  assertChunksBounded(chunks)
  assert.equal(codeContent(chunks), code.replace(/\n$/, ""))
})
