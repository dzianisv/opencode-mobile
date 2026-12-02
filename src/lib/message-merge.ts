import type { Message, MessageWithParts, Part } from "./sdk"

/**
 * Merge a server `message.updated` event into the current message list.
 *
 * Optimistic sends add placeholder messages with `temp-` ids (see
 * sessions.ts sendMessage). When the real server message arrives we must
 * replace ONLY the oldest still-pending optimistic message of the same role —
 * not every `temp-` message.
 *
 * The bug this guards against: sending a second message while the first is
 * still processing leaves two `temp-` user messages in the list. A naive
 * "drop all temp messages when any real one arrives" would remove BOTH when
 * the first real message lands, so the second (already queued server-side but
 * not yet echoed back) vanishes from the chat until its own event arrives —
 * a "did my message send?" ghosting bug.
 */
export function mergeIncomingMessage(messages: Message[], message: Message): Message[] {
  // Already present (a later update to a message we've seen): replace in place.
  if (messages.some((m) => m.id === message.id)) {
    return messages.map((m) => (m.id === message.id ? message : m))
  }
  // First time we see this real message: resolve the oldest matching temp.
  const tempIdx = messages.findIndex((m) => m.id.startsWith("temp-") && m.role === message.role)
  if (tempIdx !== -1) {
    const next = messages.slice()
    next[tempIdx] = message
    return next
  }
  // No optimistic placeholder to resolve (e.g. an assistant reply): append.
  return [...messages, message]
}

/**
 * Apply a `message.part.delta` event (`{partID, field, delta}`) to a message's
 * parts. opencode streams assistant text token by token this way between
 * `message.part.updated` snapshots; without it the text only appears once the
 * part is complete.
 *
 * A delta for an unknown part or a non-string field is ignored: the next
 * `message.part.updated` carries the full part and reconciles the state.
 */
export function applyPartDelta<P extends { id: string }>(parts: P[], partID: string, field: string, delta: string): P[] {
  const index = parts.findIndex((p) => p.id === partID)
  if (index === -1) return parts
  const current = (parts[index] as Record<string, unknown>)[field]
  if (current !== undefined && typeof current !== "string") return parts
  const next = parts.slice()
  next[index] = { ...parts[index], [field]: (current ?? "") + delta }
  return next
}

// ---------------------------------------------------------------------------
// Bounded message loading planner (#331, Sentry OPENCODE-MOBILE-5)
//
// Every message fetch is bounded to one chat page. The zustand store
// (src/stores/sessions.ts) executes the decisions returned here and holds
// no merge logic of its own; all windowing rules live in these pure
// functions so they are testable without the store, the SDK, or React
// Native. Pages are chat pages: `limit` counts user/assistant messages.
// A page may carry more than `limit` chat messages (the v2 SDK returns
// whole raw pages and never truncates, design N4) — the planner accepts
// any page size and never asks for more than `pageSize` per request.
//
// Design record: issue #331 context pack + revisions 2-4 (B1-B9, N1-N4,
// F1-F3). Key rules implemented here:
//  - B2 window-range deletion: loaded reals inside the fetched window's
//    [(time.created,id) oldest, newest] range and absent from the fetched
//    set are dropped with their parts; older and newer loaded reals kept.
//  - B5 hasMore/olderCursor table (see planRefresh / planOlder).
//  - B7 sequential temp resolution: newly-seen fetched reals, oldest
//    first, each resolve exactly the oldest pending temp of the same
//    role; already-loaded reals resolve nothing.
//  - N1 in-flight preservation: ids in the fetch's touched set keep the
//    commit-time message + parts wholesale; ids in the removed set are
//    dropped even if the fetched snapshot still contains them.
//  - N2 load-older anchor validation: a page whose anchor no longer
//    matches the commit-time oldest loaded real id is discarded.
//  - Ordering invariant: reals sort by (time.created, id) ascending;
//    a resolving real sorts by its temp's send time (it takes the temp's
//    slot); unresolved temps stay at the tail in send order.
// ---------------------------------------------------------------------------

/** Max chat pages a refresh gap-fill may fetch before it resets (B5). */
export const MAX_GAP_FILL_PAGES = 4

/** Max 0-add advances one load-older call may chain (B5, cursor modes). */
export const MAX_OLDER_ADVANCES = 4

export interface MessageWindowState {
  messages: Message[]
  parts: Record<string, Part[]>
  hasMore: boolean
  olderCursor: string | null
}

export interface FetchedPage {
  /** Chat messages, oldest-first. May exceed the requested limit (N4). */
  messages: MessageWithParts[]
  nextCursor: string | null
}

export interface FlightSets {
  /** Message ids an SSE event touched while the fetch was in flight (N1). */
  touched: ReadonlySet<string>
  /** Message ids removed via SSE while the fetch was in flight (N1/F1). */
  removed: ReadonlySet<string>
}

export type RefreshDecision =
  | {
      kind: "fetch-next"
      /** Cursor for the next gap-fill page. `win:` tokens are rewritten
       *  by the store from `fetchedCount` before use (F3). */
      cursor: string
      /** Chat limit for the next request — always the page size. */
      limit: number
      /** Unique fetched chat count so far (fallback window derivation). */
      fetchedCount: number
    }
  | {
      kind: "merge" | "reset"
      messages: Message[]
      parts: Record<string, Part[]>
      hasMore: boolean
      olderCursor: string | null
    }

export type OlderDecision =
  | { kind: "discard" }
  | { kind: "advance"; cursor: string; limit: number }
  | {
      kind: "commit"
      messages: Message[]
      parts: Record<string, Part[]>
      hasMore: boolean
      olderCursor: string | null
      addedCount: number
    }

export function isTempMessage(message: Message): boolean {
  return message.id.startsWith("temp-")
}

/** (time.created, id) ascending — the transcript ordering invariant. */
export function compareMessages(a: Message, b: Message): number {
  if (a.time.created !== b.time.created) return a.time.created - b.time.created
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function realMessages(messages: Message[]): Message[] {
  return messages.filter((m) => !isTempMessage(m))
}

export function oldestRealId(messages: Message[]): string | null {
  let oldest: Message | null = null
  for (const m of messages) {
    if (isTempMessage(m)) continue
    if (!oldest || compareMessages(m, oldest) < 0) oldest = m
  }
  return oldest?.id ?? null
}

interface ResolvedWindow {
  messages: Message[]
  parts: Record<string, Part[]>
}

/**
 * Shared final assembly: given the surviving reals (id -> {info, parts})
 * and the commit-time temps, apply B7 temp resolution for `newlySeen`
 * reals and produce the ordered {messages, parts} pair.
 *
 * `newlySeen` must be the fetched reals whose ids were not loaded at
 * commit time, sorted oldest-first. Each resolves the oldest pending
 * temp of the same role. A resolving real sorts by its temp's send time
 * so it takes the temp's slot; every other real sorts by its own
 * (time.created, id). Unresolved temps stay at the tail in send order.
 */
function assembleWindow(
  reals: Map<string, MessageWithParts>,
  temps: Message[],
  commitParts: Record<string, Part[]>,
  newlySeen: Message[],
): ResolvedWindow {
  const pendingTemps = temps.slice()
  const sortTimeByRealId = new Map<string, number>()
  for (const real of newlySeen) {
    // A real can only echo a send that happened before it: a fetched real
    // older than the temp (gap-fill/prepend pages predating the send) is
    // not newly-arrived relative to that temp and resolves nothing. This
    // keeps live mergeIncomingMessage semantics (arrival order) in batch
    // form and lets unresolved temps survive a reset (B7).
    const idx = pendingTemps.findIndex((t) => t.role === real.role && t.time.created <= real.time.created)
    if (idx === -1) continue
    const [temp] = pendingTemps.splice(idx, 1)
    sortTimeByRealId.set(real.id, temp.time.created)
  }

  const sortedReals = [...reals.values()].map((r) => r.info).sort((a, b) => {
    const aTime = sortTimeByRealId.get(a.id) ?? a.time.created
    const bTime = sortTimeByRealId.get(b.id) ?? b.time.created
    if (aTime !== bTime) return aTime - bTime
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  const messages: Message[] = [...sortedReals, ...pendingTemps]
  const parts: Record<string, Part[]> = {}
  for (const real of sortedReals) {
    parts[real.id] = reals.get(real.id)?.parts ?? []
  }
  for (const temp of pendingTemps) {
    parts[temp.id] = commitParts[temp.id] ?? []
  }
  // Resolved temps are gone from `messages`, so their parts are dropped.
  return { messages, parts }
}

function commitEntry(state: MessageWindowState, message: Message): MessageWithParts {
  return { info: message, parts: state.parts[message.id] ?? [] }
}

/**
 * Plan one refresh step. `pages` holds every chat page fetched so far in
 * this refresh, in fetch order (page 1 = latest page). Returns
 * fetch-next while the fetched set does not overlap the loaded reals and
 * the 4-page cap is not reached; merge on overlap; reset when the cap is
 * hit, the cursor is exhausted without overlap, or a page repeats the
 * previous fetched set (v1 fallback short-circuit: a larger window that
 * returns the same set proves exhaustion).
 */
export function planRefresh(
  state: MessageWindowState,
  pages: FetchedPage[],
  pageSize: number,
  flight: FlightSets,
): RefreshDecision {
  const loadedReals = realMessages(state.messages)
  const loadedIds = new Set(loadedReals.map((m) => m.id))
  const temps = state.messages.filter(isTempMessage)

  // Union of fetched pages, deduped by id. Later pages win for a repeated
  // id (the v1 fallback window is a superset snapshot taken later).
  const fetchedById = new Map<string, MessageWithParts>()
  for (const page of pages) {
    for (const item of page.messages) fetchedById.set(item.info.id, item)
  }
  for (const id of flight.removed) fetchedById.delete(id)

  const lastPage = pages[pages.length - 1]
  const nextCursor = lastPage?.nextCursor ?? null

  // Identical-repeat detection: the last page added no id that earlier
  // pages did not already carry.
  let lastPageAddedNew = true
  if (pages.length > 1) {
    const earlierIds = new Set<string>()
    for (const page of pages.slice(0, -1)) {
      for (const item of page.messages) earlierIds.add(item.info.id)
    }
    lastPageAddedNew = lastPage.messages.some((item) => !earlierIds.has(item.info.id))
  }

  const fetched = [...fetchedById.values()]
  const overlap = fetched.some((item) => loadedIds.has(item.info.id))

  const buildResult = (mode: "merge" | "reset"): RefreshDecision => {
    const fetchedSorted = fetched.map((f) => f.info).sort(compareMessages)
    const windowOldest = fetchedSorted[0]
    const windowNewest = fetchedSorted[fetchedSorted.length - 1]

    const reals = new Map<string, MessageWithParts>()
    // Fetched copies are authoritative inside the window, except touched
    // ids, whose commit-time copy wins wholesale (N1).
    for (const item of fetched) {
      const id = item.info.id
      if (flight.touched.has(id) && loadedIds.has(id)) {
        const loaded = loadedReals.find((m) => m.id === id)!
        reals.set(id, commitEntry(state, loaded))
      } else if (flight.touched.has(id) && state.parts[id]) {
        // Touched via a part update before the message itself was loaded:
        // keep the live SSE parts with the fetched message.
        reals.set(id, { info: item.info, parts: state.parts[id] })
      } else {
        reals.set(id, item)
      }
    }

    for (const loaded of loadedReals) {
      if (flight.removed.has(loaded.id)) continue
      if (reals.has(loaded.id)) continue
      if (flight.touched.has(loaded.id)) {
        // SSE arrival/update during the fetch is preserved (B3/N1), even
        // in a reset: it is live state, and load-older dedupe reconciles
        // it against the re-fetched window.
        reals.set(loaded.id, commitEntry(state, loaded))
        continue
      }
      if (mode === "reset") continue
      if (!windowOldest || !windowNewest) continue
      const insideWindow =
        compareMessages(loaded, windowOldest) >= 0 && compareMessages(loaded, windowNewest) <= 0
      // B2: inside the fetched window and absent from the fetched set =
      // server-deleted — drop with parts. Outside the window: keep.
      if (!insideWindow) reals.set(loaded.id, commitEntry(state, loaded))
    }

    const newlySeen = fetchedSorted.filter((m) => !loadedIds.has(m.id) && reals.has(m.id))
    const { messages, parts } = assembleWindow(reals, temps, state.parts, newlySeen)

    if (mode === "merge") {
      // B5: overlap merge keeps the prior cursor/hasMore (the fetched
      // window is newer; anchors unchanged). An empty loaded window
      // takes the page's cursor instead.
      if (loadedReals.length === 0) {
        return { kind: "merge", messages, parts, hasMore: nextCursor !== null, olderCursor: nextCursor }
      }
      return { kind: "merge", messages, parts, hasMore: state.hasMore, olderCursor: state.olderCursor }
    }
    return { kind: "reset", messages, parts, hasMore: nextCursor !== null, olderCursor: nextCursor }
  }

  if (fetched.length === 0) {
    if (nextCursor !== null && pages.length < MAX_GAP_FILL_PAGES) {
      return { kind: "fetch-next", cursor: nextCursor, limit: pageSize, fetchedCount: 0 }
    }
    // Server history is empty (or only removed ids came back): reset to
    // whatever live state must survive (touched reals + temps).
    const reset = buildResult("reset")
    return reset.kind === "reset" ? { ...reset, hasMore: false, olderCursor: null } : reset
  }

  if (loadedReals.length === 0) return buildResult("merge")
  if (overlap) return buildResult("merge")

  // No overlap: gap-fill, reset at the cap / on exhaustion / on repeat.
  if (!lastPageAddedNew) {
    const reset = buildResult("reset")
    return reset.kind === "reset" ? { ...reset, hasMore: false, olderCursor: null } : reset
  }
  if (nextCursor === null) return buildResult("reset")
  if (pages.length >= MAX_GAP_FILL_PAGES) return buildResult("reset")
  return { kind: "fetch-next", cursor: nextCursor, limit: pageSize, fetchedCount: fetchedById.size }
}

/**
 * Plan one load-older step. `anchor` is the oldest loaded real id
 * captured when the fetch started (N2). A commit-time oldest that no
 * longer matches discards the page. A page that adds no new chat
 * messages advances to its next cursor (cursor modes only; the v1
 * fallback window always grows by a page or reports exhaustion).
 */
export function planOlder(
  state: MessageWindowState,
  page: FetchedPage,
  anchor: string | null,
  pageSize: number,
  flight: FlightSets,
  advancesSoFar: number,
): OlderDecision {
  if (oldestRealId(state.messages) !== anchor) return { kind: "discard" }

  const loadedReals = realMessages(state.messages)
  const loadedIds = new Set(loadedReals.map((m) => m.id))
  const temps = state.messages.filter(isTempMessage)

  const reals = new Map<string, MessageWithParts>()
  for (const loaded of loadedReals) {
    if (flight.removed.has(loaded.id)) continue
    reals.set(loaded.id, commitEntry(state, loaded))
  }

  const pageSorted = page.messages
    .filter((item) => !flight.removed.has(item.info.id))
    .slice()
    .sort((a, b) => compareMessages(a.info, b.info))

  let addedCount = 0
  const newlySeen: Message[] = []
  for (const item of pageSorted) {
    const id = item.info.id
    if (loadedIds.has(id)) continue // dedupe: the loaded copy stays
    if (reals.has(id)) continue
    if (flight.touched.has(id) && state.parts[id]) {
      reals.set(id, { info: item.info, parts: state.parts[id] })
    } else {
      reals.set(id, item)
    }
    addedCount++
    newlySeen.push(item.info)
  }

  if (addedCount === 0 && page.nextCursor !== null && advancesSoFar < MAX_OLDER_ADVANCES) {
    return { kind: "advance", cursor: page.nextCursor, limit: pageSize }
  }

  const { messages, parts } = assembleWindow(reals, temps, state.parts, newlySeen)
  return {
    kind: "commit",
    messages,
    parts,
    hasMore: page.nextCursor !== null,
    olderCursor: page.nextCursor,
    addedCount,
  }
}
