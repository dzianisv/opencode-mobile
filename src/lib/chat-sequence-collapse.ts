// Pure sequence-collapse logic for Ultra Compact chat (issue #360,
// docs/ultra-compact-chat.md). No React/RN imports: formation, aggregation,
// the expansion/window reducer, height version/estimate, and a11y label
// composition are all derived here so they are testable with plain
// `node --test` like chat-activity-group.ts. Rendering lives in
// src/components/chat/SequenceRow.tsx; list wiring in app/session/[id].tsx.
//
// A run of >= 2 consecutive collapsible assistant messages (no visible
// text/file, no failure, no hydration affordance) becomes one sequence
// summary row. Errors split runs and are never inside a collapsed row;
// session data is untouched — indexes here carry ids/booleans only.

import {
  formatGroupDuration,
  summarizeActivity,
  type ActivityPartLike,
  type ActivitySummary,
} from "./chat-activity-group.ts"

export interface SequencePartLike extends ActivityPartLike {
  mime?: string
  url?: string
  truncated?: unknown
}

export interface SequenceMessageLike {
  id: string
  role: string
  time?: { completed?: number }
  error?: { message?: string } | null
}

export interface SequenceRowLike<M, P> {
  message: M
  parts: P
}

export interface SequenceSummary {
  steps: number
  actions: number
  edits: number
  commands: number
  reads: number
  unnamed: number
  /** Members carrying reasoning (reasoning counts once per member). */
  reasoningMembers: number
  hasReasoning: boolean
  /** Category sub-line present (any named category or reasoning). */
  hasSubline: boolean
  durationMs: number | null
  duration: string | null
  firstStart: number | null
  lastEnd: number | null
  /** Any member streaming (!time.completed) or with a running tool. */
  live: boolean
  runningTitle: string | null
  runningStart: number | null
}

export type DisplayRow<M, P> =
  | { kind: "message"; key: string; row: SequenceRowLike<M, P> }
  | {
      kind: "sequence"
      key: string
      members: SequenceRowLike<M, P>[]
      summary: SequenceSummary
    }

export const SEQUENCE_WINDOW = 20

export function messageRowKey(messageId: string): string {
  return `msg:${messageId}`
}

export function sequenceRowKey(oldestMemberId: string): string {
  return `seq:${oldestMemberId}`
}

/**
 * Collapsible iff the message produced no visible output and carries no
 * failure or hydration affordance (design §4.1). Reasoning text does not
 * block (it is activity, folded behind the member chip on expansion);
 * zero-activity messages are collapsible.
 */
export function isCollapsibleMessage(
  message: SequenceMessageLike,
  parts: readonly SequencePartLike[],
  droppedCount = 0,
): boolean {
  if (message.role !== "assistant") return false
  if (droppedCount > 0) return false
  if (message.error?.message) return false
  const activityCount = summarizeActivity(parts).count
  for (const part of parts) {
    if (part.type === "text") {
      if (part.truncated) return false
      if ((part.text ?? "").trim().length > 0) return false
    } else if (part.type === "file") {
      if (part.mime?.startsWith("image/") && part.url) return false
      if (!part.url && part.truncated) return false
    } else if (part.type === "tool") {
      if (part.state?.status === "error") return false
    } else if (part.type === "reasoning") {
      // At activity 0 reasoning renders outside any chip, so a truncated
      // reasoning part's Load row would be stranded. At activity >= 1 it
      // renders inside the member chip on expansion, Load reachable.
      if (activityCount === 0 && part.truncated) return false
    }
    // The eight unrendered part types and non-image files with a url
    // render no Load affordance and never block.
  }
  return true
}

// Per-member summaries memoized by parts-array identity (WeakMap, so
// entries are collected with the parts — no unbounded Map).
const memberSummaryCache = new WeakMap<object, ActivitySummary>()

function memberSummary(parts: readonly SequencePartLike[]): ActivitySummary {
  const cached = memberSummaryCache.get(parts as object)
  if (cached) return cached
  const summary = summarizeActivity(parts)
  memberSummaryCache.set(parts as object, summary)
  return summary
}

/** Aggregate member summaries into the sequence summary row (§4.3). */
export function summarizeSequence<M extends SequenceMessageLike, P extends readonly SequencePartLike[]>(
  members: readonly SequenceRowLike<M, P>[],
): SequenceSummary {
  let actions = 0
  let edits = 0
  let commands = 0
  let reads = 0
  let unnamed = 0
  let reasoningMembers = 0
  let firstStart: number | null = null
  let lastEnd: number | null = null
  let runningTitle: string | null = null
  let runningStart: number | null = null
  let live = false
  for (const member of members) {
    const summary = memberSummary(member.parts)
    actions += summary.count
    edits += summary.edits
    commands += summary.commands
    reads += summary.reads
    unnamed += summary.unnamed
    if (summary.hasReasoning) reasoningMembers++
    if (summary.firstStart !== null) {
      firstStart = firstStart === null ? summary.firstStart : Math.min(firstStart, summary.firstStart)
    }
    if (summary.lastEnd !== null) {
      lastEnd = lastEnd === null ? summary.lastEnd : Math.max(lastEnd, summary.lastEnd)
    }
    if (!member.message.time?.completed || summary.running) live = true
    if (summary.runningTitle !== null) {
      // Latest start wins; ties go to the later member; missing start = 0
      // (shipped summarizeActivity behavior).
      const start = summary.runningStart ?? 0
      if (runningStart === null || start >= runningStart) {
        runningStart = start
        runningTitle = summary.runningTitle
      }
    }
  }
  const durationMs =
    firstStart !== null && lastEnd !== null && lastEnd >= firstStart ? lastEnd - firstStart : null
  return {
    steps: members.length,
    actions,
    edits,
    commands,
    reads,
    unnamed,
    reasoningMembers,
    hasReasoning: reasoningMembers > 0,
    hasSubline: edits + commands + reads > 0 || reasoningMembers > 0,
    durationMs,
    duration: durationMs === null ? null : formatGroupDuration(durationMs),
    firstStart,
    lastEnd,
    live,
    runningTitle,
    runningStart,
  }
}

type CacheEntry<M, P> =
  | { kind: "message"; row: SequenceRowLike<M, P>; dropped: number; display: DisplayRow<M, P> }
  | {
      kind: "sequence"
      members: SequenceRowLike<M, P>[]
      dropped: number[]
      display: DisplayRow<M, P>
    }

/**
 * Formation over oldest-first rows (§4.2/§6). Every display row —
 * message wrappers included — is referentially stable while its inputs
 * (row identities + each member's dropped count) are unchanged, so a
 * streamed token elsewhere mints no new row objects. `cache` is
 * caller-owned and pruned to live display keys each build.
 */
export function collapseSequences<M extends SequenceMessageLike, P extends readonly SequencePartLike[]>(
  rowsOldestFirst: readonly SequenceRowLike<M, P>[],
  droppedById: Readonly<Record<string, number>>,
  cache: Map<string, unknown> = new Map(),
): DisplayRow<M, P>[] {
  const out: DisplayRow<M, P>[] = []
  const liveKeys = new Set<string>()
  const collapsible = rowsOldestFirst.map((row) =>
    isCollapsibleMessage(row.message, row.parts, droppedById[row.message.id] ?? 0),
  )

  const messageDisplay = (row: SequenceRowLike<M, P>): DisplayRow<M, P> => {
    const key = messageRowKey(row.message.id)
    const dropped = droppedById[row.message.id] ?? 0
    liveKeys.add(key)
    const prev = cache.get(key) as CacheEntry<M, P> | undefined
    if (prev?.kind === "message" && prev.row === row && prev.dropped === dropped) return prev.display
    const display: DisplayRow<M, P> = { kind: "message", key, row }
    cache.set(key, { kind: "message", row, dropped, display } satisfies CacheEntry<M, P>)
    return display
  }

  let i = 0
  while (i < rowsOldestFirst.length) {
    if (!collapsible[i]) {
      out.push(messageDisplay(rowsOldestFirst[i]))
      i++
      continue
    }
    let j = i
    while (j < rowsOldestFirst.length && collapsible[j]) j++
    const run = rowsOldestFirst.slice(i, j)
    if (run.length < 2) {
      out.push(messageDisplay(run[0]))
      i = j
      continue
    }
    const key = sequenceRowKey(run[0].message.id)
    const dropped = run.map((row) => droppedById[row.message.id] ?? 0)
    liveKeys.add(key)
    const prev = cache.get(key) as CacheEntry<M, P> | undefined
    if (
      prev?.kind === "sequence" &&
      prev.members.length === run.length &&
      prev.members.every((member, index) => member === run[index]) &&
      prev.dropped.every((count, index) => count === dropped[index])
    ) {
      out.push(prev.display)
    } else {
      const display: DisplayRow<M, P> = {
        kind: "sequence",
        key,
        members: run,
        summary: summarizeSequence(run),
      }
      cache.set(key, { kind: "sequence", members: run, dropped, display } satisfies CacheEntry<M, P>)
      out.push(display)
    }
    i = j
  }
  for (const key of cache.keys()) {
    if (!liveKeys.has(key)) cache.delete(key)
  }
  return out
}

/** Message wrappers for non-ultra modes: same namespaced keys, no collapse. */
export function messageDisplayRows<M extends SequenceMessageLike, P>(
  rows: readonly SequenceRowLike<M, P>[],
  cache?: Map<string, unknown>,
): DisplayRow<M, P>[] {
  return rows.map((row) => {
    const key = messageRowKey(row.message.id)
    const prev = cache?.get(key) as { row?: SequenceRowLike<M, P>; display?: DisplayRow<M, P> } | undefined
    if (prev?.row === row && prev.display) return prev.display
    const display: DisplayRow<M, P> = { kind: "message", key, row }
    cache?.set(key, { row, display })
    return display
  })
}

// --- ID-only sequence index + expansion/window reducer (§4.4) ----------

export interface SequenceIndexEntry {
  key: string
  memberIds: string[]
  total: number
  live: boolean
}

export interface SequenceIndex {
  /** Oldest-first message ids. */
  messageIds: string[]
  /** Per-message collapsible flag (distinguishes a lone collapsible
   *  blocker from an exited non-collapsible member in assignment). */
  collapsible: Record<string, boolean>
  sequences: SequenceIndexEntry[]
}

export function buildSequenceIndex<M extends SequenceMessageLike, P extends readonly SequencePartLike[]>(
  displayRowsOldestFirst: readonly DisplayRow<M, P>[],
  rowsOldestFirst: readonly SequenceRowLike<M, P>[],
  droppedById: Readonly<Record<string, number>>,
): SequenceIndex {
  const collapsible: Record<string, boolean> = {}
  for (const row of rowsOldestFirst) {
    collapsible[row.message.id] = isCollapsibleMessage(row.message, row.parts, droppedById[row.message.id] ?? 0)
  }
  return {
    messageIds: rowsOldestFirst.map((row) => row.message.id),
    collapsible,
    sequences: displayRowsOldestFirst
      .filter((row): row is Extract<DisplayRow<M, P>, { kind: "sequence" }> => row.kind === "sequence")
      .map((row) => ({
        key: row.key,
        memberIds: row.members.map((member) => member.message.id),
        total: row.members.length,
        live: row.summary.live,
      })),
  }
}

export interface SequenceEntry {
  expanded: boolean
  windowAnchor: "head" | "tail" | null
  targetWindowCount: number
  mountedCount: number
  total: number
  live: boolean
}

export interface AnchorState {
  memberId: string
  rowKey: string
  prevId: string | null
  nextId: string | null
  anchoredInUltra: boolean
}

export interface SequenceState {
  mode: "ultra" | "other"
  mountedCells: Set<string>
  sequenceIndex: SequenceIndex | null
  lastUltraIndex: SequenceIndex | null
  sequences: Map<string, SequenceEntry>
  anchor: AnchorState | null
  nav: AnchorState | null
}

export type SequenceEvent =
  | { type: "membership"; nextIndex: SequenceIndex }
  | { type: "toggle"; key: string }
  | { type: "showMore"; key: string }
  | { type: "stagingTick"; key: string }
  | { type: "cellMounted"; key: string }
  | { type: "cellUnmounted"; key: string }
  | { type: "modeEnter"; nextIndex: SequenceIndex }
  | { type: "modeExit"; toMode: string }
  | { type: "anchorUpdate"; memberId: string; rowKey: string; prevId: string | null; nextId: string | null }
  | { type: "navUpdate"; memberId: string; rowKey: string; prevId: string | null; nextId: string | null }
  | { type: "sessionReset"; mode: string }

function normalizeMode(mode: string): "ultra" | "other" {
  return mode === "ultra" ? "ultra" : "other"
}

export function initialSequenceState(mode: string): SequenceState {
  return {
    mode: normalizeMode(mode),
    mountedCells: new Set(),
    sequenceIndex: null,
    lastUltraIndex: null,
    sequences: new Map(),
    anchor: null,
    nav: null,
  }
}

function clampTarget(target: number, total: number): number {
  return Math.min(Math.max(target, SEQUENCE_WINDOW), Math.max(total, SEQUENCE_WINDOW))
}

function indexSignature(index: SequenceIndex | null): string {
  if (!index) return ""
  return JSON.stringify([
    index.messageIds,
    index.messageIds.map((id) => (index.collapsible[id] ? 1 : 0)),
    index.sequences.map((seq) => [seq.key, seq.memberIds, seq.live ? 1 : 0]),
  ])
}

function containingRowKey(index: SequenceIndex, memberId: string): string {
  const seq = index.sequences.find((entry) => entry.memberIds.includes(memberId))
  return seq ? seq.key : messageRowKey(memberId)
}

function neighbors(index: SequenceIndex, memberId: string): { prevId: string | null; nextId: string | null } {
  const at = index.messageIds.indexOf(memberId)
  return {
    prevId: at > 0 ? index.messageIds[at - 1] : null,
    nextId: at >= 0 && at < index.messageIds.length - 1 ? index.messageIds[at + 1] : null,
  }
}

function mapAnchor(
  anchor: AnchorState | null,
  prevIndex: SequenceIndex | null,
  nextIndex: SequenceIndex,
): AnchorState | null {
  if (!anchor) return null
  const present = new Set(nextIndex.messageIds)
  const settle = (memberId: string): AnchorState => ({
    memberId,
    rowKey: containingRowKey(nextIndex, memberId),
    ...neighbors(nextIndex, memberId),
    anchoredInUltra: true,
  })
  if (present.has(anchor.memberId)) return settle(anchor.memberId)
  if (anchor.anchoredInUltra && prevIndex) {
    // Fallback scans old-order neighbors by member identity, increasing
    // distance, newer first at each distance — never numeric row index.
    const at = prevIndex.messageIds.indexOf(anchor.memberId)
    if (at >= 0) {
      for (let distance = 1; distance < prevIndex.messageIds.length; distance++) {
        const newer = prevIndex.messageIds[at + distance]
        if (newer && present.has(newer)) return settle(newer)
        const older = prevIndex.messageIds[at - distance]
        if (older && present.has(older)) return settle(older)
      }
    }
  } else {
    if (anchor.nextId && present.has(anchor.nextId)) return settle(anchor.nextId)
    if (anchor.prevId && present.has(anchor.prevId)) return settle(anchor.prevId)
  }
  if (nextIndex.messageIds.length === 0) return null
  const newest = nextIndex.messageIds[nextIndex.messageIds.length - 1]
  const seq = nextIndex.sequences.find((entry) => entry.memberIds.includes(newest))
  return settle(seq ? seq.memberIds[0] : newest)
}

/** Anchor-end mounted subset member ids for an entry over `memberIds`. */
export function mountedMemberIds(memberIds: readonly string[], entry: SequenceEntry | undefined): string[] {
  if (!entry || !entry.expanded || entry.mountedCount <= 0) return []
  const count = Math.min(entry.mountedCount, memberIds.length)
  return entry.windowAnchor === "tail" ? memberIds.slice(memberIds.length - count) : memberIds.slice(0, count)
}

export function mountedSequenceMembers<T>(members: readonly T[], entry: SequenceEntry | undefined): T[] {
  if (!entry || !entry.expanded || entry.mountedCount <= 0) return []
  const count = Math.min(entry.mountedCount, members.length)
  return entry.windowAnchor === "tail" ? members.slice(members.length - count) : members.slice(0, count)
}

export function showMoreState(entry: SequenceEntry | undefined): { visible: boolean; remaining: number } {
  if (!entry || !entry.expanded) return { visible: false, remaining: 0 }
  const remaining = Math.max(0, entry.total - entry.mountedCount)
  return { visible: entry.mountedCount === entry.targetWindowCount && entry.targetWindowCount < entry.total, remaining }
}

/**
 * Reconcile sequence state onto a new index: assignment (each stateful
 * predecessor maps to exactly one next run) -> winner selection
 * (expanded predecessors first, older wins; then collapsed retained,
 * older wins) -> anchor/nav mapping -> pruning. Mounted counts follow
 * the pre-transition cell-existence rule: a resulting key whose cell
 * was already mounted keeps a subset with at most 20 newly mounting
 * members; otherwise mountedCount resets to 0 until cellMounted.
 */
function reconcile(
  state: SequenceState,
  prevIndex: SequenceIndex | null,
  nextIndex: SequenceIndex,
): SequenceState {
  const prevSequences = prevIndex?.sequences ?? []
  const nextByMember = new Map<string, SequenceIndexEntry>()
  for (const seq of nextIndex.sequences) {
    for (const id of seq.memberIds) nextByMember.set(id, seq)
  }
  const present = new Set(nextIndex.messageIds)

  // Assignment: scan previous members in order; deleted and exited
  // non-collapsible members are skipped, a still-collapsible lone
  // member blocks inheritance.
  const candidates = new Map<string, { seq: SequenceIndexEntry; entry: SequenceEntry; order: number }[]>()
  prevSequences.forEach((prevSeq, order) => {
    const entry = state.sequences.get(prevSeq.key)
    if (!entry) return
    for (const memberId of prevSeq.memberIds) {
      if (!present.has(memberId)) continue
      const candidate = nextByMember.get(memberId)
      if (candidate) {
        const list = candidates.get(candidate.key) ?? []
        list.push({ seq: prevSeq, entry, order })
        candidates.set(candidate.key, list)
        return
      }
      if (nextIndex.collapsible[memberId]) return // lone collapsible blocks
      // Exited non-collapsible member: keep scanning.
    }
  })

  const sequences = new Map<string, SequenceEntry>()
  const mountedCells = new Set(
    [...state.mountedCells].filter((key) => nextIndex.sequences.some((seq) => seq.key === key)),
  )
  for (const nextSeq of nextIndex.sequences) {
    const list = candidates.get(nextSeq.key)
    if (!list || list.length === 0) continue
    const winner = [...list].sort((a, b) => {
      if (a.entry.expanded !== b.entry.expanded) return a.entry.expanded ? -1 : 1
      return a.order - b.order
    })[0]
    const entry: SequenceEntry = {
      ...winner.entry,
      total: nextSeq.total,
      live: nextSeq.live,
      targetWindowCount: clampTarget(winner.entry.targetWindowCount, nextSeq.total),
      mountedCount: 0,
    }
    if (entry.expanded && state.mode === "ultra" && mountedCells.has(nextSeq.key)) {
      // Previously mounted in THIS cell (the resulting key's cell), which
      // may be the loser's cell on a merge.
      const prevCellSeq = prevSequences.find((seq) => seq.key === nextSeq.key)
      const prevCellEntry = prevCellSeq ? state.sequences.get(prevCellSeq.key) : undefined
      const prevMounted = new Set(
        prevCellSeq ? mountedMemberIds(prevCellSeq.memberIds, prevCellEntry) : [],
      )
      const cap = Math.min(entry.targetWindowCount, entry.total)
      let best = 0
      for (let size = 1; size <= cap; size++) {
        const subset =
          entry.windowAnchor === "tail"
            ? nextSeq.memberIds.slice(nextSeq.memberIds.length - size)
            : nextSeq.memberIds.slice(0, size)
        const newly = subset.filter((id) => !prevMounted.has(id)).length
        if (newly > SEQUENCE_WINDOW) break
        best = size
      }
      entry.mountedCount = best
    }
    sequences.set(nextSeq.key, entry)
  }

  return {
    ...state,
    mountedCells,
    sequences,
    sequenceIndex: nextIndex,
    anchor: mapAnchor(state.anchor, prevIndex, nextIndex),
    nav: mapAnchor(state.nav, prevIndex, nextIndex),
  }
}

export function sequenceStateReducer(state: SequenceState, event: SequenceEvent): SequenceState {
  switch (event.type) {
    case "sessionReset":
      return initialSequenceState(event.mode)
    case "anchorUpdate":
      return {
        ...state,
        anchor: {
          memberId: event.memberId,
          rowKey: event.rowKey,
          prevId: event.prevId,
          nextId: event.nextId,
          anchoredInUltra: state.mode === "ultra",
        },
      }
    case "navUpdate":
      return {
        ...state,
        nav: {
          memberId: event.memberId,
          rowKey: event.rowKey,
          prevId: event.prevId,
          nextId: event.nextId,
          anchoredInUltra: state.mode === "ultra",
        },
      }
    case "cellUnmounted": {
      const entry = state.sequences.get(event.key)
      if (!state.mountedCells.has(event.key) && (!entry || entry.mountedCount === 0)) return state
      const mountedCells = new Set(state.mountedCells)
      mountedCells.delete(event.key)
      const sequences = new Map(state.sequences)
      if (entry) sequences.set(event.key, { ...entry, mountedCount: 0 })
      return { ...state, mountedCells, sequences }
    }
    case "modeExit": {
      if (state.mode !== "ultra" || normalizeMode(event.toMode) !== "other") return state
      const sequences = new Map<string, SequenceEntry>()
      for (const [key, entry] of state.sequences) sequences.set(key, { ...entry, mountedCount: 0 })
      const remap = (anchor: AnchorState | null): AnchorState | null => {
        if (!anchor || !anchor.rowKey.startsWith("seq:")) return anchor
        const seq = state.sequenceIndex?.sequences.find((entry) => entry.key === anchor.rowKey)
        return seq ? { ...anchor, rowKey: messageRowKey(seq.memberIds[0]) } : anchor
      }
      return {
        ...state,
        mode: "other",
        mountedCells: new Set(),
        sequences,
        lastUltraIndex: state.sequenceIndex,
        anchor: remap(state.anchor),
        nav: remap(state.nav),
      }
    }
    case "modeEnter": {
      if (state.mode === "ultra") return state
      const entered: SequenceState = { ...state, mode: "ultra", mountedCells: new Set() }
      return reconcile(entered, state.lastUltraIndex ?? state.sequenceIndex, event.nextIndex)
    }
    default:
      break
  }
  // Remaining events are ultra-only no-ops outside ultra.
  if (state.mode !== "ultra") return state
  switch (event.type) {
    case "membership": {
      if (indexSignature(state.sequenceIndex) === indexSignature(event.nextIndex)) return state
      return reconcile(state, state.sequenceIndex, event.nextIndex)
    }
    case "cellMounted": {
      const seq = state.sequenceIndex?.sequences.find((entry) => entry.key === event.key)
      if (!seq || state.mountedCells.has(event.key)) return state
      const mountedCells = new Set(state.mountedCells)
      mountedCells.add(event.key)
      const sequences = new Map(state.sequences)
      const entry = sequences.get(event.key)
      if (entry?.expanded) {
        sequences.set(event.key, {
          ...entry,
          mountedCount: Math.min(SEQUENCE_WINDOW, entry.targetWindowCount, entry.total),
        })
      }
      return { ...state, mountedCells, sequences }
    }
    case "toggle": {
      const seq = state.sequenceIndex?.sequences.find((entry) => entry.key === event.key)
      if (!seq) return state
      const sequences = new Map(state.sequences)
      const prev = sequences.get(event.key) ?? {
        expanded: false,
        windowAnchor: null,
        targetWindowCount: SEQUENCE_WINDOW,
        mountedCount: 0,
        total: seq.total,
        live: seq.live,
      }
      if (prev.expanded) {
        sequences.set(event.key, { ...prev, expanded: false, mountedCount: 0, total: seq.total, live: seq.live })
      } else {
        const target = clampTarget(prev.targetWindowCount, seq.total)
        sequences.set(event.key, {
          ...prev,
          expanded: true,
          windowAnchor: prev.windowAnchor ?? (seq.live ? "tail" : "head"),
          targetWindowCount: target,
          mountedCount: state.mountedCells.has(event.key)
            ? Math.min(SEQUENCE_WINDOW, target, seq.total)
            : 0,
          total: seq.total,
          live: seq.live,
        })
      }
      return { ...state, sequences }
    }
    case "showMore": {
      const entry = state.sequences.get(event.key)
      if (
        !entry?.expanded ||
        !state.mountedCells.has(event.key) ||
        entry.mountedCount !== entry.targetWindowCount ||
        entry.targetWindowCount >= entry.total
      ) {
        return state
      }
      const target = Math.min(entry.total, entry.targetWindowCount + SEQUENCE_WINDOW)
      const sequences = new Map(state.sequences)
      sequences.set(event.key, {
        ...entry,
        targetWindowCount: target,
        mountedCount: Math.min(target, entry.mountedCount + SEQUENCE_WINDOW),
      })
      return { ...state, sequences }
    }
    case "stagingTick": {
      const entry = state.sequences.get(event.key)
      if (!entry?.expanded || !state.mountedCells.has(event.key)) return state
      const cap = Math.min(entry.targetWindowCount, entry.total)
      if (entry.mountedCount >= cap) return state
      const sequences = new Map(state.sequences)
      sequences.set(event.key, {
        ...entry,
        mountedCount: entry.mountedCount + Math.min(SEQUENCE_WINDOW, cap - entry.mountedCount),
      })
      return { ...state, sequences }
    }
    default:
      return state
  }
}

// --- Height version / estimate / row layout (§6, §4.3) -----------------

export interface SequenceHeightInput {
  expanded: boolean
  mountedMemberIds: readonly string[]
  /** Eventual show-more presence (target < total), expanded rows only. */
  eventualShowMore: boolean
  hasSubline: boolean
  memberSignatures?: Readonly<Record<string, string>>
  fontScale: number
  width: number
}

/**
 * Content-addressed height version: any height-relevant change changes
 * the version and invalidates to the estimate until re-measured; a stale
 * measurement from different content never drives offsets. Collapsed
 * rows exclude mounted members, show-more, and member signatures.
 */
/**
 * Record a member structural signature (§6): stored screen-level keyed
 * `msg:{id}` — the same key space sequenceHeightVersion looks up.
 * Returns the previous record unchanged when the signature is already
 * recorded, so report callbacks never churn renders.
 */
export function withMemberSignature(
  prev: Readonly<Record<string, string>>,
  messageId: string,
  signature: string,
): Readonly<Record<string, string>> {
  const key = messageRowKey(messageId)
  return prev[key] === signature ? prev : { ...prev, [key]: signature }
}

export function sequenceHeightVersion(input: SequenceHeightInput): string {
  // Header/collapsed text caps at 1.3x (§4.3); expanded member bubbles
  // scale raw, so the expanded version must use the uncapped scale or
  // fontScale 2 and 3 would share a stale measured height.
  if (!input.expanded) {
    return `c|${input.hasSubline ? 1 : 0}|${Math.min(input.fontScale, 1.3)}|${input.width}`
  }
  const scale = input.fontScale
  const signatures = input.mountedMemberIds.map(
    (id) => input.memberSignatures?.[messageRowKey(id)] ?? "default",
  )
  return [
    "e",
    input.mountedMemberIds.join(","),
    input.eventualShowMore ? 1 : 0,
    input.hasSubline ? 1 : 0,
    signatures.join(","),
    scale,
    input.width,
  ].join("|")
}

const SEQUENCE_ROW_PADDING_PX = 20
const SEQUENCE_LINE_PX = 18
export const SEQUENCE_SHOW_MORE_PX = 44

export function estimateSequenceHeaderPx(hasSubline: boolean, fontScale: number): number {
  const lines = hasSubline ? 2 : 1
  return Math.max(44, SEQUENCE_ROW_PADDING_PX + lines * SEQUENCE_LINE_PX * Math.min(fontScale, 1.3))
}

/**
 * Content-derived estimate: collapsed = header formula; expanded =
 * header + member estimates over the anchor-end target subset (not
 * mounted count, so staging never shifts offsets) + show-more height
 * when eventually present.
 */
export function estimateSequenceRowHeightPx(input: {
  expanded: boolean
  hasSubline: boolean
  fontScale: number
  memberEstimates?: readonly number[]
  eventualShowMore?: boolean
}): number {
  const header = estimateSequenceHeaderPx(input.hasSubline, input.fontScale)
  if (!input.expanded) return Math.round(header)
  const members = (input.memberEstimates ?? []).reduce((sum, value) => sum + value, 0)
  return Math.round(header + members + (input.eventualShowMore ? SEQUENCE_SHOW_MORE_PX : 0))
}

/**
 * Primary-line overflow priority (§4.3): live title ellipsizes first
 * (flex, 48dp minimum, no duration segment); completed rows hide the
 * duration segment before counts ellipsize.
 */
export function sequenceRowLayout(input: {
  /** Row width inside horizontal padding (the measured header width). */
  innerWidth: number
  /** Unconstrained (intrinsic) counts width — never the laid-out,
   *  already-shrunk width, or duration could never hide (§4.3). */
  countsWidth: number
  /** Unconstrained duration segment width, separator prefix included. */
  durationWidth: number
  live: boolean
  /** Leading indicator width (check 16, live spinner ~20, expanded
   *  completed header has none). Budgeted: it eats counts space. */
  indicatorWidth?: number
  chevronWidth?: number
}): { showDuration: boolean; titleMaxWidth: number } {
  const indicator = input.indicatorWidth ?? 0
  const chevron = input.chevronWidth ?? 16
  // Row chrome: indicator + its 8dp gap, chevron + its 8dp row gap.
  // Primary-line segments sit 6dp apart.
  const chrome = indicator + (indicator > 0 ? 8 : 0) + 8 + chevron
  if (input.live) {
    return {
      showDuration: false,
      titleMaxWidth: Math.max(48, input.innerWidth - chrome - input.countsWidth - 6),
    }
  }
  return {
    showDuration: chrome + input.countsWidth + 6 + input.durationWidth <= input.innerWidth,
    titleMaxWidth: 0,
  }
}

// --- Accessibility label composition (§4.3/§4.6) ------------------------

export const A11Y_SEGMENTS = ["lead", "steps", "actions", "state"] as const

export function isValidA11yOrder(order: unknown): order is string[] {
  if (!Array.isArray(order) || order.length !== A11Y_SEGMENTS.length) return false
  return A11Y_SEGMENTS.every((segment) => order.filter((entry) => entry === segment).length === 1)
}

/** Compose from plural-key segments through the localized order list;
 *  empty segments drop before joining (no separator ambiguity). */
export function composeSequenceA11yLabel(
  order: readonly string[],
  join: string,
  segments: Readonly<Record<string, string>>,
): string {
  return order
    .map((segment) => segments[segment] ?? "")
    .filter((segment) => segment.length > 0)
    .join(join)
}

/**
 * Map a display-row key across a formation/mode change by member
 * identity: seq -> containing row of its oldest member, msg -> its
 * containing row. Null when the member no longer exists.
 */
export function mapDisplayRowKey<M extends SequenceMessageLike, P>(
  prevRows: readonly DisplayRow<M, P>[],
  nextRows: readonly DisplayRow<M, P>[],
  key: string,
): string | null {
  if (nextRows.some((row) => row.key === key)) return key
  const prev = prevRows.find((row) => row.key === key)
  const memberId = prev?.kind === "sequence" ? prev.members[0]?.message.id : prev?.row.message.id
  if (!memberId) return null
  const containing = nextRows.find(
    (row) =>
      (row.kind === "message" && row.row.message.id === memberId) ||
      (row.kind === "sequence" && row.members.some((member) => member.message.id === memberId)),
  )
  return containing?.key ?? null
}

/** Adjacent message ids in oldest-first message order (§4.4 anchor/nav). */
export function messageNeighbors(
  messageIdsOldestFirst: readonly string[],
  memberId: string,
): { prevId: string | null; nextId: string | null } {
  const at = messageIdsOldestFirst.indexOf(memberId)
  return {
    prevId: at > 0 ? messageIdsOldestFirst[at - 1] : null,
    nextId:
      at >= 0 && at < messageIdsOldestFirst.length - 1 ? messageIdsOldestFirst[at + 1] : null,
  }
}

// --- Intra-cell anchor reference (AC8) -----------------------------------
// The scroll anchor's reference point is the anchored member's top edge
// when that member is mounted inside an expanded sequence, else the
// display row's top edge. Offsets here are measured from the cell's
// visual top (header first, members oldest-first below it); the caller
// converts to the inverted list's newest-edge coordinate as
// rowLength - intraTop (see anchorReferenceDelta in list-layout.ts).

export interface AnchorCellLayout {
  /** Header height including its bottom margin (measured or estimate). */
  headerHeight: number
  /** "Show more steps" height incl. margin when it sits above the
   *  members (tail-anchored), else 0. */
  showMoreAboveHeight: number
  mountedMemberIds: readonly string[]
  /** Per-member heights keyed `msg:{id}` (measured, estimate until then). */
  memberHeights: Readonly<Record<string, number>>
}

/** Intra-cell top offset of a mounted member, null when not mounted. */
export function sequenceMemberTopOffset(cell: AnchorCellLayout, memberId: string): number | null {
  let offset = cell.headerHeight + cell.showMoreAboveHeight
  for (const id of cell.mountedMemberIds) {
    if (id === memberId) return offset
    offset += cell.memberHeights[messageRowKey(id)] ?? 0
  }
  return null
}

/**
 * Member at an intra-cell offset (scroll-anchor capture, §6): the
 * mounted member whose span contains the offset; the header/show-more
 * area records the oldest mounted member, past the last member the
 * newest mounted. Null when nothing is mounted.
 */
export function anchoredMemberAtIntraOffset(
  cell: AnchorCellLayout,
  intraOffset: number,
): string | null {
  if (cell.mountedMemberIds.length === 0) return null
  let offset = cell.headerHeight + cell.showMoreAboveHeight
  if (intraOffset < offset) return cell.mountedMemberIds[0]
  for (const id of cell.mountedMemberIds) {
    const height = cell.memberHeights[messageRowKey(id)] ?? 0
    if (intraOffset < offset + height) return id
    offset += height
  }
  return cell.mountedMemberIds[cell.mountedMemberIds.length - 1]
}
