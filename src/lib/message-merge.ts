import type { Message, MessageWithParts, Part } from "./sdk"
import {
  OTHER_STRING_CAP,
  PARTS_PER_MESSAGE_CAP,
  REASONING_CAP,
  TEXT_CAP,
  applyCounterMutation,
  capDeltaAppend,
  estimateWindowWireBytes,
  infoRetainedChars,
  infoRetainedNodes,
  isStub,
  partRetainedChars,
  partRetainedNodes,
  recomputeCounter,
  sliceMessageInfo,
  stubPart,
  trimMessageInfoNodes,
  windowTotalParts,
  type RetentionCounter,
} from "./part-caps.ts"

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
export interface MergeIncomingResult {
  messages: Message[]
  /** Temp id this real message resolved, when it took a temp's slot. The
   *  caller deletes `parts[resolvedTempID]`/`droppedParts[resolvedTempID]`
   *  in the same commit (#331 §4 orphan cleanup). */
  resolvedTempID?: string
}

export function mergeIncomingMessage(messages: Message[], message: Message): MergeIncomingResult {
  // Already present (a later update to a message we've seen): replace in place.
  if (messages.some((m) => m.id === message.id)) {
    return { messages: messages.map((m) => (m.id === message.id ? message : m)) }
  }
  // First time we see this real message: resolve the oldest matching temp.
  const tempIdx = messages.findIndex((m) => m.id.startsWith("temp-") && m.role === message.role)
  if (tempIdx !== -1) {
    const next = messages.slice()
    const resolvedTempID = next[tempIdx].id
    next[tempIdx] = message
    return { messages: next, resolvedTempID }
  }
  // No optimistic placeholder to resolve (e.g. an assistant reply): append.
  return { messages: [...messages, message] }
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
export interface PartDeltaResult {
  parts: Part[]
  /** Retained-char change for the §4 counter, excluding the created
   *  field's key chars (charged separately via createdField). */
  netDelta: number
  /** Node change beyond the created field's +2 (truncation-meta creation). */
  nodeDelta: number
  /** True when the delta created the target field (+2 nodes, key chars). */
  createdField: boolean
  changed: boolean
}

function deltaCapFor(part: Part, field: string): { head: number; tail: number } {
  if (field === "text" && part.type === "text") return TEXT_CAP
  if (field === "text" && part.type === "reasoning") return REASONING_CAP
  return { head: OTHER_STRING_CAP, tail: 0 }
}

/**
 * Cap-aware delta application (#331 §2.6): fills the field head, then
 * rolls the tail window; overflow grows `truncated.originalBytes`
 * (chars-as-bytes on the delta path, design §8.7).
 */
export function applyPartDelta(parts: Part[], partID: string, field: string, delta: string): PartDeltaResult {
  const unchanged: PartDeltaResult = { parts, netDelta: 0, nodeDelta: 0, createdField: false, changed: false }
  const index = parts.findIndex((p) => p.id === partID)
  if (index === -1) return unchanged
  const part = parts[index]
  const current = (part as unknown as Record<string, unknown>)[field]
  if (current !== undefined && typeof current !== "string") return unchanged
  const createdField = current === undefined
  const currentStr = current ?? ""
  const cap = deltaCapFor(part, field)
  const prevHead = part.truncated?.headChars
  const r = capDeltaAppend(currentStr, delta, cap, prevHead)
  const next = parts.slice()
  const updated: Part = { ...part, [field]: r.next }
  if (r.truncated) {
    const prevBytes = part.truncated?.originalBytes
    updated.truncated = {
      ...(part.truncated ?? {}),
      originalBytes: prevBytes !== undefined ? prevBytes + r.appendedChars : currentStr.length + r.appendedChars,
      headChars: r.headChars,
    }
  }
  next[index] = updated
  // Exact walker diffs keep the §4 counter honest when this append also
  // creates the truncation meta (key + object + entries).
  const charsDiff = partRetainedChars(updated) - partRetainedChars(part)
  const nodesDiff = partRetainedNodes(updated) - partRetainedNodes(part)
  return {
    parts: next,
    netDelta: charsDiff - (createdField ? field.length : 0),
    nodeDelta: nodesDiff - (createdField ? 2 : 0),
    createdField,
    changed: true,
  }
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

// Byte-bound budgets (#331 §0A rows 6/8).
export const STORE_CHAR_BUDGET = 12 * 1024 * 1024
export const STORE_NODE_BUDGET = 420_000
export const STORE_PARTS_CAP = 20_000
export const ROW_CEILING = 4_000
export const PAGE_CHAR_CAP = 4 * 1024 * 1024
export const PAGE_NODE_CAP = 80_000
export const PAGE_PARTS_CAP = 5_000
/** v1 fallback load-older wire-estimate refusal threshold (§4). */
export const FALLBACK_REFUSAL_BYTES = 32 * 1024 * 1024

export type HistoryLimited = "server-window" | "row-ceiling" | null

export interface MessageWindowState {
  messages: Message[]
  parts: Record<string, Part[]>
  hasMore: boolean
  olderCursor: string | null
  /** Per-message dropped-part counts (256 cap + enforcement part-drop). */
  droppedParts?: Record<string, number>
  historyLimited?: HistoryLimited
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
      droppedParts: Record<string, number>
      historyLimited: HistoryLimited
      stubbedCount: number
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
      droppedParts: Record<string, number>
      historyLimited: HistoryLimited
      stubbedCount: number
    }

export type HydrateDecision =
  | { kind: "not-found" }
  | {
      kind: "commit"
      messages: Message[]
      parts: Record<string, Part[]>
      droppedParts: Record<string, number>
      historyLimited: HistoryLimited
      stubbedCount: number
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

export function newestRealMessageID(messages: Message[]): string | null {
  let newest: Message | null = null
  for (const m of messages) {
    if (isTempMessage(m)) continue
    if (!newest || compareMessages(m, newest) > 0) newest = m
  }
  return newest?.id ?? null
}

/**
 * The running message (#331 §4, defined once): the newest real message
 * holding a pending/running tool part. Running protection at every
 * ladder tier is this single message.
 */
export function newestRunningMessageID(messages: Message[], parts: Record<string, Part[]>): string | null {
  let newest: Message | null = null
  for (const m of messages) {
    if (isTempMessage(m)) continue
    const running = (parts[m.id] ?? []).some(
      (p) => p.type === "tool" && (p.state?.status === "running" || p.state?.status === "pending"),
    )
    if (!running) continue
    if (!newest || compareMessages(m, newest) > 0) newest = m
  }
  return newest?.id ?? null
}

// ---------------------------------------------------------------------------
// Retention budget enforcement (#331 §4): stub -> info-slice/info-node-trim
// -> preview-shrink -> stub-protected -> part-drop -> row-drop. The page
// ladder is the same function with page caps and tiers 1-3 + 5.
// ---------------------------------------------------------------------------

export interface BudgetWindow {
  messages: Message[]
  parts: Record<string, Part[]>
  droppedParts?: Record<string, number>
  hasMore?: boolean
  olderCursor?: string | null
  historyLimited?: HistoryLimited
}

export interface EnforceOptions {
  mode: "store" | "page"
  direction: "oldest-first" | "newest-first"
  /** Flight-touched / just-committed / just-updated ids (tiers 1-3). */
  protectedIDs?: ReadonlySet<string>
  /** Absolute exemption at every tier (hydration target). */
  exemptIDs?: ReadonlySet<string>
}

export interface EnforceResult {
  messages: Message[]
  parts: Record<string, Part[]>
  droppedParts: Record<string, number>
  hasMore: boolean
  olderCursor: string | null
  historyLimited: HistoryLimited
  stubbedCount: number
  counter: RetentionCounter
}

export function enforceBudget(window: BudgetWindow, opts: EnforceOptions): EnforceResult {
  const charBudget = opts.mode === "store" ? STORE_CHAR_BUDGET : PAGE_CHAR_CAP
  const nodeBudget = opts.mode === "store" ? STORE_NODE_BUDGET : PAGE_NODE_CAP
  const partsCap = opts.mode === "store" ? STORE_PARTS_CAP : PAGE_PARTS_CAP

  const msgs: Message[] = window.messages.slice()
  const partsMap = new Map<string, Part[]>()
  for (const [id, list] of Object.entries(window.parts)) partsMap.set(id, list)
  const dropped: Record<string, number> = { ...(window.droppedParts ?? {}) }
  let hasMore = window.hasMore ?? false
  let olderCursor = window.olderCursor ?? null
  let historyLimited: HistoryLimited = window.historyLimited ?? null
  let stubbedCount = 0

  // Per-part / per-info walker caches; totals maintained incrementally.
  const partChars = new Map<string, number[]>()
  const partNodes = new Map<string, number[]>()
  const infoChars = new Map<string, number>()
  const infoNodes = new Map<string, number>()
  let totalChars = 0
  let totalNodes = 0
  let totalParts = 0
  const cacheParts = (id: string) => {
    const list = partsMap.get(id) ?? []
    partChars.set(id, list.map(partRetainedChars))
    partNodes.set(id, list.map(partRetainedNodes))
  }
  for (const m of msgs) {
    infoChars.set(m.id, infoRetainedChars(m))
    infoNodes.set(m.id, infoRetainedNodes(m))
    totalChars += infoChars.get(m.id)!
    totalNodes += infoNodes.get(m.id)!
  }
  for (const id of partsMap.keys()) {
    cacheParts(id)
    totalChars += partChars.get(id)!.reduce((a, b) => a + b, 0)
    totalNodes += partNodes.get(id)!.reduce((a, b) => a + b, 0)
    totalParts += (partsMap.get(id) ?? []).length
  }

  const over = () => totalChars > charBudget || totalNodes > nodeBudget || totalParts > partsCap

  const present = new Set(msgs.map((m) => m.id))
  const orderAsc: string[] = msgs
    .filter((m) => !isTempMessage(m))
    .slice()
    .sort(compareMessages)
    .map((m) => m.id)
  for (const id of partsMap.keys()) if (!present.has(id)) orderAsc.push(id)
  const directionOrder = opts.direction === "oldest-first" ? orderAsc : orderAsc.slice().reverse()

  const tempIDs = new Set(msgs.filter(isTempMessage).map((m) => m.id))
  const newestReal = newestRealMessageID(msgs)
  const running = newestRunningMessageID(msgs, window.parts)
  const exempt = opts.exemptIDs ?? new Set<string>()
  const protected123 = new Set<string>([...tempIDs, ...exempt, ...(opts.protectedIDs ?? [])])
  if (newestReal) protected123.add(newestReal)
  if (running) protected123.add(running)
  const protected456 = new Set<string>([...tempIDs, ...exempt])
  if (newestReal) protected456.add(newestReal)
  if (running) protected456.add(running)

  const replacePart = (id: string, idx: number, next: Part) => {
    const list = (partsMap.get(id) ?? []).slice()
    totalChars -= partChars.get(id)![idx]
    totalNodes -= partNodes.get(id)![idx]
    list[idx] = next
    partsMap.set(id, list)
    const c = partRetainedChars(next)
    const n = partRetainedNodes(next)
    partChars.get(id)![idx] = c
    partNodes.get(id)![idx] = n
    totalChars += c
    totalNodes += n
  }

  const dropPartAt = (id: string, idx: number) => {
    const list = (partsMap.get(id) ?? []).slice()
    totalChars -= partChars.get(id)![idx]
    totalNodes -= partNodes.get(id)![idx]
    list.splice(idx, 1)
    partsMap.set(id, list)
    partChars.get(id)!.splice(idx, 1)
    partNodes.get(id)!.splice(idx, 1)
    totalParts--
    dropped[id] = (dropped[id] ?? 0) + 1
  }

  const applyInfo = (id: string, next: Message) => {
    const idx = msgs.findIndex((m) => m.id === id)
    if (idx === -1) return
    totalChars -= infoChars.get(id) ?? 0
    totalNodes -= infoNodes.get(id) ?? 0
    msgs[idx] = next
    infoChars.set(id, infoRetainedChars(next))
    infoNodes.set(id, infoRetainedNodes(next))
    totalChars += infoChars.get(id)!
    totalNodes += infoNodes.get(id)!
  }

  const dropRow = (id: string) => {
    const idx = msgs.findIndex((m) => m.id === id)
    if (idx === -1) return
    msgs.splice(idx, 1)
    present.delete(id)
    totalChars -= infoChars.get(id) ?? 0
    totalNodes -= infoNodes.get(id) ?? 0
    infoChars.delete(id)
    infoNodes.delete(id)
    const list = partsMap.get(id) ?? []
    totalChars -= (partChars.get(id) ?? []).reduce((a, b) => a + b, 0)
    totalNodes -= (partNodes.get(id) ?? []).reduce((a, b) => a + b, 0)
    totalParts -= list.length
    partsMap.delete(id)
    partChars.delete(id)
    partNodes.delete(id)
    delete dropped[id]
    hasMore = false
    olderCursor = null
    historyLimited = "row-ceiling"
  }

  // Row ceiling truncation (store only): drop oldest eligible rows.
  if (opts.mode === "store") {
    while (msgs.length > ROW_CEILING) {
      const victim = orderAsc.find((id) => present.has(id) && !protected456.has(id))
      if (!victim) break
      dropRow(victim)
    }
  }

  // Stub candidates sorted once per binding mode (rebuilt when the
  // binding budget flips): per-stub rescans are quadratic at window scale.
  const dirRank = new Map(directionOrder.map((id, i) => [id, i]))
  const sortedParts = (
    eligible: (id: string) => boolean,
    nodesBind: boolean,
    includeStubs: boolean,
  ): Array<{ id: string; idx: number; partID: string }> => {
    const cands: Array<{ id: string; idx: number; partID: string; n: number; c: number }> = []
    for (const id of directionOrder) {
      if (!eligible(id)) continue
      const list = partsMap.get(id) ?? []
      for (let i = 0; i < list.length; i++) {
        if (!includeStubs && isStub(list[i])) continue
        cands.push({ id, idx: i, partID: list[i].id, n: partNodes.get(id)![i], c: partChars.get(id)![i] })
      }
    }
    cands.sort((a, b) => {
      if (nodesBind && b.n !== a.n) return b.n - a.n
      if (b.c !== a.c) return b.c - a.c
      if (b.idx !== a.idx) return b.idx - a.idx
      return (dirRank.get(a.id) ?? 0) - (dirRank.get(b.id) ?? 0)
    })
    return cands
  }

  const stubTier = (eligible: (id: string) => boolean) => {
    let nodesBind = totalNodes > nodeBudget
    let cands = sortedParts(eligible, nodesBind, false)
    let i = 0
    while (over()) {
      if (totalNodes > nodeBudget !== nodesBind) {
        nodesBind = !nodesBind
        cands = sortedParts(eligible, nodesBind, false)
        i = 0
      }
      if (i >= cands.length) break
      const cand = cands[i++]
      const part = partsMap.get(cand.id)?.[cand.idx]
      if (!part || isStub(part)) continue
      replacePart(cand.id, cand.idx, stubPart(part, 256))
      stubbedCount++
    }
  }

  // Tier 1: stub.
  stubTier((id) => !protected123.has(id))

  // Tier 2: info-slice (oldest-first) + info-node-trim.
  if (over()) {
    for (let step = 1; step <= 5 && over(); step++) {
      for (const id of orderAsc) {
        if (!over()) break
        if (protected123.has(id) || !present.has(id)) continue
        const info = msgs.find((m) => m.id === id)!
        const next = sliceMessageInfo(info, step)
        if (infoRetainedChars(next) < (infoChars.get(id) ?? 0)) applyInfo(id, next)
      }
    }
    for (const id of orderAsc) {
      if (!over()) break
      if (protected123.has(id) || !present.has(id)) continue
      const info = msgs.find((m) => m.id === id)!
      const next = trimMessageInfoNodes(info)
      if (infoRetainedNodes(next) < (infoNodes.get(id) ?? 0) || infoRetainedChars(next) < (infoChars.get(id) ?? 0)) {
        applyInfo(id, next)
      }
    }
  }

  // Tier 3: preview-shrink 256 -> 64 -> 16 -> 0.
  for (const tier of [64, 16, 0]) {
    if (!over()) break
    for (const id of directionOrder) {
      if (!over()) break
      if (protected123.has(id)) continue
      const list = partsMap.get(id) ?? []
      for (let i = 0; i < list.length; i++) {
        if (!isStub(list[i])) continue
        const shrunk = stubPart(list[i], tier)
        if (partRetainedChars(shrunk) < partChars.get(id)![i]) replacePart(id, i, shrunk)
      }
    }
  }

  // Tier 4: stub protected (store only; temps/newest/running/exempt stay).
  if (opts.mode === "store") stubTier((id) => !protected456.has(id))

  // Tier 5: part-drop (oldest-first; node-heaviest when nodes bind).
  if (over() && totalNodes > nodeBudget) {
    const cands = sortedParts((id) => !protected456.has(id), true, true)
    for (const cand of cands) {
      if (!over()) break
      const list = partsMap.get(cand.id) ?? []
      const idx = list.findIndex((p) => p.id === cand.partID)
      if (idx === -1) continue
      dropPartAt(cand.id, idx)
    }
  }
  while (over()) {
    let victim: { id: string; idx: number } | null = null
    for (const id of orderAsc) {
      if (protected456.has(id)) continue
      const list = partsMap.get(id) ?? []
      if (list.length > 0) {
        victim = { id, idx: list.length - 1 }
        break
      }
    }
    if (!victim) break
    dropPartAt(victim.id, victim.idx)
  }

  // Tier 6: row-drop (store only) — closes the hostile structural floor.
  if (opts.mode === "store") {
    while (over()) {
      const victim = orderAsc.find((id) => present.has(id) && !protected456.has(id))
      if (!victim) break
      dropRow(victim)
    }
  }

  const parts: Record<string, Part[]> = {}
  for (const [id, list] of partsMap) parts[id] = list
  return {
    messages: msgs,
    parts,
    droppedParts: dropped,
    hasMore,
    olderCursor,
    historyLimited,
    stubbedCount,
    counter: recomputeCounter(msgs, parts),
  }
}

/**
 * Page ladder wrapper for SDK shaping: enforce page caps over shaped
 * rows, folding ladder part-drops into each row's droppedPartCount.
 */
export function enforcePageBudget(rows: MessageWithParts[], targetID?: string): MessageWithParts[] {
  const messages = rows.map((r) => r.info)
  const parts: Record<string, Part[]> = {}
  const droppedParts: Record<string, number> = {}
  for (const r of rows) {
    parts[r.info.id] = r.parts
    if (r.droppedPartCount) droppedParts[r.info.id] = r.droppedPartCount
  }
  const result = enforceBudget(
    { messages, parts, droppedParts },
    { mode: "page", direction: "oldest-first", exemptIDs: targetID ? new Set([targetID]) : undefined },
  )
  const infoById = new Map(result.messages.map((m) => [m.id, m]))
  return rows.map((r) => ({
    info: infoById.get(r.info.id) ?? r.info,
    parts: result.parts[r.info.id] ?? [],
    droppedPartCount: result.droppedParts[r.info.id] ?? 0,
  }))
}

/** v1 fallback carrier (#331 §4): id+time only, never store-counted. */
export function toCarrier(row: MessageWithParts, sessionID: string): MessageWithParts {
  return {
    info: { id: row.info.id, sessionID, role: row.info.role, time: { created: row.info.time.created } },
    parts: [],
  }
}

/** Fallback load-older refusal: estimated wire bytes over 32 MiB (§4). */
export function fallbackLoadOlderRefused(messages: Message[], parts: Record<string, Part[]>): boolean {
  return estimateWindowWireBytes(messages, parts) > FALLBACK_REFUSAL_BYTES
}

// ---------------------------------------------------------------------------
// SSE mutation seam (#331 §4/§5): pure window+counter transition shared by
// the sessions store handleEvent and the A6 counter property test.
// ---------------------------------------------------------------------------

export interface SseEventLike {
  type: string
  properties?: Record<string, unknown>
}

export interface SseMutateResult {
  messages: Message[]
  parts: Record<string, Part[]>
  droppedParts: Record<string, number>
  hasMore: boolean
  olderCursor: string | null
  historyLimited: HistoryLimited
  counter: RetentionCounter
  touchedID: string | null
  changed: boolean
}

export function sseMutate(window: MessageWindowState, counter: RetentionCounter, event: SseEventLike): SseMutateResult {
  const props = event.properties ?? {}
  let messages = window.messages
  let parts = window.parts
  let droppedParts: Record<string, number> = { ...(window.droppedParts ?? {}) }
  let hasMore = window.hasMore
  let olderCursor = window.olderCursor
  let historyLimited: HistoryLimited = window.historyLimited ?? null
  let nextCounter = counter
  let touchedID: string | null = null
  let changed = false

  switch (event.type) {
    case "message.updated": {
      const message = (props.info ?? props.message) as Message | undefined
      if (!message) break
      touchedID = message.id
      const existing = messages.find((m) => m.id === message.id)
      const merged = mergeIncomingMessage(messages, message)
      messages = merged.messages
      changed = true
      if (existing) {
        nextCounter = applyCounterMutation(nextCounter, {
          kind: "info-replace",
          oldInfoChars: infoRetainedChars(existing),
          newInfoChars: infoRetainedChars(message),
          oldInfoNodes: infoRetainedNodes(existing),
          newInfoNodes: infoRetainedNodes(message),
        })
      } else if (merged.resolvedTempID) {
        const tempID = merged.resolvedTempID
        const tempInfo = window.messages.find((m) => m.id === tempID)
        const tempParts = parts[tempID] ?? []
        nextCounter = applyCounterMutation(nextCounter, {
          kind: "temp-resolve",
          tempChars:
            (tempInfo ? infoRetainedChars(tempInfo) : 0) + tempParts.reduce((a, p) => a + partRetainedChars(p), 0),
          tempParts: tempParts.length,
          tempNodes:
            (tempInfo ? infoRetainedNodes(tempInfo) : 0) + tempParts.reduce((a, p) => a + partRetainedNodes(p), 0),
          newInfoChars: infoRetainedChars(message),
          newInfoNodes: infoRetainedNodes(message),
        })
        const nextParts = { ...parts }
        delete nextParts[tempID]
        parts = nextParts
        delete droppedParts[tempID]
      } else {
        nextCounter = applyCounterMutation(nextCounter, {
          kind: "message-add",
          infoChars: infoRetainedChars(message),
          infoNodes: infoRetainedNodes(message),
        })
      }
      break
    }
    case "message.part.updated": {
      const part = props.part as Part | undefined
      if (!part) break
      touchedID = part.messageID
      const list = parts[part.messageID] ?? []
      const idx = list.findIndex((p) => p.id === part.id)
      if (idx !== -1) {
        const old = list[idx]
        const nextList = list.slice()
        nextList[idx] = part
        parts = { ...parts, [part.messageID]: nextList }
        nextCounter = applyCounterMutation(nextCounter, {
          kind: "part-replace",
          oldChars: partRetainedChars(old),
          newChars: partRetainedChars(part),
          oldNodes: partRetainedNodes(old),
          newNodes: partRetainedNodes(part),
        })
        changed = true
      } else if (list.length >= PARTS_PER_MESSAGE_CAP) {
        // 256-parts cap (§2.3): dropped, counted, counter unchanged.
        droppedParts[part.messageID] = (droppedParts[part.messageID] ?? 0) + 1
        changed = true
      } else {
        parts = { ...parts, [part.messageID]: [...list, part] }
        nextCounter = applyCounterMutation(nextCounter, {
          kind: "part-add",
          chars: partRetainedChars(part),
          nodes: partRetainedNodes(part),
        })
        changed = true
      }
      break
    }
    case "message.part.delta": {
      const { messageID, partID, field, delta } = props as {
        messageID?: string
        partID?: string
        field?: string
        delta?: string
      }
      if (!messageID || !partID || !field || typeof delta !== "string") break
      touchedID = messageID
      const list = parts[messageID]
      if (!list) break
      const r = applyPartDelta(list, partID, field, delta)
      if (!r.changed) break
      parts = { ...parts, [messageID]: r.parts }
      nextCounter = applyCounterMutation(nextCounter, {
        kind: "delta",
        netDelta: r.netDelta,
        createdField: r.createdField,
        fieldLength: field.length,
        nodeDelta: r.nodeDelta,
      })
      changed = true
      break
    }
    case "message.removed": {
      const messageID = props.messageID as string | undefined
      if (!messageID) break
      touchedID = messageID
      const info = messages.find((m) => m.id === messageID)
      const list = parts[messageID] ?? []
      if (!info && list.length === 0 && !(messageID in droppedParts)) break
      nextCounter = applyCounterMutation(nextCounter, {
        kind: "message-removed",
        chars: (info ? infoRetainedChars(info) : 0) + list.reduce((a, p) => a + partRetainedChars(p), 0),
        parts: list.length,
        nodes: (info ? infoRetainedNodes(info) : 0) + list.reduce((a, p) => a + partRetainedNodes(p), 0),
      })
      messages = messages.filter((m) => m.id !== messageID)
      const nextParts = { ...parts }
      delete nextParts[messageID]
      parts = nextParts
      delete droppedParts[messageID]
      changed = true
      break
    }
    default:
      break
  }

  if (
    changed &&
    (nextCounter.chars > STORE_CHAR_BUDGET ||
      nextCounter.nodes > STORE_NODE_BUDGET ||
      nextCounter.parts > STORE_PARTS_CAP ||
      messages.length > ROW_CEILING)
  ) {
    const enforced = enforceBudget(
      { messages, parts, droppedParts, hasMore, olderCursor, historyLimited },
      {
        mode: "store",
        direction: "oldest-first",
        protectedIDs: touchedID ? new Set([touchedID]) : undefined,
      },
    )
    messages = enforced.messages
    parts = enforced.parts
    droppedParts = enforced.droppedParts
    hasMore = enforced.hasMore
    olderCursor = enforced.olderCursor
    historyLimited = enforced.historyLimited
    nextCounter = enforced.counter
  }

  return { messages, parts, droppedParts, hasMore, olderCursor, historyLimited, counter: nextCounter, touchedID, changed }
}

interface ResolvedWindow {
  messages: Message[]
  parts: Record<string, Part[]>
  droppedParts: Record<string, number>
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
  droppedById?: ReadonlyMap<string, number>,
  commitDropped?: Record<string, number>,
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
  const droppedParts: Record<string, number> = {}
  for (const real of sortedReals) {
    parts[real.id] = reals.get(real.id)?.parts ?? []
    // Fetched copy wins -> its count; commit copy wins -> commit-time count.
    const count = droppedById?.get(real.id) ?? commitDropped?.[real.id] ?? 0
    if (count > 0) droppedParts[real.id] = count
  }
  for (const temp of pendingTemps) {
    parts[temp.id] = commitParts[temp.id] ?? []
    const count = commitDropped?.[temp.id] ?? 0
    if (count > 0) droppedParts[temp.id] = count
  }
  // Resolved temps are gone from `messages`, so their parts are dropped.
  return { messages, parts, droppedParts }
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
    const droppedById = new Map<string, number>()
    for (const item of fetched) {
      const id = item.info.id
      if (!reals.has(id)) continue
      if (flight.touched.has(id) && loadedIds.has(id)) continue // commit copy wins
      if (flight.touched.has(id) && state.parts[id]) continue // live SSE parts win
      droppedById.set(id, item.droppedPartCount ?? 0)
    }
    const assembled = assembleWindow(reals, temps, state.parts, newlySeen, droppedById, state.droppedParts)

    const baseHasMore = mode === "merge" && loadedReals.length > 0 ? state.hasMore : nextCursor !== null
    const baseCursor = mode === "merge" && loadedReals.length > 0 ? state.olderCursor : nextCursor
    const enforced = enforceBudget(
      {
        messages: assembled.messages,
        parts: assembled.parts,
        droppedParts: assembled.droppedParts,
        hasMore: baseHasMore,
        olderCursor: baseCursor,
        historyLimited: mode === "merge" ? (state.historyLimited ?? null) : null,
      },
      { mode: "store", direction: "oldest-first", protectedIDs: flight.touched },
    )
    return {
      kind: mode,
      messages: enforced.messages,
      parts: enforced.parts,
      hasMore: enforced.hasMore,
      olderCursor: enforced.olderCursor,
      droppedParts: enforced.droppedParts,
      historyLimited: enforced.historyLimited,
      stubbedCount: enforced.stubbedCount,
    }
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

  const droppedById = new Map<string, number>()
  const pageIDs = new Set<string>()
  for (const item of pageSorted) {
    const id = item.info.id
    if (!reals.has(id) || loadedIds.has(id)) continue
    pageIDs.add(id)
    if (flight.touched.has(id) && state.parts[id]) continue
    droppedById.set(id, item.droppedPartCount ?? 0)
  }
  const assembled = assembleWindow(reals, temps, state.parts, newlySeen, droppedById, state.droppedParts)
  const enforced = enforceBudget(
    {
      messages: assembled.messages,
      parts: assembled.parts,
      droppedParts: assembled.droppedParts,
      hasMore: page.nextCursor !== null,
      olderCursor: page.nextCursor,
      historyLimited: state.historyLimited ?? null,
    },
    {
      mode: "store",
      direction: "newest-first",
      protectedIDs: new Set([...flight.touched, ...pageIDs]),
    },
  )
  return {
    kind: "commit",
    messages: enforced.messages,
    parts: enforced.parts,
    hasMore: enforced.hasMore,
    olderCursor: enforced.olderCursor,
    addedCount,
    droppedParts: enforced.droppedParts,
    historyLimited: enforced.historyLimited,
    stubbedCount: enforced.stubbedCount,
  }
}

/**
 * Plan a Load-full hydration commit (#331 §2.4): fetched copies replace
 * the target and any stubbed loaded messages; other loaded copies keep
 * theirs; N1 touched wins; removed dropped. The target is absolutely
 * exempt from enforcement on this commit (livelock fix).
 */
export function planHydrate(
  state: MessageWindowState,
  page: FetchedPage,
  targetID: string,
  flight: FlightSets,
): HydrateDecision {
  const loadedReals = realMessages(state.messages)
  const loadedIds = new Set(loadedReals.map((m) => m.id))
  const temps = state.messages.filter(isTempMessage)
  const fetchedById = new Map<string, MessageWithParts>()
  for (const item of page.messages) {
    if (!flight.removed.has(item.info.id)) fetchedById.set(item.info.id, item)
  }
  if (!fetchedById.has(targetID)) return { kind: "not-found" }

  const reals = new Map<string, MessageWithParts>()
  const droppedById = new Map<string, number>()
  for (const loaded of loadedReals) {
    if (flight.removed.has(loaded.id)) continue
    reals.set(loaded.id, commitEntry(state, loaded))
  }
  const newlySeen: Message[] = []
  const fetchedSorted = [...fetchedById.values()].sort((a, b) => compareMessages(a.info, b.info))
  for (const item of fetchedSorted) {
    const id = item.info.id
    const loadedParts = state.parts[id] ?? []
    const hasStub = loadedParts.some(isStub)
    const replace = id === targetID || hasStub || !loadedIds.has(id)
    if (!replace) continue
    if (flight.touched.has(id) && loadedIds.has(id)) continue
    reals.set(id, item)
    droppedById.set(id, item.droppedPartCount ?? 0)
    if (!loadedIds.has(id)) newlySeen.push(item.info)
  }

  const assembled = assembleWindow(reals, temps, state.parts, newlySeen, droppedById, state.droppedParts)
  const enforced = enforceBudget(
    {
      messages: assembled.messages,
      parts: assembled.parts,
      droppedParts: assembled.droppedParts,
      hasMore: state.hasMore,
      olderCursor: state.olderCursor,
      historyLimited: state.historyLimited ?? null,
    },
    {
      mode: "store",
      direction: "oldest-first",
      protectedIDs: flight.touched,
      exemptIDs: new Set([targetID]),
    },
  )
  return {
    kind: "commit",
    messages: enforced.messages,
    parts: enforced.parts,
    droppedParts: enforced.droppedParts,
    historyLimited: enforced.historyLimited,
    stubbedCount: enforced.stubbedCount,
  }
}
