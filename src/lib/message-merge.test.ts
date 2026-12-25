import { test } from "node:test"
import assert from "node:assert/strict"
import { applyPartDelta, mergeIncomingMessage } from "./message-merge.ts"
import type { Message } from "./sdk.ts"

const msg = (id: string, role: "user" | "assistant" = "user"): Message => ({
  id,
  sessionID: "s1",
  role,
  time: { created: 1 },
})

test("appends an assistant reply that has no optimistic placeholder", () => {
  const out = mergeIncomingMessage([msg("temp-1", "user")], msg("real-a", "assistant"))
  assert.deepEqual(out.messages.map((m) => m.id), ["temp-1", "real-a"])
  assert.equal(out.resolvedTempID, undefined)
})

test("replaces the single pending temp user message", () => {
  const out = mergeIncomingMessage([msg("temp-1", "user")], msg("real-1", "user"))
  assert.deepEqual(out.messages.map((m) => m.id), ["real-1"])
  assert.equal(out.resolvedTempID, "temp-1")
})

test("resolving the first message keeps a second queued temp message (the bug)", () => {
  // User sent msg1 (temp-1) then msg2 (temp-2) while msg1 was still processing.
  const list = [msg("temp-1", "user"), msg("temp-2", "user")]
  // The real event for msg1 arrives first.
  const out = mergeIncomingMessage(list, msg("real-1", "user"))
  // temp-1 is resolved; temp-2 must remain so it doesn't vanish from the UI.
  assert.deepEqual(out.messages.map((m) => m.id), ["real-1", "temp-2"])
  assert.equal(out.resolvedTempID, "temp-1")
})

test("updates an already-present message in place without reordering", () => {
  const list = [msg("real-1", "user"), msg("real-2", "assistant")]
  const updated: Message = { ...msg("real-2", "assistant"), time: { created: 1, completed: 9 } }
  const out = mergeIncomingMessage(list, updated)
  assert.deepEqual(out.messages.map((m) => m.id), ["real-1", "real-2"])
  assert.equal(out.messages[1].time.completed, 9)
})

test("appends a real message when there is no matching temp and it is new", () => {
  const out = mergeIncomingMessage([msg("real-1", "user")], msg("real-2", "user"))
  assert.deepEqual(out.messages.map((m) => m.id), ["real-1", "real-2"])
})

test("does not remove a temp of a different role", () => {
  const out = mergeIncomingMessage([msg("temp-1", "user")], msg("real-a", "assistant"))
  assert.ok(out.messages.some((m) => m.id === "temp-1"))
})

// ---------------------------------------------------------------------------
// Bounded planner tests (#331). Fixture: a 10k-message history. The
// pre-fix fetch-all / replace-all semantics would fail these bounds: a
// refresh of a 10k history fetched all 10,000 messages and replaced the
// loaded window wholesale (dropping older loaded messages and temps).
// ---------------------------------------------------------------------------
import {
  planRefresh,
  planOlder,
  MAX_GAP_FILL_PAGES,
  type FetchedPage,
  type FlightSets,
  type MessageWindowState,
} from "./message-merge.ts"
import type { MessageWithParts, Part } from "./sdk.ts"

const PAGE = 25
const NO_FLIGHT: FlightSets = { touched: new Set(), removed: new Set() }

const mwp = (n: number, role: "user" | "assistant" = n % 2 === 0 ? "user" : "assistant", text?: string): MessageWithParts => ({
  info: { id: `m${n}`, sessionID: "s1", role, time: { created: n } },
  parts: [{ id: `p${n}`, messageID: `m${n}`, type: "text", text: text ?? `text-${n}` } as Part],
})

const history = (count: number): MessageWithParts[] => Array.from({ length: count }, (_, i) => mwp(i))

const windowOf = (items: MessageWithParts[], extra?: Partial<MessageWindowState>): MessageWindowState => ({
  messages: items.map((i) => i.info),
  parts: Object.fromEntries(items.map((i) => [i.info.id, i.parts])),
  hasMore: true,
  olderCursor: "cursor-older",
  ...extra,
})

// Fake cursor server over a history array: page k (0 = latest) of PAGE.
const serverPage = (hist: MessageWithParts[], pageIndex: number): FetchedPage => {
  const end = hist.length - pageIndex * PAGE
  const start = Math.max(0, end - PAGE)
  return { messages: hist.slice(start, end), nextCursor: start > 0 ? `cursor-${start}` : null }
}

test("10k history: refresh requests stay at one chat page and stop at the 4-page cap", () => {
  const hist = history(10_000)
  // Loaded window is ancient history; the server has moved far past it.
  const state = windowOf(hist.slice(0, PAGE))
  const pages: FetchedPage[] = []
  let decision = planRefresh(state, [serverPage(hist, 0)], PAGE, NO_FLIGHT)
  pages.push(serverPage(hist, 0))
  let requests = 1
  while (decision.kind === "fetch-next") {
    assert.equal(decision.limit, PAGE, "every gap-fill request is bounded to one chat page")
    pages.push(serverPage(hist, requests))
    requests++
    decision = planRefresh(state, pages, PAGE, NO_FLIGHT)
    assert.ok(requests <= MAX_GAP_FILL_PAGES, "gap-fill never exceeds the cap")
  }
  assert.equal(requests, MAX_GAP_FILL_PAGES)
  assert.equal(decision.kind, "reset")
  if (decision.kind === "reset") {
    // 4 pages x 25 fetched — never the 10,000-message history.
    assert.equal(decision.messages.length, MAX_GAP_FILL_PAGES * PAGE)
    assert.equal(decision.messages[0].id, `m${10_000 - MAX_GAP_FILL_PAGES * PAGE}`)
    assert.equal(decision.hasMore, true)
    assert.equal(decision.olderCursor, `cursor-${10_000 - MAX_GAP_FILL_PAGES * PAGE}`)
  }
})

test("gap-fill stops at overlap and keeps older loaded messages", () => {
  const hist = history(10_030)
  const state = windowOf(hist.slice(9_975, 10_000))
  const page1 = serverPage(hist, 0) // m10005..m10029 — no overlap
  const d1 = planRefresh(state, [page1], PAGE, NO_FLIGHT)
  assert.equal(d1.kind, "fetch-next")
  const page2 = serverPage(hist, 1) // m9980..m10004 — overlaps
  const d2 = planRefresh(state, [page1, page2], PAGE, NO_FLIGHT)
  assert.equal(d2.kind, "merge")
  if (d2.kind === "merge") {
    assert.equal(d2.messages.length, 55) // m9975..m10029 contiguous
    assert.equal(d2.messages[0].id, "m9975")
    assert.equal(d2.messages[d2.messages.length - 1].id, "m10029")
    // B5: overlap merge keeps the prior cursor/hasMore.
    assert.equal(d2.olderCursor, "cursor-older")
    assert.equal(d2.hasMore, true)
  }
})

test("in-window deletion drops the message and its parts; older loaded kept", () => {
  const hist = history(1_000)
  const loaded = hist.slice(970, 1_000) // 30 loaded
  const state = windowOf(loaded)
  // Latest page with m990 server-deleted (window range still covers it).
  const fetched = hist.slice(975, 1_000).filter((i) => i.info.id !== "m990")
  const d = planRefresh(state, [{ messages: fetched, nextCursor: "cursor-975" }], PAGE, NO_FLIGHT)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    const ids = d.messages.map((m) => m.id)
    assert.ok(!ids.includes("m990"), "deleted in-window message is dropped")
    assert.equal(d.parts["m990"], undefined, "its parts are dropped too")
    assert.ok(ids.includes("m970"), "older-than-window loaded message is kept")
    assert.deepEqual(d.parts["m970"], loaded[0].parts, "kept message keeps its parts")
  }
})

test("touched id wins wholesale over the fetched copy (message + parts)", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  // SSE updated m99's part during the fetch; the snapshot has stale text.
  state.parts["m99"] = [{ id: "p99", messageID: "m99", type: "text", text: "live" } as Part]
  const fetched = hist.slice(75, 100).map((i) => (i.info.id === "m99" ? mwp(99, "assistant", "stale") : i))
  const flight: FlightSets = { touched: new Set(["m99"]), removed: new Set() }
  const d = planRefresh(state, [{ messages: fetched, nextCursor: "c" }], PAGE, flight)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    assert.equal(d.parts["m99"][0].text, "live")
    assert.equal(d.parts["m98"][0].text, "text-98", "untouched ids take the fetched copy")
  }
})

test("part delta applied mid-flight wins over the fetched snapshot (refresh + prepend)", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  // A message.part.delta lands while the fetch is in flight: the store
  // records m99 as touched and appends the delta to its live parts.
  state.parts["m99"] = applyPartDelta(state.parts["m99"], "p99", "text", " + delta").parts
  const flight: FlightSets = { touched: new Set(["m99"]), removed: new Set() }
  // The fetched snapshot still carries the pre-delta text.
  const d = planRefresh(state, [{ messages: hist.slice(75, 100), nextCursor: "c" }], PAGE, flight)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") assert.equal(d.parts["m99"][0].text, "text-99 + delta")

  // Same for a load-older prepend: the loaded (delta-extended) copy stays.
  const older: FetchedPage = { messages: hist.slice(50, 75), nextCursor: null }
  const o = planOlder(state, older, "m75", PAGE, flight, 0)
  assert.equal(o.kind, "commit")
  if (o.kind === "commit") assert.equal(o.parts["m99"][0].text, "text-99 + delta")
})

test("removed id is dropped even though the fetched snapshot contains it", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  const flight: FlightSets = { touched: new Set(), removed: new Set(["m98"]) }
  const d = planRefresh(state, [{ messages: hist.slice(75, 100), nextCursor: "c" }], PAGE, flight)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    assert.ok(!d.messages.some((m) => m.id === "m98"))
    assert.equal(d.parts["m98"], undefined)
  }
})

test("overlapping fetches keep independent touched sets", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  state.parts["m99"] = [{ id: "p99", messageID: "m99", type: "text", text: "live" } as Part]
  const fetched = hist.slice(75, 100).map((i) => (i.info.id === "m99" ? mwp(99, "assistant", "stale") : i))
  const page: FetchedPage = { messages: fetched, nextCursor: "c" }
  const a = planRefresh(state, [page], PAGE, { touched: new Set(["m99"]), removed: new Set() })
  const b = planRefresh(state, [page], PAGE, NO_FLIGHT)
  assert.equal(a.kind, "merge")
  assert.equal(b.kind, "merge")
  if (a.kind === "merge" && b.kind === "merge") {
    assert.equal(a.parts["m99"][0].text, "live")
    assert.equal(b.parts["m99"][0].text, "stale")
  }
})

test("temp resolution: one newly-seen real resolves exactly one temp; loaded reals resolve none", () => {
  const hist = history(100)
  const temp1: Message = { id: "temp-1", sessionID: "s1", role: "user", time: { created: 100 } }
  const temp2: Message = { id: "temp-2", sessionID: "s1", role: "user", time: { created: 101 } }
  const state: MessageWindowState = {
    messages: [...hist.slice(75, 100).map((i) => i.info), temp1, temp2],
    parts: {
      ...Object.fromEntries(hist.slice(75, 100).map((i) => [i.info.id, i.parts])),
      "temp-1": [{ id: "tp1", messageID: "temp-1", type: "text", text: "draft-1" } as Part],
      "temp-2": [{ id: "tp2", messageID: "temp-2", type: "text", text: "draft-2" } as Part],
    },
    hasMore: true,
    olderCursor: "cursor-older",
  }
  // Fetched window re-includes loaded m99 (resolves nothing) plus one new real.
  const fetched = [...hist.slice(76, 100), mwp(100, "user")]
  const d = planRefresh(state, [{ messages: fetched, nextCursor: "c" }], PAGE, NO_FLIGHT)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    const ids = d.messages.map((m) => m.id)
    assert.ok(ids.includes("m100") && ids.includes("temp-2"), "second temp survives (ghosting guard)")
    assert.ok(!ids.includes("temp-1"), "oldest temp resolved by the one new real")
    assert.equal(d.parts["temp-1"], undefined, "resolved temp parts dropped")
    assert.ok(d.parts["temp-2"], "surviving temp keeps its parts")
  }
})

test("reset keeps unresolved temps appended after the fetched window", () => {
  const hist = history(10_000)
  const temp: Message = { id: "temp-9", sessionID: "s1", role: "user", time: { created: 99_999 } }
  const state: MessageWindowState = {
    messages: [...hist.slice(0, PAGE).map((i) => i.info), temp],
    parts: Object.fromEntries(hist.slice(0, PAGE).map((i) => [i.info.id, i.parts])),
    hasMore: true,
    olderCursor: "cursor-older",
  }
  const pages = [0, 1, 2, 3].map((k) => serverPage(hist, k))
  const d = planRefresh(state, pages, PAGE, NO_FLIGHT)
  assert.equal(d.kind, "reset")
  if (d.kind === "reset") {
    assert.equal(d.messages[d.messages.length - 1].id, "temp-9")
    assert.ok(!d.messages.some((m) => m.id === "m0"), "disconnected old window is discarded")
  }
})

test("identical repeat page (v1 fallback) resets immediately as exhausted", () => {
  const hist = history(10_000)
  const state = windowOf(hist.slice(0, PAGE))
  const page: FetchedPage = { messages: hist.slice(9_975, 10_000), nextCursor: "win:25" }
  const d = planRefresh(state, [page, page], PAGE, NO_FLIGHT)
  assert.equal(d.kind, "reset")
  if (d.kind === "reset") {
    assert.equal(d.hasMore, false)
    assert.equal(d.olderCursor, null)
  }
})

test("no overlap with cursor exhausted resets with hasMore=false", () => {
  const hist = history(60)
  // Loaded ids from a since-replaced history: no page can overlap them.
  const stale: MessageWithParts[] = Array.from({ length: 10 }, (_, i) => ({
    info: { id: `old-${i}`, sessionID: "s1", role: "user" as const, time: { created: i } },
    parts: [],
  }))
  const state = windowOf(stale)
  const pages = [serverPage(hist, 0), serverPage(hist, 1), serverPage(hist, 2)]
  const d = planRefresh(state, pages, PAGE, NO_FLIGHT)
  assert.equal(d.kind, "reset")
  if (d.kind === "reset") {
    assert.equal(d.hasMore, false)
    assert.equal(d.olderCursor, null)
    assert.equal(d.messages.length, 60)
  }
})

test("empty loaded window merges the page and takes its cursor", () => {
  const hist = history(100)
  const state: MessageWindowState = { messages: [], parts: {}, hasMore: false, olderCursor: null }
  const d = planRefresh(state, [serverPage(hist, 0)], PAGE, NO_FLIGHT)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    assert.equal(d.messages.length, PAGE)
    assert.equal(d.olderCursor, "cursor-75")
    assert.equal(d.hasMore, true)
  }
})

test("merged order is (time.created, id) ascending with temps at the tail", () => {
  const hist = history(100)
  const temp: Message = { id: "temp-1", sessionID: "s1", role: "user", time: { created: 50 } }
  const state: MessageWindowState = {
    messages: [...hist.slice(75, 100).map((i) => i.info), temp],
    parts: Object.fromEntries(hist.slice(75, 100).map((i) => [i.info.id, i.parts])),
    hasMore: true,
    olderCursor: "cursor-older",
  }
  const shuffled = hist.slice(75, 100).reverse()
  const d = planRefresh(state, [{ messages: shuffled, nextCursor: "c" }], PAGE, NO_FLIGHT)
  assert.equal(d.kind, "merge")
  if (d.kind === "merge") {
    const reals = d.messages.filter((m) => !m.id.startsWith("temp-"))
    const sorted = reals.slice().sort((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : 1))
    assert.deepEqual(reals.map((m) => m.id), sorted.map((m) => m.id))
    assert.equal(d.messages[d.messages.length - 1].id, "temp-1")
  }
})

test("prepend adds exactly one older page, dedupes overlap, and accepts raw-page overshoot", () => {
  const hist = history(10_000)
  const state = windowOf(hist.slice(9_975, 10_000))
  const page: FetchedPage = { messages: hist.slice(9_950, 9_975), nextCursor: "cursor-9950" }
  const d = planOlder(state, page, "m9975", PAGE, NO_FLIGHT, 0)
  assert.equal(d.kind, "commit")
  if (d.kind === "commit") {
    assert.equal(d.addedCount, PAGE)
    assert.equal(d.messages.length, 50)
    assert.equal(d.messages[0].id, "m9950")
    assert.equal(d.olderCursor, "cursor-9950")
    assert.equal(d.hasMore, true)
  }
  // Overshoot page (30 chat messages from whole raw pages, N4): accepted whole.
  const big: FetchedPage = { messages: hist.slice(9_945, 9_975), nextCursor: "cursor-9945" }
  const d2 = planOlder(state, big, "m9975", PAGE, NO_FLIGHT, 0)
  assert.equal(d2.kind, "commit")
  if (d2.kind === "commit") assert.equal(d2.addedCount, 30)
})

test("prepend resolves a temp whose real arrives via the older page", () => {
  const hist = history(100)
  const temp: Message = { id: "temp-1", sessionID: "s1", role: "user", time: { created: 40 } }
  const state: MessageWindowState = {
    messages: [...hist.slice(75, 100).map((i) => i.info), temp],
    parts: Object.fromEntries(hist.slice(75, 100).map((i) => [i.info.id, i.parts])),
    hasMore: true,
    olderCursor: "cursor-75",
  }
  const page: FetchedPage = { messages: hist.slice(50, 75), nextCursor: "cursor-50" }
  const d = planOlder(state, page, "m75", PAGE, NO_FLIGHT, 0)
  assert.equal(d.kind, "commit")
  if (d.kind === "commit") {
    assert.ok(!d.messages.some((m) => m.id === "temp-1"), "temp resolved by prepended real (no duplicate)")
    assert.equal(d.messages.filter((m) => m.id === "m50").length, 1)
  }
})

test("0-add older page advances; after the advance cap it commits the cursor", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  const page: FetchedPage = { messages: hist.slice(75, 100), nextCursor: "cursor-next" }
  const d = planOlder(state, page, "m75", PAGE, NO_FLIGHT, 0)
  assert.equal(d.kind, "advance")
  if (d.kind === "advance") {
    assert.equal(d.cursor, "cursor-next")
    assert.equal(d.limit, PAGE)
  }
  const capped = planOlder(state, page, "m75", PAGE, NO_FLIGHT, 4)
  assert.equal(capped.kind, "commit")
  if (capped.kind === "commit") {
    assert.equal(capped.addedCount, 0)
    assert.equal(capped.olderCursor, "cursor-next")
    assert.equal(capped.hasMore, true)
  }
})

test("anchor mismatch discards the older page (N2)", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  const page: FetchedPage = { messages: hist.slice(50, 75), nextCursor: "cursor-50" }
  // Anchor captured at m60, but a refresh reset moved the oldest to m75.
  const d = planOlder(state, page, "m60", PAGE, NO_FLIGHT, 0)
  assert.equal(d.kind, "discard")
})

test("prepend drops removed ids and preserves loaded parts", () => {
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  const page: FetchedPage = { messages: hist.slice(50, 75), nextCursor: null }
  const flight: FlightSets = { touched: new Set(), removed: new Set(["m60", "m99"]) }
  const d = planOlder(state, page, "m75", PAGE, flight, 0)
  assert.equal(d.kind, "commit")
  if (d.kind === "commit") {
    assert.ok(!d.messages.some((m) => m.id === "m60"))
    assert.ok(!d.messages.some((m) => m.id === "m99"), "removed loaded id stays removed")
    assert.equal(d.hasMore, false)
    assert.deepEqual(d.parts["m75"], hist[75].parts)
  }
})

test("applyPartDelta appends text to the matching part", () => {
  const parts = [{ id: "p1", messageID: "m1", type: "text", text: "Hel" }, { id: "p2", messageID: "m1", type: "text", text: "x" }] as Part[]
  const out = applyPartDelta(parts, "p1", "text", "lo")
  assert.equal(out.parts[0].text, "Hello")
  assert.equal(out.parts[1], parts[1])
  assert.equal(parts[0].text, "Hel", "input is not mutated")
  assert.equal(out.netDelta, 2)
  assert.equal(out.createdField, false)
})

test("applyPartDelta starts an absent field from empty", () => {
  const out = applyPartDelta([{ id: "p1", messageID: "m1", type: "reasoning" } as Part], "p1", "text", "a")
  assert.equal(out.parts[0].text, "a")
  assert.equal(out.createdField, true)
})

test("applyPartDelta ignores unknown parts and non-string fields", () => {
  const parts = [{ id: "p1", messageID: "m1", type: "tool", state: { status: "running" } }] as Part[]
  assert.equal(applyPartDelta(parts, "nope", "text", "a").parts, parts)
  assert.equal(applyPartDelta(parts, "p1", "state", "a").changed, false)
})

// ---------------------------------------------------------------------------
// Byte-bound enforcement + counter tests (#331 §6 A3/A6).
// ---------------------------------------------------------------------------
import {
  enforceBudget,
  enforcePageBudget,
  fallbackLoadOlderRefused,
  newestRunningMessageID,
  planHydrate,
  sseMutate,
  toCarrier,
  STORE_CHAR_BUDGET,
  STORE_NODE_BUDGET,
  STORE_PARTS_CAP,
  type MessageWindowState as WindowState2,
} from "./message-merge.ts"
import { capPart, isStub, recomputeCounter, stubPart, windowRetainedChars, windowRetainedNodes } from "./part-caps.ts"

const Ki = 1024
const Mi = 1024 * 1024

const toolMsg = (n: number, input: unknown, status: "completed" | "running" = "completed"): MessageWithParts => ({
  info: { id: `m${n}`, sessionID: "s1", role: "assistant", time: { created: n } },
  parts: [
    {
      id: `p${n}`,
      messageID: `m${n}`,
      type: "tool",
      tool: "bash",
      callID: `c${n}`,
      state: { status, input, output: "ok" },
    } as Part,
  ],
})

const windowFrom = (rows: MessageWithParts[]): WindowState2 => ({
  messages: rows.map((r) => r.info),
  parts: Object.fromEntries(rows.map((r) => [r.info.id, r.parts])),
  hasMore: true,
  olderCursor: "cursor-older",
  droppedParts: {},
  historyLimited: null,
})

test("A3: node-hostile store window enforces to all budgets, rows preserved", () => {
  // 4,000 messages x ~1,950-node tool inputs (post-cap shape): ~7.8M nodes.
  const rows = Array.from({ length: 4000 }, (_, i) => toolMsg(i, Array.from({ length: 1900 }, () => 7)))
  const w = windowFrom(rows)
  assert.ok(windowRetainedNodes(w.messages, w.parts) > STORE_NODE_BUDGET)
  const r = enforceBudget(w, { mode: "store", direction: "oldest-first" })
  assert.equal(r.messages.length, 4000, "rows preserved")
  assert.ok(r.counter.nodes <= STORE_NODE_BUDGET, `nodes ${r.counter.nodes}`)
  assert.ok(r.counter.chars <= STORE_CHAR_BUDGET)
  assert.ok(r.counter.parts <= STORE_PARTS_CAP)
  assert.ok(r.stubbedCount > 0)
  assert.deepEqual(r.counter, recomputeCounter(r.messages, r.parts))
  // Newest real message is never stubbed by tiers 1-3.
  assert.equal(isStub(r.parts["m3999"][0]), false)
})

test("A6 (Stage 4 F1): depth-40 rows cannot hide retention from the store counter", () => {
  // 100 rows each wrapping 2 Mi chars at depth 40 (200 Mi chars raw):
  // ingestion drops the deep subtrees, so the store counter stays
  // small and exact instead of accumulating uncounted retention.
  let deep: unknown = { s: "x".repeat(2 * Mi) }
  for (let i = 0; i < 40; i++) deep = { a: deep }
  const rows = Array.from({ length: 100 }, (_, i) => {
    const r = toolMsg(i, deep)
    r.parts = r.parts.map((p) => capPart(p))
    return r
  })
  const w = windowFrom(rows)
  const counter = recomputeCounter(w.messages, w.parts)
  assert.ok(counter.chars < 512 * Ki, `chars ${counter.chars} — deep strings dropped at ingestion`)
  assert.ok(counter.chars <= STORE_CHAR_BUDGET)
  const r = enforceBudget(w, { mode: "store", direction: "oldest-first" })
  assert.deepEqual(r.counter, recomputeCounter(r.messages, r.parts))
})

test("A3: node-only trigger stubs node-heaviest first", () => {
  const low = Array.from({ length: 90 }, () => 7)
  const high = Array.from({ length: 1900 }, () => 7)
  const rows = [
    ...Array.from({ length: 200 }, (_, i) => toolMsg(i, low)),
    ...Array.from({ length: 250 }, (_, i) => toolMsg(200 + i, high)),
  ]
  const w = windowFrom(rows)
  assert.ok(windowRetainedChars(w.messages, w.parts) < STORE_CHAR_BUDGET, "chars under budget")
  assert.ok(windowRetainedNodes(w.messages, w.parts) > STORE_NODE_BUDGET, "nodes over budget")
  const r = enforceBudget(w, { mode: "store", direction: "oldest-first" })
  assert.ok(r.counter.nodes <= STORE_NODE_BUDGET)
  // High-node parts stubbed (direction order among equals) while the
  // oldest low-node part survives.
  assert.equal(isStub(r.parts["m200"][0]), true)
  assert.equal(isStub(r.parts["m0"][0]), false)
  assert.equal(isStub(r.parts["m449"][0]), false, "newest real protected")
})

test("A3: stale-running — only the newest running message is protected", () => {
  const bigText = "x".repeat(250 * Ki)
  const rows: MessageWithParts[] = []
  for (let i = 0; i < 100; i++) {
    rows.push({
      info: { id: `m${i}`, sessionID: "s1", role: "assistant", time: { created: i } },
      parts: [
        { id: `t${i}`, messageID: `m${i}`, type: "text", text: bigText } as Part,
        { id: `p${i}`, messageID: `m${i}`, type: "tool", tool: "bash", state: { status: "running", input: {}, output: bigText } } as Part,
      ],
    })
  }
  const w = windowFrom(rows)
  assert.equal(newestRunningMessageID(w.messages, w.parts), "m99")
  const r = enforceBudget(w, { mode: "store", direction: "oldest-first" })
  assert.ok(r.counter.chars <= STORE_CHAR_BUDGET, `chars ${r.counter.chars}`)
  assert.ok(r.counter.nodes <= STORE_NODE_BUDGET)
  // Newest running keeps full parts; an older running message is stubbed
  // with its status preserved.
  assert.equal(isStub(r.parts["m99"][1]), false)
  assert.equal(r.parts["m99"][1].state?.output, bigText)
  const olderStub = r.parts["m50"].find((p) => p.type === "tool")!
  assert.equal(isStub(olderStub), true)
  assert.equal(olderStub.state?.status, "running")
})

test("A3: hostile structural-info floor closes via row-drop", () => {
  const pad = (s: string) => (s + "x".repeat(1024)).slice(0, 1024)
  const rows: MessageWithParts[] = Array.from({ length: 4000 }, (_, i) => ({
    info: {
      id: pad(`m${i}`),
      sessionID: pad("s"),
      role: pad("r") as "assistant",
      parentID: pad("p"),
      time: { created: i },
    },
    parts: [{ id: pad(`p${i}`), messageID: pad(`m${i}`), type: "text", text: "hi" } as Part],
  }))
  const r = enforceBudget(windowFrom(rows), { mode: "store", direction: "oldest-first" })
  assert.ok(r.counter.chars <= STORE_CHAR_BUDGET, `chars ${r.counter.chars}`)
  assert.equal(r.historyLimited, "row-ceiling")
  assert.equal(r.hasMore, false)
  assert.equal(r.olderCursor, null)
  assert.ok(r.messages.length < 4000)
  assert.deepEqual(r.counter, recomputeCounter(r.messages, r.parts))
})

test("A3: parts-count trigger part-drops to 20,000 with droppedParts counted", () => {
  const rows: MessageWithParts[] = Array.from({ length: 100 }, (_, i) => ({
    info: { id: `m${i}`, sessionID: "s1", role: "assistant", time: { created: i } },
    parts: Array.from({ length: 256 }, (_, j) => ({ id: `p${i}-${j}`, messageID: `m${i}`, type: "text", text: "x" }) as Part),
  }))
  const r = enforceBudget(windowFrom(rows), { mode: "store", direction: "oldest-first" })
  assert.ok(r.counter.parts <= STORE_PARTS_CAP, `parts ${r.counter.parts}`)
  const droppedTotal = Object.values(r.droppedParts).reduce((a, b) => a + b, 0)
  assert.equal(droppedTotal, 100 * 256 - r.counter.parts)
  assert.equal(r.messages.length, 100)
})

test("A3: row ceiling truncates at 4,000 with historyLimited", () => {
  const rows = Array.from({ length: 4001 }, (_, i) => mwp(i))
  const r = enforceBudget(windowFrom(rows), { mode: "store", direction: "oldest-first" })
  assert.equal(r.messages.length, 4000)
  assert.equal(r.messages[0].id, "m1", "oldest dropped")
  assert.equal(r.historyLimited, "row-ceiling")
  assert.equal(r.hasMore, false)
})

test("A3: temps are exempt from every tier", () => {
  const rows: MessageWithParts[] = []
  for (let i = 0; i < 50; i++) rows.push(toolMsg(i, {}, "completed"))
  const w = windowFrom(rows)
  // 2,000 temps x 10 Ki user text = ~20 Mi chars: over budget, user data.
  for (let i = 0; i < 2000; i++) {
    const id = `temp-${i}`
    w.messages.push({ id, sessionID: "s1", role: "user", time: { created: 1000 + i } })
    w.parts[id] = [{ id: `tp${i}`, messageID: id, type: "text", text: "u".repeat(10 * Ki) } as Part]
  }
  const r = enforceBudget(w, { mode: "store", direction: "oldest-first" })
  assert.equal(r.messages.filter((m) => m.id.startsWith("temp-")).length, 2000)
  assert.equal(r.parts["temp-0"][0].text!.length, 10 * Ki)
  assert.equal(isStub(r.parts["temp-1999"][0]), false)
})

test("A3: page ladder — 100 node-hostile rows shape to <=80,000 nodes, rows kept", () => {
  const rows = Array.from({ length: 100 }, (_, i) => toolMsg(i, Array.from({ length: 19000 }, () => 7)))
  const shaped = rows.map((r) => ({ ...r, parts: r.parts.map((p) => capPart(p)) }))
  const out = enforcePageBudget(shaped)
  assert.equal(out.length, 100)
  const nodes = windowRetainedNodes(out.map((r) => r.info), Object.fromEntries(out.map((r) => [r.info.id, r.parts])))
  assert.ok(nodes <= 80_000, `nodes ${nodes}`)
  assert.ok(out.some((r) => r.parts.some(isStub)))
})

test("A3: planHydrate replaces target + stubbed, keeps other loaded copies; target survives", () => {
  const big = "y".repeat(4 * Mi)
  const loaded: MessageWithParts[] = []
  for (let i = 0; i < 60; i++) {
    loaded.push({
      info: { id: `m${i}`, sessionID: "s1", role: "assistant", time: { created: i } },
      parts: [{ id: `p${i}`, messageID: `m${i}`, type: "text", text: "z".repeat(250 * Ki) } as Part],
    })
  }
  const state = windowFrom(loaded)
  // Stub m0 (target) and m1 in the loaded window.
  state.parts["m0"] = [stubPart(state.parts["m0"][0], 256)]
  state.parts["m1"] = [stubPart(state.parts["m1"][0], 256)]
  const page: FetchedPage = {
    messages: [
      { info: loaded[0].info, parts: [{ id: "p0", messageID: "m0", type: "text", text: big } as Part] },
      { info: loaded[1].info, parts: [{ id: "p1", messageID: "m1", type: "text", text: "fresh-1" } as Part] },
      { info: loaded[2].info, parts: [{ id: "p2", messageID: "m2", type: "text", text: "fresh-2" } as Part] },
    ],
    nextCursor: null,
  }
  const d = planHydrate(state, page, "m0", NO_FLIGHT)
  assert.equal(d.kind, "commit")
  if (d.kind === "commit") {
    assert.equal(d.parts["m0"][0].text!.length, 4 * Mi, "hydrated target survives its own commit")
    assert.equal(isStub(d.parts["m0"][0]), false)
    assert.equal(d.parts["m1"][0].text, "fresh-1", "stubbed non-target replaced")
    assert.equal(d.parts["m2"][0].text!.length, 250 * Ki, "non-stubbed loaded copy kept")
  }
  assert.equal(planHydrate(state, { messages: [], nextCursor: null }, "m0", NO_FLIGHT).kind, "not-found")
})

test("A3: fallback refusal + carrier planner side", () => {
  const rows = [toolMsg(1, {})]
  rows[0].parts[0].truncated = { originalBytes: 40 * Mi }
  const w = windowFrom(rows)
  assert.equal(fallbackLoadOlderRefused(w.messages, w.parts), true)
  assert.equal(fallbackLoadOlderRefused([mwp(1).info], { m1: mwp(1).parts }), false)
  const carrier = toCarrier(mwp(7), "s1")
  assert.deepEqual(carrier.parts, [])
  assert.equal(carrier.info.id, "m7")
  assert.equal(carrier.info.time.created, 7)
  // planOlder dedupes carriers: only genuinely new rows commit.
  const hist = history(100)
  const state = windowOf(hist.slice(75, 100))
  const page: FetchedPage = {
    messages: [...hist.slice(50, 75), ...hist.slice(75, 100).map((r) => toCarrier(r, "s1"))],
    nextCursor: null,
  }
  const d = planOlder(state, page, "m75", PAGE, NO_FLIGHT, 0)
  assert.equal(d.kind, "commit")
  if (d.kind === "commit") {
    assert.equal(d.addedCount, 25)
    assert.equal(d.messages.length, 50)
    assert.equal(d.parts["m99"][0].text, "text-99", "loaded copy kept over carrier")
  }
})

test("A6: counter == recompute after every SSE mutation (hostile sequence)", () => {
  let w: WindowState2 = {
    messages: [{ id: "temp-1", sessionID: "s1", role: "user", time: { created: 1 } }],
    parts: { "temp-1": [{ id: "tp1", messageID: "temp-1", type: "text", text: "hello" } as Part] },
    hasMore: false,
    olderCursor: null,
    droppedParts: {},
    historyLimited: null,
  }
  let counter = recomputeCounter(w.messages, w.parts)
  const step = (event: Parameters<typeof sseMutate>[2]) => {
    const r = sseMutate(w, counter, event)
    w = { messages: r.messages, parts: r.parts, hasMore: r.hasMore, olderCursor: r.olderCursor, droppedParts: r.droppedParts, historyLimited: r.historyLimited }
    counter = r.counter
    assert.deepEqual(counter, recomputeCounter(w.messages, w.parts), `counter drift after ${event.type}`)
    return r
  }

  // Temp resolves: orphan temp parts cleaned in the same mutation.
  step({ type: "message.updated", properties: { info: { id: "m1", sessionID: "s1", role: "user", time: { created: 2 } } } })
  assert.equal(w.parts["temp-1"], undefined)

  // Node-heavy part snapshot (yield-capped by capPart before the event).
  const heavy = capPart(toolMsg(2, Array.from({ length: 19000 }, () => 7)).parts[0])
  step({ type: "message.updated", properties: { info: { id: "m2", sessionID: "s1", role: "assistant", time: { created: 3 } } } })
  step({ type: "message.part.updated", properties: { part: heavy } })

  // Field-creating delta: part has no text field yet (+2 nodes, key chars).
  const bare: Part = { id: "p3", messageID: "m2", type: "reasoning" } as Part
  step({ type: "message.part.updated", properties: { part: bare } })
  const before = counter
  step({ type: "message.part.delta", properties: { messageID: "m2", partID: "p3", field: "text", delta: "abc" } })
  assert.equal(counter.nodes, before.nodes + 2)
  assert.equal(counter.chars, before.chars + 3 + 4)

  // Delta rolling past the reasoning cap.
  step({ type: "message.part.delta", properties: { messageID: "m2", partID: "p3", field: "text", delta: "d".repeat(200 * Ki) } })
  assert.ok(w.parts["m2"].find((p) => p.id === "p3")!.truncated)

  // Info replace with a growing error.
  step({
    type: "message.updated",
    properties: { info: { id: "m2", sessionID: "s1", role: "assistant", time: { created: 3 }, error: { message: "e".repeat(8 * Ki) } } },
  })

  // 300 part appends: 256 kept, 44 counted dropped.
  for (let i = 0; i < 300; i++) {
    step({ type: "message.part.updated", properties: { part: { id: `q${i}`, messageID: "m1", type: "text", text: "x" } as Part } })
  }
  assert.equal(w.parts["m1"].length, 256)
  assert.equal(w.droppedParts!["m1"], 44)

  // Removal subtracts exactly.
  step({ type: "message.removed", properties: { messageID: "m1" } })
  assert.equal(w.parts["m1"], undefined)
  assert.equal(w.droppedParts!["m1"], undefined)
})

test("A6: node-only SSE crossing enforces in the same mutation", () => {
  const rows = Array.from({ length: 250 }, (_, i) => toolMsg(i, Array.from({ length: 1900 }, () => 7)))
  let w = windowFrom(rows)
  let counter = recomputeCounter(w.messages, w.parts)
  assert.ok(counter.nodes > STORE_NODE_BUDGET)
  const r = sseMutate(w, counter, {
    type: "message.part.updated",
    properties: { part: { id: "px", messageID: "m249", type: "text", text: "new" } as Part },
  })
  assert.ok(r.counter.nodes <= STORE_NODE_BUDGET, `nodes ${r.counter.nodes}`)
  assert.deepEqual(r.counter, recomputeCounter(r.messages, r.parts))
  assert.equal(isStub(r.parts["m249"].find((p) => p.id === "px")!), false, "just-updated message protected")
})
