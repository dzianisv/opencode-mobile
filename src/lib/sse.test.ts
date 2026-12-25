import { test } from "node:test"
import assert from "node:assert/strict"
import { SSEParser, SSE_MAX_BUFFER_CHARS, createOversizeResync } from "./sse.ts"

// The opencode live chat is driven by this SSE stream. The hard cases are framing:
// events that arrive split across network reads must not be dropped or corrupted.

test("parses a single complete data frame in one chunk", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push('data: {"x":1}\n').payloads, ['{"x":1}'])
})

test("parses multiple frames in one chunk in order", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push("data: a\ndata: b\ndata: c\n").payloads, ["a", "b", "c"])
})

test("holds a partial trailing line until the next chunk completes it", () => {
  const p = new SSEParser()
  // First read ends mid-frame (no trailing newline yet).
  assert.deepEqual(p.push('data: {"hello":').payloads, [])
  // Second read delivers the rest plus the terminating newline.
  assert.deepEqual(p.push('"world"}\n').payloads, ['{"hello":"world"}'])
})

test("reassembles a frame split across three reads", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push("dat").payloads, [])
  assert.deepEqual(p.push("a: par").payloads, [])
  assert.deepEqual(p.push("tial\n").payloads, ["partial"])
})

test("filters the [DONE] sentinel", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push("data: [DONE]\n").payloads, [])
  assert.deepEqual(p.push("data: real\ndata: [DONE]\n").payloads, ["real"])
})

test("ignores empty data payloads and non-data lines", () => {
  const p = new SSEParser()
  // keepalive comment, an event: line, a blank line, and an empty data payload
  assert.deepEqual(p.push(": keepalive\nevent: ping\n\ndata: \ndata: x\n").payloads, ["x"])
})

test("a frame held across chunks is emitted exactly once", () => {
  const p = new SSEParser()
  const first = p.push("data: one\ndata: tw")
  const second = p.push("o\ndata: three\n")
  assert.deepEqual(first.payloads, ["one"])
  assert.deepEqual(second.payloads, ["two", "three"])
})

test("blank chunk yields nothing and preserves the held buffer", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push("data: held").payloads, [])
  assert.deepEqual(p.push("").payloads, [])
  assert.deepEqual(p.push("\n").payloads, ["held"])
})

test("data payload preserves internal colons and spaces (only the 'data: ' prefix is stripped)", () => {
  const p = new SSEParser()
  assert.deepEqual(p.push('data: {"url":"http://x:1"}\n').payloads, ['{"url":"http://x:1"}'])
})

// --- #331 byte-bound: parser buffer cap + oversize sentinel (A6) ---

test("A6: parser drops a >4 Mi-char data line, reports oversizeDropped, recovers at next event", () => {
  const p = new SSEParser()
  const big = "data: " + "x".repeat(SSE_MAX_BUFFER_CHARS + 10) + "\n\n"
  const dropped = p.push(big)
  assert.deepEqual(dropped.payloads, [])
  assert.equal(dropped.oversizeDropped, true)
  const next = p.push('data: {"ok":1}\n')
  assert.deepEqual(next.payloads, ['{"ok":1}'])
  assert.equal(next.oversizeDropped, false)
})

test("A6: incomplete-line buffer past 4 Mi chars drops without waiting for the newline", () => {
  const p = new SSEParser()
  const r = p.push("data: " + "y".repeat(SSE_MAX_BUFFER_CHARS + 1))
  assert.equal(r.oversizeDropped, true)
  assert.deepEqual(r.payloads, [])
  // Rest of the dropped event is discarded until the blank line.
  const mid = p.push("more\ndata: swallowed\n\n")
  assert.deepEqual(mid.payloads, [])
  const after = p.push('data: {"after":true}\n')
  assert.deepEqual(after.payloads, ['{"after":true}'])
})

test("A6: a payload exactly at the cap is delivered", () => {
  const p = new SSEParser()
  const payload = "z".repeat(SSE_MAX_BUFFER_CHARS)
  const r = p.push("data: " + payload + "\n")
  assert.equal(r.oversizeDropped, false)
  assert.equal(r.payloads[0].length, SSE_MAX_BUFFER_CHARS)
})

test("A6: pushBytes discards oversize frames at byte level and recovers at the blank line", () => {
  const p = new SSEParser()
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const decode = (b: Uint8Array) => dec.decode(b, { stream: true })
  const big = enc.encode("data: " + "x".repeat(SSE_MAX_BUFFER_CHARS + 100) + "\n\n")
  let dropped = false
  for (let off = 0; off < big.length; off += 256 * 1024) {
    const r = p.pushBytes(big.subarray(off, off + 256 * 1024), decode)
    dropped = dropped || r.oversizeDropped
    assert.deepEqual(r.payloads, [])
  }
  assert.equal(dropped, true)
  assert.equal(p.discardingOversize, false)
  const next = p.pushBytes(enc.encode('data: {"ok":1}\n'), decode)
  assert.deepEqual(next.payloads, ['{"ok":1}'])
  // Multibyte content across the discard boundary: \n bytes inside
  // UTF-8 sequences must not fake a line boundary (0x0A never appears
  // inside a multibyte sequence, and the scan proves it).
  const p2 = new SSEParser()
  const frame = enc.encode("data: " + "漢".repeat(SSE_MAX_BUFFER_CHARS + 1) + "\n\ndata: {\"after\":true}\n")
  const payloads: string[] = []
  for (let off = 0; off < frame.length; off += 100 * 1024) {
    payloads.push(...p2.pushBytes(frame.subarray(off, off + 100 * 1024), decode).payloads)
  }
  assert.deepEqual(payloads, ['{"after":true}'])
})

test("A6: oversize resync runs the full set and coalesces drops during a run", async () => {
  const calls: string[] = []
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const resync = createOversizeResync({
    resyncBusySessions: async () => { calls.push("busy"); await gate },
    refreshAllPending: async () => { calls.push("pending") },
    refreshCurrentSession: async () => { calls.push("refresh") },
  })
  resync()
  resync() // drop during the run -> exactly one re-run
  resync()
  await new Promise((r) => setTimeout(r, 10))
  release()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls.filter((c) => c === "busy").length, 2)
  assert.deepEqual(calls.filter((c) => c === "pending").length, 2)
  assert.deepEqual(calls.filter((c) => c === "refresh").length, 2)
})

// --- #331 reconciliation amendment: stream-end partial line + XHR bound ---

test("A6: hasUnterminatedLine reports a held partial data line at stream end", () => {
  const p = new SSEParser()
  assert.equal(p.hasUnterminatedLine, false)
  p.push('data: {"x":')
  assert.equal(p.hasUnterminatedLine, true)
  p.push("1}\n")
  assert.equal(p.hasUnterminatedLine, false)
})

test("A6: hasUnterminatedLine ignores a lone trailing CR (CRLF split across chunks)", () => {
  const p = new SSEParser()
  p.push('data: {"x":1}\r')
  assert.equal(p.hasUnterminatedLine, true)
  const q = new SSEParser()
  q.push('data: {"x":1}\n\r')
  assert.equal(q.hasUnterminatedLine, false)
})

test("A6: hasUnterminatedLine is false while discarding (drop already reported)", () => {
  const p = new SSEParser()
  const r = p.push(`data: ${"x".repeat(SSE_MAX_BUFFER_CHARS + 100)}`)
  assert.equal(r.oversizeDropped, true)
  assert.equal(p.discardingOversize, true)
  assert.equal(p.hasUnterminatedLine, false)
})

