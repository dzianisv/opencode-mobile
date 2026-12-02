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
//     computed once per render pass, with an average-based estimate for
//     unmeasured rows. Measured frames still win inside VirtualizedList
//     for mounted cells; this table covers unmounted and index-shifted
//     cells deterministically.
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
 * come from the id cache; unmeasured rows use the average measured height
 * (or the fallback before anything is measured). Offsets start at
 * `leadingOffset` (content-container top padding) so they line up with
 * measured cell frames, and are monotonic because every length is > 0.
 * The table is a snapshot: it stays consistent for a whole render pass
 * even if layout callbacks record new heights mid-commit.
 */
export function buildLayoutTable(
  ids: readonly string[],
  heights: ReadonlyMap<string, number>,
  leadingOffset: number,
  fallbackEstimate: number = FALLBACK_MESSAGE_HEIGHT_PX,
): LayoutTable {
  let measuredTotal = 0
  let measuredCount = 0
  for (const id of ids) {
    const height = heights.get(id)
    if (height !== undefined && height > 0) {
      measuredTotal += height
      measuredCount += 1
    }
  }
  const estimate = measuredCount > 0 ? measuredTotal / measuredCount : fallbackEstimate
  const lengths: number[] = []
  const offsets: number[] = []
  let offset = leadingOffset
  for (const id of ids) {
    const cached = heights.get(id)
    const length = cached !== undefined && cached > 0 ? cached : estimate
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
