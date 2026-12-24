import { test } from "node:test"
import assert from "node:assert/strict"
import {
  applyCounterMutation,
  boundedStringify,
  capDeltaAppend,
  capMessageInfo,
  capMessageWithParts,
  capPart,
  displaySliceToolOutput,
  estimatePartWireBytes,
  estimateWindowWireBytes,
  infoRetainedChars,
  infoRetainedNodes,
  partRetainedChars,
  partRetainedNodes,
  recomputeCounter,
  sliceRetained,
  stubPart,
  utf8ByteLength,
  windowRetainedChars,
  windowRetainedNodes,
  type RetentionCounter,
} from "./part-caps.ts"
import type { Message, Part } from "./sdk.ts"

// #331 byte-bound design §6 A2/A4/A6: caps, walkers, stubs, counter.

const Ki = 1024
const Mi = 1024 * 1024

const textPart = (id: string, text: string): Part => ({ id, messageID: "m1", type: "text", text })
const toolPart = (id: string, input: unknown, output?: unknown): Part => ({
  id,
  messageID: "m1",
  type: "tool",
  tool: "bash",
  callID: `c-${id}`,
  state: { status: "completed", input, output },
})
const info = (id: string): Message => ({ id, sessionID: "s1", role: "assistant", time: { created: 1 } })

test("A4: capPart field caps — text 192/64, reasoning 96/32, tool output 128/128", () => {
  const t = capPart(textPart("p1", "a".repeat(300 * Ki)))
  assert.equal(t.text!.length, 256 * Ki)
  assert.equal(t.truncated?.headChars, 192 * Ki)
  assert.equal(t.truncated?.originalBytes, 300 * Ki)

  const r = capPart({ id: "p2", messageID: "m1", type: "reasoning", text: "b".repeat(200 * Ki) })
  assert.equal(r.text!.length, 128 * Ki)
  assert.equal(r.truncated?.headChars, 96 * Ki)

  const tool = capPart(toolPart("p3", {}, "c".repeat(300 * Ki)))
  assert.equal((tool.state!.output as string).length, 256 * Ki)
  assert.equal(tool.truncated?.headChars, 128 * Ki)
})

test("A4: under-cap parts pass through without a truncated marker", () => {
  const p = capPart(textPart("p1", "short"))
  assert.equal(p.text, "short")
  assert.equal(p.truncated, undefined)
})

test("A4: tool input strings 128 Ki head-only; input total 256 Ki stub-largest-first", () => {
  const p = capPart(toolPart("p1", { a: "x".repeat(200 * Ki), b: "y".repeat(200 * Ki) }))
  const input = p.state!.input as Record<string, string>
  assert.equal(input.a.length + input.b.length, 256 * Ki)
  assert.equal(p.truncated?.inputTruncated, true)
  // Largest-first: equal sizes reduce deterministically, total exact.
  assert.ok(input.a.length <= 128 * Ki && input.b.length <= 128 * Ki)
})

test("A4: deep unknown-field strings capped at 8 Ki; identity strings exact", () => {
  const p = capPart({
    id: "p1",
    messageID: "m1",
    type: "tool",
    tool: "bash",
    state: { status: "completed", title: "t".repeat(20 * Ki), output: { nested: { deep: "d".repeat(20 * Ki) } } },
  } as Part)
  assert.equal(p.state!.title!.length, 8 * Ki)
  assert.equal(((p.state!.output as any).nested.deep as string).length, 8 * Ki)
  assert.equal(p.id, "p1")
})

test("A2 (Rev8): node-hostile input — 19,000 numbers shape to <=2,000 nodes, input dropped first", () => {
  const input = Array.from({ length: 19_000 }, () => 7)
  const p = capPart(toolPart("p1", input, "important output"))
  assert.ok(partRetainedNodes(p) <= 2000, `nodes ${partRetainedNodes(p)}`)
  assert.equal(p.truncated?.inputTruncated, true)
  assert.ok((p.truncated?.droppedNodes ?? 0) > 0)
  assert.ok((p.truncated?.originalBytes ?? 0) > 0)
  // Primary output intact; identity intact.
  assert.equal(p.state!.output, "important output")
  assert.equal(p.state!.status, "completed")
})

test("A2 (Rev9): long-key walker fixture — key chars counted", () => {
  const input: Record<string, number> = {}
  for (let i = 0; i < 500; i++) input[`key-${i}-${"k".repeat(390)}`] = i
  const p = capPart(toolPart("p1", input))
  // Independent recompute over the shaped graph, keys included.
  let expected = 0
  const walk = (v: unknown): void => {
    if (typeof v === "string") expected += v.length
    else if (v && typeof v === "object") {
      if (Array.isArray(v)) v.forEach(walk)
      else Object.entries(v).forEach(([k, val]) => { expected += k.length; walk(val) })
    }
  }
  walk(p)
  assert.equal(partRetainedChars(p), expected)
  assert.ok(partRetainedChars(p) > 190 * Ki, "key chars dominate the count")
})

test("A2 (Stage 4 F1): depth-40 hostile input — deep subtree dropped, walkers exact", () => {
  // 40-deep nesting wrapping 2 Mi chars: with a depth-32-blind walker
  // this counted a few hundred chars and every budget stayed blind.
  let deep: unknown = { s: "x".repeat(2 * Mi), t: "y".repeat(64 * Ki) }
  for (let i = 0; i < 40; i++) deep = { a: deep }
  const raw = toolPart("p1", deep)
  // Wire estimates (v1 fallback refusal inputs) are exact at any depth.
  assert.ok(estimatePartWireBytes(raw) >= 2 * Mi, `estimate ${estimatePartWireBytes(raw)}`)
  assert.ok(estimateWindowWireBytes([info("m1")], { m1: [raw] }) >= 2 * Mi)
  const p = capPart(raw)
  assert.ok(partRetainedChars(p) <= 512 * Ki, `chars ${partRetainedChars(p)}`)
  assert.ok(partRetainedNodes(p) <= 2000, `nodes ${partRetainedNodes(p)}`)
  assert.equal(p.truncated?.inputTruncated, true)
  assert.ok((p.truncated?.droppedNodes ?? 0) > 0)
  assert.ok((p.truncated?.originalBytes ?? 0) >= 2 * Mi, `originalBytes ${p.truncated?.originalBytes}`)
  // No deep string survives in the retained graph.
  assert.ok(!JSON.stringify(p).includes("x".repeat(1024)))
  // Independent exact recompute (iterative, no depth cutoff) == walker.
  let expectedChars = 0
  let expectedNodes = 0
  const stack: unknown[] = [p]
  while (stack.length > 0) {
    const v = stack.pop()
    expectedNodes++
    if (typeof v === "string") expectedChars += v.length
    else if (v && typeof v === "object") {
      if (Array.isArray(v)) stack.push(...v)
      else
        for (const [k, val] of Object.entries(v)) {
          expectedNodes++
          expectedChars += k.length
          stack.push(val)
        }
    }
  }
  assert.equal(partRetainedChars(p), expectedChars)
  assert.equal(partRetainedNodes(p), expectedNodes)
})

test("A2/A6 (Stage 4 F1): __proto__ input keys stay own counted keys", () => {
  // String-valued __proto__: plain assignment would swallow the key.
  const input = JSON.parse(`{"__proto__":"${"x".repeat(200 * Ki)}","safe":"y"}`) as Record<string, unknown>
  const p = capPart(toolPart("p1", input))
  const cappedInput = p.state!.input as Record<string, unknown>
  assert.equal(Object.prototype.hasOwnProperty.call(cappedInput, "__proto__"), true)
  assert.equal(Object.getPrototypeOf(cappedInput), Object.prototype)
  // Counted: the capped 128 Ki value + key chars are in the totals,
  // and the input-total cap still binds.
  assert.ok(partRetainedChars(p) >= 128 * Ki, `chars ${partRetainedChars(p)}`)
  assert.ok(partRetainedChars(p) <= 512 * Ki, `chars ${partRetainedChars(p)}`)
  // Object-valued __proto__: plain assignment would replace the
  // prototype and hide the whole subtree from the walkers.
  const input2 = JSON.parse(`{"__proto__":{"polluted":"${"z".repeat(20 * Ki)}"}}`) as Record<string, unknown>
  const p2 = capPart(toolPart("p2", input2))
  const cappedInput2 = p2.state!.input as Record<string, unknown>
  assert.equal(Object.prototype.hasOwnProperty.call(cappedInput2, "__proto__"), true)
  assert.equal(Object.getPrototypeOf(cappedInput2), Object.prototype)
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.ok(partRetainedChars(p2) >= 20 * Ki, `chars ${partRetainedChars(p2)}`)
  // A6: counter == recompute over a window carrying both parts.
  const counter = recomputeCounter([info("m1")], { m1: [p, p2] })
  assert.equal(counter.chars, infoRetainedChars(info("m1")) + partRetainedChars(p) + partRetainedChars(p2))
  assert.equal(counter.nodes, infoRetainedNodes(info("m1")) + partRetainedNodes(p) + partRetainedNodes(p2))
})

test("A4: per-message 512 Ki via stub-largest-first; parts cap 256 + dropped count", () => {
  const parts = Array.from({ length: 300 }, (_, i) => textPart(`p${i}`, "z".repeat(10 * Ki)))
  const capped = capMessageWithParts(info("m1"), parts)
  assert.equal(capped.parts.length, 256)
  assert.equal(capped.droppedPartCount, 44)
  const total = capped.parts.reduce((a, p) => a + partRetainedChars(p), 0) + infoRetainedChars(capped.info)
  assert.ok(total <= 512 * Ki, `total ${total}`)
  assert.ok(capped.parts.some((p) => p.truncated?.stub))
})

test("A4 (Rev8): per-message node cap stubs node-heaviest first", () => {
  const dense = () => toolPart(`d${Math.random()}`, Array.from({ length: 1500 }, () => 1))
  const parts = Array.from({ length: 20 }, () => dense())
  const capped = capMessageWithParts(info("m1"), parts)
  const nodes = capped.parts.reduce((a, p) => a + partRetainedNodes(p), 0) + infoRetainedNodes(capped.info)
  assert.ok(nodes <= 20_000, `nodes ${nodes}`)
})

test("A4: info caps — error 8 Ki, cosmetic 1 Ki, all strings counted; node cap 200", () => {
  const big: Message = {
    ...info("m1"),
    agent: "a".repeat(5000),
    error: { message: "e".repeat(20 * Ki) },
    model: { providerID: "p".repeat(5000), modelID: "m" },
  }
  const capped = capMessageInfo(big)
  assert.equal(capped.error!.message.length, 8 * Ki)
  assert.equal(capped.agent!.length, 1 * Ki)
  assert.equal(capped.model!.providerID.length, 1 * Ki)
  assert.equal(capped.id, "m1")

  const hostile = { ...info("m2"), extra: { deep: Array.from({ length: 500 }, (_, i) => ({ [`k${i}`]: i })) } } as Message
  const trimmed = capMessageInfo(hostile)
  assert.ok(infoRetainedNodes(trimmed) <= 200)
  assert.equal(trimmed.id, "m2")
  assert.equal((trimmed as any).extra, undefined)
})

test("A4 (Rev9): hostile-time maximal stub stays <=40 nodes, time/error rebuilt", () => {
  const hostile = {
    id: "p1",
    sessionID: "s1",
    messageID: "m1",
    type: "tool",
    tool: "bash",
    callID: "c1",
    time: { start: 1, end: 2, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}`, { nested: i }])) },
    state: {
      status: "error",
      title: "title",
      error: { message: "boom", extra: "drop me", deep: { a: 1 } },
      time: { start: 1, end: 2, junk: [1, 2, 3] },
      input: { command: "ls" },
      output: "out",
    },
  } as unknown as Part
  const stub = stubPart(hostile, 256)
  assert.ok(partRetainedNodes(stub) <= 40, `stub nodes ${partRetainedNodes(stub)}`)
  assert.deepEqual(stub.time, { start: 1, end: 2 })
  assert.deepEqual(stub.state!.error, { message: "boom" })
  assert.equal(stub.state!.status, "error")
  assert.equal(stub.truncated?.stub, true)
})

test("A4: stub tiers 256/64/16/0 incl. filename truncation", () => {
  const p = textPart("p1", "h".repeat(1000))
  assert.equal(stubPart(p, 256).text!.length, 256)
  assert.equal(stubPart(p, 64).text!.length, 64)
  assert.equal(stubPart(p, 16).text!.length, 16)
  assert.equal(stubPart(p, 0).text, "")
  const f: Part = { id: "f1", messageID: "m1", type: "file", mime: "image/png", url: "data:x", filename: "n".repeat(300) }
  assert.equal(stubPart(f, 64).filename!.length, 64)
  assert.equal(stubPart(f, 0).url, "")
})

test("A4: file payload truncated -> placeholder with 0 payload", () => {
  const f: Part = { id: "f1", messageID: "m1", type: "file", mime: "image/png", url: "data:image/png;base64," + "A".repeat(3 * Mi), filename: "big.png" }
  const capped = capPart(f)
  assert.equal(capped.url, "")
  assert.equal(capped.filename, "big.png")
  assert.ok(capped.truncated)
  const viaFlag = capPart({ ...f, url: "data:image/png;base64,AAA" }, { trunc: { originalBytes: 12 * Mi, filePlaceholder: true } })
  assert.equal(viaFlag.url, "")
  assert.equal(viaFlag.truncated?.originalBytes, 12 * Mi)
})

test("A4: capDeltaAppend rolling tail + overflow + netDelta", () => {
  const cap = { head: 10, tail: 5 }
  let r = capDeltaAppend("", "0123456789", cap)
  assert.equal(r.next, "0123456789")
  assert.equal(r.truncated, false)
  r = capDeltaAppend(r.next, "ABCDEFGHIJ", cap)
  assert.equal(r.next, "0123456789FGHIJ")
  assert.equal(r.headChars, 10)
  assert.equal(r.netDelta, 5)
  r = capDeltaAppend(r.next, "xyz", cap, r.headChars)
  assert.equal(r.next, "0123456789IJxyz")
  assert.equal(r.netDelta, 0)
  assert.equal(r.appendedChars, 3)
})

test("A4/A5: boundedStringify caps — 5,000-key input -> <=256 Ki + marker", () => {
  const big: Record<string, unknown> = {}
  for (let i = 0; i < 5000; i++) big[`key${i}`] = "v".repeat(100)
  const out = boundedStringify(big)
  assert.ok(out.length <= 256 * Ki, `len ${out.length}`)
  assert.ok(out.includes("more properties") || out.includes("[truncated]"))
  const deep = boundedStringify({ a: { b: { c: { d: { e: { f: { g: "deep" } } } } } } })
  assert.ok(deep.includes("…"))
  const longStr = boundedStringify("s".repeat(10 * Ki))
  assert.ok(longStr.length < 5 * Ki)
})

test("A5: displaySliceToolOutput head+marker+tail past 64 Ki", () => {
  const out = "H".repeat(40 * Ki) + "M".repeat(40 * Ki) + "T".repeat(40 * Ki)
  const sliced = displaySliceToolOutput(out, "[marker]")
  assert.ok(sliced.startsWith("H".repeat(100)))
  assert.ok(sliced.includes("[marker]"))
  assert.ok(sliced.endsWith("T".repeat(100)))
  assert.equal(displaySliceToolOutput("small", "[m]"), "small")
})

test("sliceRetained slices tokenizer head/tail to field caps", () => {
  const value = "h".repeat(192 * Ki) + "t".repeat(128 * Ki)
  const meta = { originalChars: 500 * Ki, originalBytes: 500 * Ki, headChars: 192 * Ki, tailChars: 128 * Ki }
  const sliced = sliceRetained(value, meta, 128 * Ki, 128 * Ki)
  assert.equal(sliced.length, 256 * Ki)
  assert.equal(sliced.slice(0, 10), "h".repeat(10))
  assert.equal(sliced.slice(-10), "t".repeat(10))
})

test("utf8ByteLength exactness", () => {
  assert.equal(utf8ByteLength("abc"), 3)
  assert.equal(utf8ByteLength("é"), 2)
  assert.equal(utf8ByteLength("漢"), 3)
  assert.equal(utf8ByteLength("𝄞"), 4)
  assert.equal(utf8ByteLength("\uD83D"), 3)
})

test("A6: counter mutations — delta field creation charges key chars + 2 nodes", () => {
  let c: RetentionCounter = { chars: 100, parts: 1, nodes: 10 }
  c = applyCounterMutation(c, { kind: "delta", netDelta: 5, createdField: false, fieldLength: 4 })
  assert.deepEqual(c, { chars: 105, parts: 1, nodes: 10 })
  c = applyCounterMutation(c, { kind: "delta", netDelta: 5, createdField: true, fieldLength: 4 })
  assert.deepEqual(c, { chars: 114, parts: 1, nodes: 12 })
})

test("A6: counter == recompute over a scripted mutation sequence", () => {
  const messages: Message[] = []
  const parts: Record<string, Part[]> = {}
  let counter: RetentionCounter = { chars: 0, parts: 0, nodes: 0 }
  const check = () => assert.deepEqual(counter, recomputeCounter(messages, parts))

  // temp-add
  const temp = { ...info("temp-1"), role: "user" as const }
  const tempParts = [textPart("tp1", "hello")]
  tempParts[0].messageID = "temp-1"
  messages.push(temp)
  parts["temp-1"] = tempParts
  counter = applyCounterMutation(counter, {
    kind: "temp-add",
    chars: infoRetainedChars(temp) + tempParts.reduce((a, p) => a + partRetainedChars(p), 0),
    parts: 1,
    nodes: infoRetainedNodes(temp) + tempParts.reduce((a, p) => a + partRetainedNodes(p), 0),
  })
  check()

  // temp-resolve
  const real = { ...info("m1"), role: "user" as const }
  messages[0] = real
  delete parts["temp-1"]
  counter = applyCounterMutation(counter, {
    kind: "temp-resolve",
    tempChars: infoRetainedChars(temp) + tempParts.reduce((a, p) => a + partRetainedChars(p), 0),
    tempParts: 1,
    tempNodes: infoRetainedNodes(temp) + tempParts.reduce((a, p) => a + partRetainedNodes(p), 0),
    newInfoChars: infoRetainedChars(real),
    newInfoNodes: infoRetainedNodes(real),
  })
  check()

  // part-add (node-heavy, capped at yield)
  const heavy = capPart(toolPart("hp", Array.from({ length: 19_000 }, () => 7)))
  heavy.messageID = "m1"
  parts["m1"] = [heavy]
  counter = applyCounterMutation(counter, { kind: "part-add", chars: partRetainedChars(heavy), nodes: partRetainedNodes(heavy) })
  check()

  // info-replace with growing error
  const grown: Message = { ...real, error: { message: "e".repeat(8 * Ki) } }
  messages[0] = grown
  counter = applyCounterMutation(counter, {
    kind: "info-replace",
    oldInfoChars: infoRetainedChars(real),
    newInfoChars: infoRetainedChars(grown),
    oldInfoNodes: infoRetainedNodes(real),
    newInfoNodes: infoRetainedNodes(grown),
  })
  check()

  // message-removed
  const removedChars = infoRetainedChars(grown) + partRetainedChars(heavy)
  const removedNodes = infoRetainedNodes(grown) + partRetainedNodes(heavy)
  messages.length = 0
  delete parts["m1"]
  counter = applyCounterMutation(counter, { kind: "message-removed", chars: removedChars, parts: 1, nodes: removedNodes })
  check()
  assert.deepEqual(counter, { chars: 0, parts: 0, nodes: 0 })
})

test("window walkers count info + parts, chars and nodes", () => {
  const messages = [info("m1")]
  const parts = { m1: [textPart("p1", "abc")] }
  assert.equal(windowRetainedChars(messages, parts), infoRetainedChars(messages[0]) + partRetainedChars(parts.m1[0]))
  assert.equal(windowRetainedNodes(messages, parts), infoRetainedNodes(messages[0]) + partRetainedNodes(parts.m1[0]))
})
