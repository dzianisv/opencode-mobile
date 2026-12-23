// Stable list metrics for the session transcript (issue #262).
//
// VirtualizedList's window update (`_updateCellsToRender`) calls setState
// synchronously from layout/scroll callbacks and bails only when the
// first/last window and render mask are unchanged. When the metrics it
// reads feed back and oscillate — per-token item-identity churn, measured
// frames shifting under index changes, sub-pixel layout jitter — nested
// updates cross React's 50-update guard ("Maximum update depth exceeded").
//
// The helpers here give the list a stable metrics source instead:
//   - row wrappers keep identity per message id while the message and its
//     parts are unchanged, so unchanged cells bail out of re-render;
//   - measured heights are cached by message id (never evicted on unmount,
//     so offsets cannot flip-flop as cells recycle) and only real changes
//     past a sub-pixel epsilon update the cache;
//   - getItemLayout offsets are monotonic prefix sums over that cache,
//     computed once per render pass, with a per-row content-derived
//     estimate for unmeasured rows (#262 round 2: an average-of-measured
//     estimate made every new measurement shift the offsets of all
//     unmeasured rows — estimate drift — so the window math kept moving
//     as cells mounted; a content-derived estimate moves only with its
//     own row's content, preserving the invariant while keeping huge
//     bubbles' first-measurement jump small).
//     Measured frames still win inside VirtualizedList for mounted cells;
//     this table covers unmounted and index-shifted cells deterministically.
//
// Dependency-free so it's testable under plain `node --test`.

export interface MessageRow<M, P> {
  message: M
  parts: P
}

// Deadband for measured heights, in pixels: a quantized height must move
// by more than this before list metrics change. Two pixels absorbs
// Yoga density snapping and fractional-height jitter (which can
// alternate the rounded value by 1px around a .5 boundary) while real
// content growth — a text line, an image aspect resolving — is far
// larger. Navigation settle uses exact measured frames, not this cache,
// so the deadband costs no landing precision.
export const HEIGHT_EPSILON_PX = 1.5

// Row height assumed before any cell has been measured. Only affects the
// first scrollToIndex landing and the initial window; the seek retry loop
// settles on real frames once the target mounts.
export const FALLBACK_MESSAGE_HEIGHT_PX = 120

const EMPTY_PARTS: readonly never[] = []

/**
 * Build the inverted (newest-first) row array for the transcript list,
 * reusing the cached wrapper object for every message whose message object
 * and parts array are both unchanged since the last build. The streaming
 * message gets a fresh wrapper each token (its parts array is replaced by
 * the store); every other row keeps identity, so VirtualizedList cell
 * renderers and memoized bubbles bail instead of re-rendering per token.
 *
 * `cache` is pruned to the live id set on every build.
 */
export function buildMessageRows<M extends { id: string }, P>(
  messages: readonly M[],
  partsById: Readonly<Record<string, P>> | undefined,
  cache: Map<string, MessageRow<M, P>>,
  keep: (message: M) => boolean,
): MessageRow<M, P>[] {
  const rows: MessageRow<M, P>[] = []
  const live = new Set<string>()
  for (const message of messages) {
    if (!keep(message)) continue
    // Duplicate ids must never emit duplicate cell keys (#357): two cells
    // keyed alike can drive the same native view into two parents, the
    // child-already-has-parent crash family. First occurrence wins — the
    // store keeps messages oldest-first and merge paths replace an
    // existing id in place, so the first slot is the canonical position;
    // parseMessages already resolves fetched duplicates last-wins before
    // they reach here. This guard makes key uniqueness hold by
    // construction for every other producer (SSE/page merges).
    if (live.has(message.id)) continue
    live.add(message.id)
    const parts = (partsById?.[message.id] ?? EMPTY_PARTS) as P
    const prev = cache.get(message.id)
    if (prev && prev.message === message && prev.parts === parts) {
      rows.push(prev)
      continue
    }
    const row: MessageRow<M, P> = { message, parts }
    cache.set(message.id, row)
    rows.push(row)
  }
  for (const id of cache.keys()) {
    if (!live.has(id)) cache.delete(id)
  }
  rows.reverse()
  return rows
}

/**
 * Record a cell's measured height. Returns true only on a real change:
 * a first measurement, or a move of the pixel-quantized height past the
 * epsilon. Quantizing first matters: raw fractional measurements can
 * alternate across the epsilon (100.3 then 99.7 against a cached 100.3
 * is a 0.6 move) and flip-flop the cache forever; rounded to whole
 * pixels both readings are 100, so only genuine content growth or
 * shrinkage moves list metrics. Callers schedule at most one deferred
 * layout-table rebuild when this returns true, so a layout callback can
 * never drive a synchronous setState cascade.
 */
export function recordMeasuredHeight(
  cache: Map<string, number>,
  id: string,
  height: number,
  epsilon: number = HEIGHT_EPSILON_PX,
): boolean {
  if (!Number.isFinite(height) || height <= 0) return false
  const quantized = Math.round(height)
  // A sub-0.5px height quantizes to 0, which would break the layout
  // table's every-length->0 invariant; it is not a measurement.
  if (quantized <= 0) return false
  const prev = cache.get(id)
  if (prev !== undefined && Math.abs(prev - quantized) <= epsilon) return false
  cache.set(id, quantized)
  return true
}

export interface LayoutTable {
  lengths: number[]
  offsets: number[]
  estimate: number
  totalLength: number
}

/**
 * Prefix-sum layout table over `ids` (list data order). Measured heights
 * come from the id cache; unmeasured rows use their per-row content
 * estimate when one is supplied, else the constant fallback estimate.
 * Estimates must NOT be derived from measured heights (#262 round 2):
 * an average-based estimate shifts every unmeasured row's offset on
 * each new measurement, so mounting cells moves the window boundary,
 * which mounts more cells — an unbounded feedback input to
 * VirtualizedList's window update. A per-row estimate derived only
 * from that row's own content preserves the invariant: it changes
 * only when the row's content changes (the same event class as its
 * measured height changing), never when another row measures. It
 * exists because a constant 120px estimate for a multi-thousand-pixel
 * bubble (a capped huge part, #331) makes the content size jump by
 * the full bubble height on first measurement, and the insert-jump
 * compensation then scrolls past content the reader never saw.
 * Offsets start at `leadingOffset` (content-container top padding) so
 * they line up with measured cell frames, and are monotonic because
 * every length is > 0. The table is a snapshot: it stays consistent
 * for a whole render pass even if layout callbacks record new heights
 * mid-commit.
 */
export function buildLayoutTable(
  ids: readonly string[],
  heights: ReadonlyMap<string, number>,
  leadingOffset: number,
  fallbackEstimate: number = FALLBACK_MESSAGE_HEIGHT_PX,
  estimates?: ReadonlyMap<string, number>,
): LayoutTable {
  const estimate = fallbackEstimate
  const lengths: number[] = []
  const offsets: number[] = []
  let offset = leadingOffset
  for (const id of ids) {
    const cached = heights.get(id)
    const seeded = estimates?.get(id)
    const length =
      cached !== undefined && cached > 0 ? cached : seeded !== undefined && seeded > 0 ? seeded : estimate
    lengths.push(length)
    offsets.push(offset)
    offset += length
  }
  return { lengths, offsets, estimate, totalLength: offset - leadingOffset }
}

/** getItemLayout-shaped lookup with monotonic out-of-range behavior. */
export function layoutForIndex(
  table: LayoutTable,
  index: number,
): { length: number; offset: number; index: number } {
  const count = table.lengths.length
  if (count === 0 || index < 0) {
    return { length: table.estimate, offset: 0, index }
  }
  if (index >= count) {
    const extra = index - count + 1
    return {
      length: table.estimate,
      offset: table.offsets[count - 1] + table.lengths[count - 1] + (extra - 1) * table.estimate,
      index,
    }
  }
  return { length: table.lengths[index], offset: table.offsets[index], index }
}

/**
 * Index of the row whose span contains `offset` (the first row ending
 * after it) — the viewport's newest-edge row in the inverted list.
 * Clamps to the last row past the end; 0 for an empty table.
 */
export function indexAtOffset(table: LayoutTable, offset: number): number {
  const count = table.lengths.length
  if (count === 0) return 0
  let lo = 0
  let hi = count - 1
  let found = count - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (table.offsets[mid] + table.lengths[mid] > offset) {
      found = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return found
}

/**
 * Load-older trigger from live scroll metrics (#331 parked-edge
 * recovery). The scroll-event engagement flag alone can deadlock:
 * a prepend or a fast fling can sample a distance-to-end past the
 * disengage threshold, the throttled trailing scroll event that
 * would re-engage at the edge never arrives, and at the pinned edge
 * further swipes produce no offset change and no scroll events —
 * paging stalls with older pages still on the server (hp5/hp7b).
 * This predicate is evaluated from refs (content size, offset,
 * viewport) on a timer, so it recovers without a scroll event:
 * within 1.5 viewports of the end always triggers; a reader parked
 * (offset stable across timer ticks) within 8 viewports triggers
 * too, covering a stale offset reading after a lost trailing event
 * while never prefetching for a reader parked mid-transcript.
 */
export function loadOlderDistTrigger(
  distToEndPx: number,
  viewportHeightPx: number,
  stableTicks: number,
  offsetPx: number,
): boolean {
  // No prefetch at rest at the newest end: the reader must have scrolled
  // toward older content at least once (offset > 0). Without this, a
  // short session whose content barely exceeds the viewport prefetches
  // older pages on open (hp4b spurious GET, run 47934540362).
  if (viewportHeightPx <= 0 || distToEndPx < 0 || offsetPx <= 0) return false
  if (distToEndPx < viewportHeightPx * 2.5) return true
  return stableTicks >= 2 && distToEndPx < viewportHeightPx * 8
}

/**
 * Whether the oldest loaded row is among the viewable rows (#331
 * hp5/hp7b chain stall, run 47966596556 diagnostics): distance-to-end
 * derived from content-size arithmetic overstates the true distance
 * by the cumulative row-height estimate error (measured: 8,095px /
 * 22 viewports on hp5, 19,719px / 55 viewports on hp7b with the
 * reader pinned at the native max offset), so every distance band
 * saw the reader far from the end and never fired. Viewability is
 * native-measured and immune to estimate error: when the oldest row
 * is on screen the reader is at the older edge by definition.
 * `viewableIndices` are data indices (newest first), so the oldest
 * loaded row is index totalCount - 1.
 */
export function isOldestRowViewable(
  viewableIndices: readonly number[],
  totalCount: number,
): boolean {
  if (totalCount <= 0) return false
  return viewableIndices.some((i) => i >= totalCount - 1)
}

/**
 * Reader intent to keep paging toward older messages (#331 hp7b,
 * run 48050495239): once any edge trigger engages, intent holds
 * across prepends — a fallback prepend can add ~66 viewports of
 * content in one step, so every distance band reads "far from the
 * end" after the prepend and the chain stalls until the reader
 * re-traverses the whole prepend (measured: 6 fires in 1,800 s,
 * window stopped at limit=400 of 4,000). Intent clears only when
 * the reader scrolls back toward newer messages past a 2-viewport
 * deadband from the anchor offset where intent engaged, or when
 * no older pages remain. Traversal toward older (offset growing)
 * never clears it.
 */
export function edgeIntentNext(
  prevIntent: boolean,
  engaged: boolean,
  offsetPx: number,
  anchorOffsetPx: number,
  viewportHeightPx: number,
  hasMore: boolean,
): boolean {
  if (!hasMore) return false
  if (engaged) return true
  if (!prevIntent) return false
  if (viewportHeightPx <= 0) return prevIntent
  return offsetPx >= anchorOffsetPx - viewportHeightPx * 2
}

/**
 * How far `anchorId`'s table offset moved between two table snapshots
 * (#262 round 2 insert-jump compensation): the amount the scroll
 * offset must shift to keep the anchor row stationary on screen when
 * rows are inserted, deleted, or resized ahead of it. Returns null
 * when the anchor row is absent from either snapshot (deleted, or
 * not yet present), so the caller re-anchors instead of jumping.
 */
export function anchorOffsetDelta(
  prevIds: readonly string[],
  prevTable: LayoutTable,
  nextIds: readonly string[],
  nextTable: LayoutTable,
  anchorId: string,
): number | null {
  return anchorReferenceDelta(
    prevIds,
    prevTable,
    nextIds,
    nextTable,
    { rowKey: anchorId, withinRow: 0 },
    { rowKey: anchorId, withinRow: 0 },
  )
}

/**
 * Anchor reference point for compensation across a row-identity change
 * (#360 AC8): the previous and next snapshots may key the anchored
 * member's row differently (msg:{id} <-> seq:{oldestId} on a mode
 * switch, seq key migration on paging prepend / split / merge), so a
 * single-key lookup in both tables is null exactly when compensation
 * matters. Each side carries its own row key plus `withinRow`: the
 * reference point's distance from the row's newest-edge side in the
 * inverted list (row top edge = row length; a mounted member's top
 * edge = row length - its intra-cell top offset). The delta is how far
 * that reference point moved; shifting the scroll offset by it keeps
 * the point stationary. Null when either row is absent from its
 * snapshot, so the caller re-anchors instead of jumping.
 */
export interface AnchorReference {
  rowKey: string
  withinRow: number
}

export function anchorReferenceDelta(
  prevIds: readonly string[],
  prevTable: LayoutTable,
  nextIds: readonly string[],
  nextTable: LayoutTable,
  prevRef: AnchorReference,
  nextRef: AnchorReference,
): number | null {
  const prevIndex = prevIds.indexOf(prevRef.rowKey)
  const nextIndex = nextIds.indexOf(nextRef.rowKey)
  if (prevIndex < 0 || nextIndex < 0) return null
  return (
    nextTable.offsets[nextIndex] + nextRef.withinRow -
    (prevTable.offsets[prevIndex] + prevRef.withinRow)
  )
}

/**
 * Reference point within a row, from the row's newest-edge side (AC8):
 * a mounted member's top edge (`rowLength - intraTop`), else the row's
 * top edge (`rowLength`) when the member is not mounted on that side
 * (collapsed sequence, plain bubble, slid out, not yet staged).
 */
export function anchorWithinRow(rowLength: number, intraTop: number | null): number {
  return intraTop === null ? rowLength : rowLength - intraTop
}

/** One side of an anchor compensation: the anchored member's row. */
export interface AnchorSide {
  rowKey: string
  kind: "message" | "sequence"
  rowLength: number
  /** Member's intra-cell top offset; null when not mounted on this side. */
  intraTop: number | null
}

/**
 * Build the prev/next reference pair the screen feeds
 * `anchorReferenceDelta` (#360 AC8). Whenever either side's row is a
 * sequence, both sides carry their within-row reference — including
 * same-key rebuilds where only the sequence length moved (staging
 * settle adding members below the anchored member, live append below
 * the anchor, show-more appearing below, estimate -> measured swap,
 * collapsed subline appearing): key and intra-cell top are unchanged
 * there, but the reference point moved by exactly the length change,
 * so gating the within-row term on a key/intra/nullness transition
 * drifts the member by the full growth. Plain -> plain keeps
 * `withinRow: 0` on both sides, the shipped #262 row-offset delta
 * (streaming growth of the anchored bubble itself must not shift
 * the reader).
 */
export function anchorReferencePair(
  prev: AnchorSide,
  next: AnchorSide,
): { prev: AnchorReference; next: AnchorReference } {
  const sequenceInvolved = prev.kind === "sequence" || next.kind === "sequence"
  const ref = (side: AnchorSide): AnchorReference => ({
    rowKey: side.rowKey,
    withinRow: sequenceInvolved ? anchorWithinRow(side.rowLength, side.intraTop) : 0,
  })
  return { prev: ref(prev), next: ref(next) }
}
