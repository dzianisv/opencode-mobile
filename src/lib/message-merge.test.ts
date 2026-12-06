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
  assert.deepEqual(out.map((m) => m.id), ["temp-1", "real-a"])
})

test("replaces the single pending temp user message", () => {
  const out = mergeIncomingMessage([msg("temp-1", "user")], msg("real-1", "user"))
  assert.deepEqual(out.map((m) => m.id), ["real-1"])
})

test("resolving the first message keeps a second queued temp message (the bug)", () => {
  // User sent msg1 (temp-1) then msg2 (temp-2) while msg1 was still processing.
  const list = [msg("temp-1", "user"), msg("temp-2", "user")]
  // The real event for msg1 arrives first.
  const out = mergeIncomingMessage(list, msg("real-1", "user"))
  // temp-1 is resolved; temp-2 must remain so it doesn't vanish from the UI.
  assert.deepEqual(out.map((m) => m.id), ["real-1", "temp-2"])
})

test("updates an already-present message in place without reordering", () => {
  const list = [msg("real-1", "user"), msg("real-2", "assistant")]
  const updated: Message = { ...msg("real-2", "assistant"), time: { created: 1, completed: 9 } }
  const out = mergeIncomingMessage(list, updated)
  assert.deepEqual(out.map((m) => m.id), ["real-1", "real-2"])
  assert.equal(out[1].time.completed, 9)
})

test("appends a real message when there is no matching temp and it is new", () => {
  const out = mergeIncomingMessage([msg("real-1", "user")], msg("real-2", "user"))
  assert.deepEqual(out.map((m) => m.id), ["real-1", "real-2"])
})

test("does not remove a temp of a different role", () => {
  const out = mergeIncomingMessage([msg("temp-1", "user")], msg("real-a", "assistant"))
  assert.ok(out.some((m) => m.id === "temp-1"))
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
  state.parts["m99"] = applyPartDelta(state.parts["m99"], "p99", "text", " + delta")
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
  const parts = [{ id: "p1", type: "text", text: "Hel" }, { id: "p2", type: "text", text: "x" }]
  const out = applyPartDelta(parts, "p1", "text", "lo")
  assert.equal(out[0].text, "Hello")
  assert.equal(out[1], parts[1])
  assert.equal(parts[0].text, "Hel", "input is not mutated")
})

test("applyPartDelta starts an absent field from empty", () => {
  const out = applyPartDelta([{ id: "p1", type: "reasoning" } as { id: string; text?: string }], "p1", "text", "a")
  assert.equal(out[0].text, "a")
})

test("applyPartDelta ignores unknown parts and non-string fields", () => {
  const parts = [{ id: "p1", type: "tool", state: { status: "running" } }]
  assert.equal(applyPartDelta(parts, "nope", "text", "a"), parts)
  assert.equal(applyPartDelta(parts, "p1", "state", "a"), parts)
})
