// Pure (no React Native imports) text-size bounds shared by every surface
// that renders server/model/tool strings into a <Text> — markdown prose and
// code (src/components/markdown/*), chat bubbles, tool cards, reasoning, the
// selection sheet, prompts, and error banners. Keeping the bound decision in
// a plain module means it can be unit-tested with node:test (this repo's
// test runtime has no React Native renderer), same pattern as
// src/lib/scroll-config.ts and src/components/chat/diff-compute.ts.
//
// Why a bound exists at all (issue #335, Sentry OPENCODE-MOBILE-16/-14):
// Fabric mounts each ReactTextView by measuring it on the main thread, and
// Android's DynamicLayout/LineBreaker cost scales with the characters in a
// single Text and with the number of Text views mounted in one row. Before
// this module, server strings reached <Text> verbatim with no per-Text
// budget: one long paragraph was one full-string measure, one minified code
// line was one huge measure, and a multi-thousand-line code block mounted
// thousands of text views — enough to block the main thread into a
// foreground ANR on shipped builds.
//
// The invariant: no server/model/tool/user string reaches a <Text>
// unbounded. Every rendered Text carries at most MAX_TEXT_CHARS characters,
// and every block mounts a bounded number of views initially. The bound is
// reconciled with issue #21 (wide lines must never be permanently
// truncated) by construction, not by exception: chunkText is lossless split
// rendering (every chunk renders, concatenation is the input), and capped
// surfaces render a bounded initial window plus an expand affordance that
// reveals the rest. Copy paths always receive the raw string, never a
// chunked or bounded rendering.

// Maximum characters carried by one rendered <Text>. 2,000 chars measures in
// well under a frame on the low-end devices in the #335 stacks, while
// keeping chunk counts (and therefore view counts) low for ordinary
// messages: a typical assistant paragraph stays a single Text.
export const MAX_TEXT_CHARS = 2000

// Maximum lines (CodeBlock) mounted before the expand affordance. 100 lines
// covers ordinary code blocks whole; a multi-thousand-line block mounts 100
// line Texts initially instead of thousands.
export const MAX_INITIAL_LINES = 100

// Maximum MAX_TEXT_CHARS chunks mounted initially on prose surfaces that
// cap-then-expand (ReasoningBlock, MessageTextSheet, tool bash command):
// 5 chunks ≈ 10,000 chars of initial measure, then "Show more" mounts the
// rest as further bounded chunks.
export const MAX_INITIAL_CHUNKS = 5

// --- Mount-batch view bounds (issue #345, Sentry OPENCODE-MOBILE-17) ---
//
// The bounds above cap the cost of ONE view. The -17 ANR stack (Fabric
// MountItemDispatcher → removeViewAt → dispatchDetachedFromWindow →
// MessageQueue.removeMessagesLegacy) scales with the NUMBER of views in a
// mount/detach batch: before this section, one message with 2,000
// paragraphs mounted 6,000 views in a single commit (executed repro on
// #345), and detaching that row cost the same batch again. These constants
// bound views mounted per message initially and per expand step, on every
// surface whose item count is server/model-controlled. Every bound is
// cap+expand (lossless, issue #21): "Show more" mounts the next bounded
// window, never the unbounded rest in one batch.

// Maximum views (React elements ≈ Fabric host views) one markdown message
// mounts initially, summed over its blocks. Ordinary messages mount well
// under 100; a long detailed answer (60 paragraphs + table + code) mounts
// ~500 and windows at 300 with one expand tap to the rest. Each expand tap
// adds another 300-view window.
export const MAX_INITIAL_VIEWS = 300

// Maximum table columns mounted initially. The header mounts every
// column, so column count alone can blow the view budget (a 200-column
// header is ~400 views before any row). Columns window like rows: each
// expand tap reveals another column window and another view-budget of
// rows. 24 columns is already far wider than model tables get in
// practice; the table scrolls horizontally either way.
export const MAX_INITIAL_TABLE_COLS = 24

// Maximum list items mounted initially; each expand adds this many more.
export const MAX_INITIAL_LIST_ITEMS = 30

// Maximum tool-call cards mounted initially in one message; each expand
// adds this many more. Collapsed cards are small, but a long agent run
// carries hundreds of tool parts in one message.
export const MAX_INITIAL_TOOL_CARDS = 20

// Maximum diff rows (line × chunk rows) mounted initially in DiffView;
// each expand adds this many more. computeDiff's 600-line cap still bounds
// the total; this bounds the batch that mounts when a card expands.
export const MAX_INITIAL_DIFF_ROWS = 100

// How many items of `costs` fit in `windows` budgets of `budget` each.
// Always shows at least the first item (a single item costlier than the
// budget still renders — its own internal bound caps it) and never splits
// an item. Returns costs.length when everything fits.
export function windowCount(costs: number[], budget: number, windows: number, initialCost: number = 0): number {
  const limit = budget * Math.max(1, windows)
  // initialCost (issue #361): views already committed before these items
  // (a table's visible header) share the first window's budget. The first
  // item still always shows.
  let total = initialCost
  for (let i = 0; i < costs.length; i++) {
    if (i > 0 && total + costs[i] > limit) return i
    total += costs[i]
  }
  return costs.length
}

// Rows of a `cols`-wide table that fit one cell budget.
export function tableRowsPerWindow(cols: number, cellBudget: number = MAX_INITIAL_VIEWS): number {
  return Math.max(1, Math.floor(cellBudget / Math.max(1, cols)))
}

// How far back from the cap chunkText looks for a whitespace split point.
// Splitting at whitespace keeps words whole across chunk boundaries; the
// window only needs to cover the longest plausible word gap, not the whole
// chunk.
const WHITESPACE_LOOKBACK = 256

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

// Split `text` into chunks of at most `max` characters. Lossless:
// chunkText(t).join("") === t for every input, so split rendering never
// drops or alters content. Splits land on whitespace near the boundary when
// one exists (the whitespace ends the chunk, so the next chunk starts on a
// word character); a token longer than `max` (minified code, base64) is
// hard-split at the cap. A split never separates a surrogate pair.
//
// The empty string returns [""] — one empty chunk — so line-oriented
// callers (CodeBlock, DiffView) can map every logical line through
// chunkText and keep their blank-line rule (render " " for an empty chunk)
// without a special case.
export function chunkText(text: string, max: number = MAX_TEXT_CHARS): string[] {
  const cap = max >= 1 ? Math.floor(max) : MAX_TEXT_CHARS
  if (text.length <= cap) return [text]

  const chunks: string[] = []
  let rest = text
  while (rest.length > cap) {
    let cut = cap
    // Prefer the last whitespace inside the lookback window ending at the
    // cap; cutting just after it keeps the next chunk word-initial.
    const windowStart = Math.max(0, cap - Math.min(WHITESPACE_LOOKBACK, Math.floor(cap / 2)))
    for (let i = cap - 1; i >= windowStart; i--) {
      if (/\s/.test(rest[i])) {
        cut = i + 1
        break
      }
    }
    // Never split a surrogate pair across chunks.
    if (cut > 1 && cut < rest.length && isHighSurrogate(rest.charCodeAt(cut - 1)) && isLowSurrogate(rest.charCodeAt(cut))) {
      cut -= 1
    }
    if (cut <= 0) cut = cap
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  chunks.push(rest)
  return chunks
}

// Cap the input length handed to a numberOfLines <Text>. numberOfLines
// already ellipsizes the visible result, so bounding the input does not
// change what is shown for ordinary content — it bounds the measure: a
// single unbounded line still has to be line-broken before it can be
// ellipsized, and that cost is what #335 is about. Display-only: callers
// must keep the raw string reachable elsewhere (selection sheet, copy) —
// every current caller does. The default (4 chunks ≈ 8,000 chars) is far
// beyond any numberOfLines window's visible capacity.
export function boundForDisplay(text: string, max: number = MAX_TEXT_CHARS * 4): string {
  const cap = max >= 1 ? Math.floor(max) : MAX_TEXT_CHARS * 4
  if (text.length <= cap) return text
  let end = cap
  if (end > 1 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return text.slice(0, end)
}
