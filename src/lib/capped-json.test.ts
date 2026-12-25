import { test } from "node:test"
import assert from "node:assert/strict"
import {
  CappedParseError,
  parseCappedStream,
  parseCappedString,
  type CappedParseOptions,
  type TruncationIndex,
} from "./capped-json.ts"

// #331 byte-bound design §6 A1/A2 (+ Revision 8/9 fixtures): tokenizer
// differential vs JSON.parse, per-budget cap mechanics, envelope discard,
// structural exactness, target reservation.

const Ki = 1024
const Mi = 1024 * 1024

async function streamParse(text: string, chunkSize: number, opts: CappedParseOptions = {}) {
  const bytes = new TextEncoder().encode(text)
  async function* gen() {
    for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.slice(i, i + chunkSize)
  }
  return parseCappedStream(gen(), opts)
}

function expectKind(kind: string, fn: () => unknown) {
  assert.throws(fn, (err: unknown) => err instanceof CappedParseError && err.kind === kind)
}

const corpus: Array<[string, string]> = [
  ["nested", '{"a":{"b":[1,2,{"c":"d"}]},"e":[[[]]],"f":{}}'],
  ["escapes", '{"s":"a\\"b\\\\c\\/d\\b\\f\\n\\r\\t\\u0041\\u00e9"}'],
  ["surrogates", '{"s":"\\uD83D\\uDE00\\uD83D x \\uDE00"}'],
  ["numbers", '{"a":-0,"b":1e10,"c":1.5e-7,"d":0,"e":123456789,"f":-2.5E+3}'],
  ["empty containers", '{"a":[],"b":{},"c":""}'],
  ["unicode", '{"s":"héllo wörld ☃ 𝄞"}'],
  ["proto keys", '{"__proto__":{"polluted":true},"constructor":1}'],
  ["duplicate keys", '{"a":1,"a":2,"b":{"x":1,"x":2}}'],
  ["literals", '{"t":true,"f":false,"n":null}'],
  ["whitespace", '  \r\n\t { "a" : [ 1 , 2 ] } \n '],
  ["deep", '{"a":'.repeat(40) + "1" + "}".repeat(40)],
  ["top array", '[1,"two",{"three":3},[4],null]'],
  ["top string", '"hello"'],
  ["top number", "-12.5e2"],
]

test("A1: capped parse deep-equals JSON.parse under caps, all chunk sizes", async () => {
  for (const [name, text] of corpus) {
    const expected = JSON.parse(text)
    assert.deepEqual(parseCappedString(text).value, expected, `string ${name}`)
    for (const size of [1, 7, 1024, 64 * Ki]) {
      const got = await streamParse(text, size)
      assert.deepEqual(got.value, expected, `stream ${name} chunk ${size}`)
    }
  }
})

test("A1: __proto__ is an own property, prototype untouched", () => {
  const value = parseCappedString('{"__proto__":{"polluted":true}}').value as Record<string, unknown>
  assert.equal(Object.getPrototypeOf(value), Object.prototype)
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, "__proto__")?.value, { polluted: true })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test("A1: BOM-prefixed input parses like BOM-less", () => {
  assert.deepEqual(parseCappedString("\uFEFF{\"a\":1}").value, { a: 1 })
})

test("A1: malformed inputs error like JSON.parse", () => {
  const bad = ["", "{", '{"a":}', '{"a":1,}', "[1,]", "{a:1}", '"unterminated', '{"a":01}', '{"a":1} x', "tru", '{"a":"\\x"}', '{"a":"\x01"}', '{"a":1.}', '{"a":1e}', "nulL", '{"a" 1}', "[1 2]"]
  for (const text of bad) {
    assert.throws(() => JSON.parse(text), undefined, `JSON.parse should reject ${JSON.stringify(text)}`)
    expectKind("malformed", () => parseCappedString(text))
  }
})

test("A1: originalBytes exactness for astral / escapes / lone surrogates", () => {
  const big = "𝄞".repeat(200 * Ki) // 2 code units, 4 bytes each
  const r = parseCappedString(JSON.stringify({ s: big }))
  const meta = r.truncations.get(JSON.stringify(["s"]))!
  assert.equal(meta.originalChars, 400 * Ki)
  assert.equal(meta.originalBytes, 800 * Ki)
  assert.equal(meta.headChars, 192 * Ki)
  assert.equal(meta.tailChars, 128 * Ki)

  const esc = parseCappedString(`{"s":"${"\\u00e9".repeat(400 * Ki)}"}`)
  const m2 = esc.truncations.get(JSON.stringify(["s"]))!
  assert.equal(m2.originalChars, 400 * Ki)
  assert.equal(m2.originalBytes, 800 * Ki) // é = 2 bytes

  const lone = parseCappedString(`{"s":"${"\\uD83D".repeat(400 * Ki)}"}`)
  const m3 = lone.truncations.get(JSON.stringify(["s"]))!
  assert.equal(m3.originalChars, 400 * Ki)
  assert.equal(m3.originalBytes, 1200 * Ki) // lone surrogate -> U+FFFD 3 bytes
})

test("A2: 100 Mi-char string field -> exact head/tail, chunk-invariant, <2s", async () => {
  const text = JSON.stringify({ s: "x".repeat(100 * Mi) })
  const t0 = Date.now()
  const r = parseCappedString(text)
  const dt = Date.now() - t0
  const meta = r.truncations.get(JSON.stringify(["s"]))!
  assert.equal(meta.originalChars, 100 * Mi)
  assert.equal(meta.originalBytes, 100 * Mi)
  assert.equal(meta.headChars, 192 * Ki)
  assert.equal(meta.tailChars, 128 * Ki)
  assert.equal((r.value as { s: string }).s.length, 320 * Ki)
  assert.ok(dt < 2000, `tokenize took ${dt}ms`)
  const streamed = await streamParse(text, 64 * Ki)
  assert.deepEqual(streamed.truncations.get(JSON.stringify(["s"])), meta)
})

test("A2: escape-dense and CJK fields tokenize in linear time with exact bytes", () => {
  // Scaling assertion instead of an absolute wall-clock bound: under
  // parallel test load an absolute <2s flakes on shared CI cores, while
  // the property that matters (no quadratic rescans) is scale-invariant.
  // 4x input must cost well under 16x time (quadratic); linear is ~4x.
  const timed = (text: string) => {
    const t0 = Date.now()
    const r = parseCappedString(text)
    return { r, ms: Date.now() - t0 }
  }
  timed(`{"s":"${"\\n".repeat(64 * Ki)}"}`) // JIT warm-up
  const escSmall = timed(`{"s":"${"\\n".repeat(2.5 * Mi)}"}`)
  const escText = `{"s":"${"\\n".repeat(10 * Mi)}"}`
  const escBig = timed(escText)
  assert.ok(escBig.ms < escSmall.ms * 8 + 500, `escape-dense scaled ${escSmall.ms}ms -> ${escBig.ms}ms (quadratic?)`)
  assert.ok(escBig.ms < 10000, `escape-dense took ${escBig.ms}ms`)
  const r1 = escBig.r
  assert.equal(r1.truncations.get(JSON.stringify(["s"]))!.originalChars, 10 * Mi)
  assert.equal(r1.truncations.get(JSON.stringify(["s"]))!.originalBytes, 10 * Mi)

  timed(JSON.stringify({ s: "漢".repeat(64 * Ki) }))
  const cjkSmall = timed(JSON.stringify({ s: "漢".repeat(7.5 * Mi) }))
  const cjk = JSON.stringify({ s: "漢".repeat(30 * Mi) })
  const cjkBig = timed(cjk)
  assert.ok(cjkBig.ms < cjkSmall.ms * 8 + 500, `CJK scaled ${cjkSmall.ms}ms -> ${cjkBig.ms}ms (quadratic?)`)
  assert.ok(cjkBig.ms < 10000, `CJK took ${cjkBig.ms}ms`)
  const r2 = cjkBig.r
  const m = r2.truncations.get(JSON.stringify(["s"]))!
  assert.equal(m.originalChars, 30 * Mi)
  assert.equal(m.originalBytes, 90 * Mi)
})

test("A2: data-key string is 2 Mi head-only", () => {
  const r = parseCappedString(JSON.stringify({ data: "A".repeat(3 * Mi) }))
  const meta = r.truncations.get(JSON.stringify(["data"]))!
  assert.equal(meta.headChars, 2 * Mi)
  assert.equal(meta.tailChars, 0)
  assert.equal((r.value as { data: string }).data.length, 2 * Mi)
})

test("A2: key >1 Ki -> key-too-long; depth >512 -> depth", () => {
  expectKind("key-too-long", () => parseCappedString(JSON.stringify({ ["k".repeat(1025)]: 1 })))
  expectKind("depth", () => parseCappedString("[".repeat(600) + "]".repeat(600)))
})

test("A2: row content fixture — 50x100Ki strings retain exactly 2 Mi, structural exact", () => {
  const row: Record<string, unknown> = { id: "msg-1", type: "assistant" }
  for (let i = 0; i < 50; i++) row[`c${i}`] = "y".repeat(100 * Ki)
  const rows: Array<{ row: unknown; trunc: TruncationIndex }> = []
  parseCappedString(JSON.stringify([row]), {
    onMessageRow: (r, t) => rows.push({ row: r, trunc: t }),
  })
  assert.equal(rows.length, 1)
  const got = rows[0].row as Record<string, unknown>
  assert.equal(got.id, "msg-1")
  assert.equal(got.type, "assistant")
  let retained = 0
  for (let i = 0; i < 50; i++) retained += (got[`c${i}`] as string).length
  assert.equal(retained, 2 * Mi)
  // Past-budget strings retain 0 with counting meta present.
  assert.equal((got.c49 as string).length, 0)
  assert.equal(rows[0].trunc.get(JSON.stringify(["c49"]))!.originalChars, 100 * Ki)
})

test("A1/A2: structural exactness past content exhaustion; >1 Ki structural errors", () => {
  const row = { filler: "z".repeat(3 * Mi), id: "exact-id", next: "cursor-1" }
  const rows: unknown[] = []
  parseCappedString(JSON.stringify({ data: [row], cursor: { next: "cur-9" } }), {
    onMessageRow: (r) => rows.push(r),
  })
  assert.equal((rows[0] as Record<string, unknown>).id, "exact-id")
  assert.equal((rows[0] as Record<string, unknown>).next, "cursor-1")

  expectKind("structural-too-long", () => parseCappedString(JSON.stringify({ id: "i".repeat(1025) })))
  // Free-form key past the content budget: 7 window-filling strings exhaust
  // the 2 Mi budget, then a further key cannot retain 0 honestly.
  const input: Record<string, unknown> = {}
  for (let i = 0; i < 7; i++) input[`f${i}`] = "q".repeat(400 * Ki)
  input["k".repeat(100)] = 1
  expectKind("row-budget", () => parseCappedString(JSON.stringify({ input })))
})

test("A2: structural fixture — 600 parts with 1 Ki ids -> structural-budget", () => {
  const parts = Array.from({ length: 600 }, (_, i) => ({ id: `${i}`.padEnd(1024, "i"), type: "text", text: "x" }))
  expectKind("structural-budget", () =>
    parseCappedString(JSON.stringify([{ id: "m1", parts }]), { onMessageRow: () => {} }),
  )
})

test("A2: node fixture — 20,000-number input array -> node-budget, no partial graph", () => {
  const row = { id: "m1", parts: [{ id: "p1", type: "tool", state: { input: Array.from({ length: 20_000 }, () => 7) } }] }
  let delivered = 0
  expectKind("node-budget", () =>
    parseCappedString(JSON.stringify([row]), { onMessageRow: () => delivered++ }),
  )
  assert.equal(delivered, 0)
})

test("A2: number saturation exact vs JSON.parse", () => {
  const cases: Array<[string, number]> = [
    ["0." + "0".repeat(200) + "1", 1e-201],
    ["1e999", Infinity],
    ["1e-999", 0],
    ["1e+" + "0".repeat(200) + "5", 100000],
    ["-0", -0],
    ["0." + "0".repeat(300), 0],
    ["123456789".repeat(30), JSON.parse("123456789".repeat(30))],
    ["9".repeat(200) + "e-100", JSON.parse("9".repeat(200) + "e-100")],
    ["0." + "0".repeat(150) + "25", JSON.parse("0." + "0".repeat(150) + "25")],
  ]
  for (const [literal, expected] of cases) {
    const got = (parseCappedString(`{"n":${literal}}`).value as { n: number }).n
    assert.ok(Object.is(got, expected), `${literal.slice(0, 30)}... got ${got} want ${expected}`)
  }
})

test("A1: row-streaming delivery order + envelope cursor exact (v1 + v2)", () => {
  const seen: string[] = []
  const v1 = parseCappedString(JSON.stringify([{ id: "a" }, { id: "b" }, { id: "c" }]), {
    onMessageRow: (r) => seen.push((r as { id: string }).id),
  })
  assert.deepEqual(seen, ["a", "b", "c"])
  assert.equal(v1.rowCount, 3)

  const seen2: string[] = []
  const v2 = parseCappedString(JSON.stringify({ data: [{ id: "x" }], cursor: { next: "n1" }, junk: [1, 2] }), {
    onMessageRow: (r) => seen2.push((r as { id: string }).id),
  })
  assert.deepEqual(seen2, ["x"])
  assert.deepEqual(v2.value, { cursor: { next: "n1" } })
})

test("A1 (Rev8): envelope padding discarded; cursor padding bounded; duplicate data malformed", () => {
  const junk = "j".repeat(320 * Ki)
  const envelope: Record<string, unknown> = { data: [{ id: "m1", type: "user", text: "hi" }], cursor: { next: "cur-1" } }
  for (let i = 0; i < 40; i++) envelope[`junk${i}`] = { deep: [junk, { more: junk }] }
  const rows: unknown[] = []
  const r = parseCappedString(JSON.stringify(envelope), { onMessageRow: (row) => rows.push(row) })
  assert.equal(rows.length, 1)
  assert.deepEqual(r.value, { cursor: { next: "cur-1" } })
  assert.ok(r.bytesRead > 10 * Mi)

  const padded = parseCappedString(
    JSON.stringify({ data: [], cursor: { next: "n", pad: "p".repeat(3 * Mi) } }),
    { onMessageRow: () => {} },
  )
  const cursor = (padded.value as { cursor: { next: string; pad: string } }).cursor
  assert.equal(cursor.next, "n")
  assert.ok(cursor.pad.length <= 64 * Ki, `pad retained ${cursor.pad.length}`)

  expectKind("malformed", () => parseCappedString('{"data":[],"data":[]}', { onMessageRow: () => {} }))
  expectKind("malformed", () => parseCappedString('{"cursor":{},"cursor":{}}', { onMessageRow: () => {} }))
})

test("A1 (Rev8/9): linkage exactness past exhaustion; label structural", () => {
  const payload = {
    type: "session.text.delta",
    data: { filler: "f".repeat(3 * Mi), assistantMessageID: "am-1", inboxID: "ib-1", field: "text" },
  }
  const r = parseCappedString(JSON.stringify(payload))
  const data = (r.value as { data: Record<string, unknown> }).data
  assert.equal(data.assistantMessageID, "am-1")
  assert.equal(data.inboxID, "ib-1")
  assert.equal(data.field, "text")

  expectKind("structural-too-long", () =>
    parseCappedString(JSON.stringify({ data: { assistantMessageID: "a".repeat(1025) } })),
  )

  // v1 question labels: content exhaustion before options must not touch labels.
  const q = {
    type: "question.asked",
    properties: {
      id: "q1",
      sessionID: "s1",
      questions: [{ question: "w".repeat(3 * Mi), header: "h", options: [{ label: "Yes please", description: "d" }, { label: "No thanks", description: "d2" }] }],
    },
  }
  const qr = parseCappedString(JSON.stringify(q))
  const opts = (qr.value as any).properties.questions[0].options
  assert.equal(opts[0].label, "Yes please")
  assert.equal(opts[1].label, "No thanks")

  expectKind("structural-too-long", () =>
    parseCappedString(JSON.stringify({ properties: { questions: [{ options: [{ label: "L".repeat(1025) }] }] } })),
  )

  // patterns elements inherit structural class.
  const perm = parseCappedString(JSON.stringify({ properties: { filler: "f".repeat(3 * Mi), patterns: ["git *", "rm *"] } }))
  assert.deepEqual((perm.value as any).properties.patterns, ["git *", "rm *"])
  expectKind("structural-too-long", () =>
    parseCappedString(JSON.stringify({ properties: { patterns: ["p".repeat(1025)] } })),
  )
})

test("A2: target reservation — last-row target primary fully retained despite full page", () => {
  const fillerRow = (i: number) => ({ id: `f${i}`, type: "assistant", content: [{ type: "text", text: "f".repeat(900 * Ki) }] })
  const targetRow = {
    id: "target-msg",
    type: "assistant",
    content: [
      { type: "text", text: "other ".repeat(1000) },
      { type: "tool", id: "call-1", name: "bash", state: { status: "completed", content: [{ type: "text", text: "T".repeat(4 * Mi) }] } },
    ],
  }
  const rows: Array<{ row: any; trunc: TruncationIndex }> = []
  parseCappedString(JSON.stringify({ data: [fillerRow(1), fillerRow(2), fillerRow(3), targetRow], cursor: { next: null } }), {
    onMessageRow: (row, trunc) => rows.push({ row, trunc }),
    target: { messageID: "target-msg", partID: "target-msg-tool-call-1", headChars: 3 * Mi, tailChars: 1 * Mi },
  })
  const t = rows[3]
  const primary = t.row.content[1].state.content[0].text as string
  assert.equal(primary.length, 4 * Mi)
  assert.equal(t.trunc.get(JSON.stringify(["content", 1, "state", "content", 0, "text"])), undefined)
})

test("A2 (Rev8): two-block target — joined 4 Mi whole; joined 6 Mi head 3 + tail 1", () => {
  const mk = (a: number, b: number) => ({
    id: "tm",
    type: "assistant",
    content: [{ type: "tool", id: "c1", name: "bash", state: { status: "completed", content: [{ type: "text", text: "A".repeat(a) }, { type: "text", text: "B".repeat(b) }] } }],
  })
  const opts: CappedParseOptions = {
    onMessageRow: () => {},
    target: { messageID: "tm", partID: "tm-tool-c1", headChars: 3 * Mi, tailChars: 1 * Mi },
  }
  const rows1: any[] = []
  parseCappedString(JSON.stringify([mk(2 * Mi, 2 * Mi)]), { ...opts, onMessageRow: (r) => rows1.push(r) })
  const blocks1 = rows1[0].content[0].state.content
  assert.equal(blocks1[0].text.length + blocks1[1].text.length, 4 * Mi)

  const rows2: Array<{ row: any; trunc: TruncationIndex }> = []
  parseCappedString(JSON.stringify([mk(3 * Mi, 3 * Mi)]), { ...opts, onMessageRow: (row, trunc) => rows2.push({ row, trunc }) })
  const blocks2 = rows2[0].row.content[0].state.content
  const joined = blocks2[0].text.length + blocks2[1].text.length
  assert.equal(joined, 4 * Mi)
  assert.equal(blocks2[0].text.length, 3 * Mi) // joined head entirely in block A
  assert.equal(blocks2[1].text.length, 1 * Mi) // joined tail entirely in block B
  const meta = rows2[0].trunc.get(JSON.stringify(["content", 0, "state", "content", 1, "text"]))!
  assert.equal(meta.originalChars, 3 * Mi)
  assert.equal(meta.headChars, 0)
  assert.equal(meta.tailChars, 1 * Mi)
})

test("A2 (Rev8): partial engagement — 2 Mi non-target content before target id", () => {
  const row = {
    content: [
      { type: "text", text: "n".repeat(2 * Mi) },
      { type: "tool", id: "c9", name: "bash", state: { status: "completed", content: [{ type: "text", text: "P".repeat(4 * Mi) }] } },
    ],
    id: "late-id",
    type: "assistant",
  }
  const rows: any[] = []
  parseCappedString(JSON.stringify([row]), {
    onMessageRow: (r) => rows.push(r),
    target: { messageID: "late-id", partID: "late-id-tool-c9", headChars: 3 * Mi, tailChars: 1 * Mi },
  })
  // Primary tokenized before engagement: normal windows (320 Ki retained) —
  // the miss case; retention identical to pre-tap shaping.
  assert.equal(rows[0].content[1].state.content[0].text.length, 320 * Ki)
})

test("A2: target miss case — id after primary keeps normal retention", () => {
  const row = { parts: [{ id: "p1", type: "text", text: "m".repeat(1 * Mi) }], info: { id: "tm2", sessionID: "s", role: "assistant" } }
  const rows: any[] = []
  parseCappedString(JSON.stringify([row]), {
    onMessageRow: (r) => rows.push(r),
    target: { messageID: "tm2", partID: "p1", headChars: 3 * Mi, tailChars: 1 * Mi },
  })
  assert.equal(rows[0].parts[0].text.length, 320 * Ki)
})

test("duplicate keys: cumulative budget accounting, meta follows last occurrence", () => {
  const text = `{"s":"${"a".repeat(400 * Ki)}","s":"short"}`
  const r = parseCappedString(text)
  assert.equal((r.value as { s: string }).s, "short")
  assert.equal(r.truncations.get(JSON.stringify(["s"])), undefined)
  // First occurrence charged 320 Ki; a following 2 Mi-window payload string
  // retains only the remaining budget.
  const text2 = `{"s":"${"a".repeat(400 * Ki)}","data":"${"b".repeat(3 * Mi)}"}`
  const r2 = parseCappedString(text2)
  const tMeta = r2.truncations.get(JSON.stringify(["data"]))!
  assert.equal(tMeta.headChars + tMeta.tailChars, 2 * Mi - 320 * Ki)
})

test("A2: batched string feeding is exact across the 64 Ki batch boundary (escapes + surrogate split)", async () => {
  // Tool-output shape: a \n escape every ~50 chars, with an astral
  // character positioned so its surrogate pair straddles the batch
  // flush boundary (decoded offset 65535/65536). Batched feeding
  // must produce byte-identical retention and originalBytes to the
  // unbatched segment stream.
  const unit = "x".repeat(49) + "\n" // 50 decoded chars
  const body = unit.repeat(1310) + "x".repeat(35) + "𝄞" + unit.repeat(6000)
  const escUnit = "x".repeat(49) + "\\n"
  const text = `{"s":"${escUnit.repeat(1310)}${"x".repeat(35)}\\uD834\\uDD1E${escUnit.repeat(6000)}"}`
  const r = parseCappedString(text)
  const meta = r.truncations.get(JSON.stringify(["s"]))!
  assert.equal(meta.originalChars, body.length)
  assert.equal(meta.originalBytes, new TextEncoder().encode(body).byteLength)
  const value = (r.value as { s: string }).s
  assert.equal(value, body.slice(0, meta.headChars) + body.slice(body.length - meta.tailChars))
  // Chunk-split invariance through the streaming entry point.
  const streamed = await streamParse(text, 7 * Ki)
  assert.deepEqual(streamed.truncations.get(JSON.stringify(["s"])), meta)
  assert.equal((streamed.value as { s: string }).s, value)
})

test("A2: segment-list tails stay exact under many-segment trimming (content + target)", async () => {
  // Tail windows are segment lists trimmed by whole-segment drops plus
  // a front offset (hp4 fix: no per-flush re-join/re-slice of the tail).
  // Feed a value whose tail trims thousands of times — escape-dense
  // filler in tiny stream chunks — and assert the retained head/tail
  // and meta are byte-identical to the single-feed parse, for both the
  // content window and the target tracker.
  const unit = "abcdefghij".repeat(3) + "\n" // 31 decoded chars
  const body = "HEAD" + unit.repeat(20000) + "TAIL"
  const escUnit = "abcdefghij".repeat(3) + "\\n"
  const text = `{"s":"HEAD${escUnit.repeat(20000)}TAIL"}`
  const whole = parseCappedString(text)
  const meta = whole.truncations.get(JSON.stringify(["s"]))!
  assert.equal(meta.originalChars, body.length)
  assert.equal((whole.value as { s: string }).s, body.slice(0, meta.headChars) + body.slice(body.length - meta.tailChars))
  for (const chunkSize of [97, 1024, 64 * Ki]) {
    const streamed = await streamParse(text, chunkSize)
    assert.deepEqual(streamed.truncations.get(JSON.stringify(["s"])), meta)
    assert.equal((streamed.value as { s: string }).s, (whole.value as { s: string }).s)
  }
  // Target tracker: joined blocks share the reservation; the tail
  // trims across block boundaries under tiny-chunk feeding.
  const half = Math.floor(body.length / 2)
  const row = {
    id: "seg-tail",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "c1",
        name: "bash",
        state: {
          status: "completed",
          content: [
            { type: "text", text: body.slice(0, half) },
            { type: "text", text: body.slice(half) },
          ],
        },
      },
    ],
  }
  const rowText = JSON.stringify([row])
  const opts: CappedParseOptions = {
    onMessageRow: () => {},
    target: { messageID: "seg-tail", partID: "seg-tail-tool-c1", headChars: 3 * Mi, tailChars: 1 * Mi },
  }
  const rowsWhole: any[] = []
  parseCappedString(rowText, { ...opts, onMessageRow: (r) => rowsWhole.push(r) })
  const rowsStreamed: any[] = []
  await streamParse(rowText, 131, { ...opts, onMessageRow: (r) => rowsStreamed.push(r) })
  const joinedWhole = rowsWhole[0].content[0].state.content.map((b: any) => b.text).join("")
  const joinedStreamed = rowsStreamed[0].content[0].state.content.map((b: any) => b.text).join("")
  assert.equal(joinedStreamed, joinedWhole)
  // body is ~620 Ki chars: under the 4 Mi reservation, retained whole.
  assert.equal(joinedWhole, body)
  // Over-reservation: 6 Mi joined across the blocks trims to head 3 + tail 1.
  const bigBody = unit.repeat(210000) // ~6.5 Mi chars
  const bigHalf = Math.floor(bigBody.length / 2)
  const bigRow = {
    id: "seg-tail",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "c1",
        name: "bash",
        state: {
          status: "completed",
          content: [
            { type: "text", text: bigBody.slice(0, bigHalf) },
            { type: "text", text: bigBody.slice(bigHalf) },
          ],
        },
      },
    ],
  }
  const bigRows: any[] = []
  await streamParse(JSON.stringify([bigRow]), 131, { ...opts, onMessageRow: (r) => bigRows.push(r) })
  const bigJoined = bigRows[0].content[0].state.content.map((b: any) => b.text).join("")
  assert.equal(bigJoined, bigBody.slice(0, 3 * Mi) + bigBody.slice(bigBody.length - 1 * Mi))
})
