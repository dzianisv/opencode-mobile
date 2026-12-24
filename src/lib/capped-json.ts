// Streaming capped JSON tokenizer (#331 byte-bound fix, design §1).
//
// Message responses are read with expo/fetch streaming and parsed here so a
// hostile or merely huge part can never materialize as a whole-body string
// or parsed graph: string fields are capped while tokenizing (head+tail
// windows), rows stream out one at a time and are released after shaping,
// and every retained char/node is charged to a hierarchical budget
// (string -> row -> page -> store; page/store live in part-caps.ts).
//
// Two-class accounting (design §0A row 2/3): every retained char is either
// structural (exact-or-error, <=1 Ki per string, 512 Ki per row) or content
// (windowed, 2 Mi per row). Ids/cursors/linkage are therefore exact on
// every committing page; structural overflow fails soft as a no-commit
// CappedParseError instead of silently corrupting counting or routing.
//
// Pure module: no RN/expo imports, unit-testable under plain `node --test`.

export interface TruncationMeta {
  /** UTF-16 code units of the decoded value. */
  originalChars: number
  /** UTF-8 bytes of the decoded value (lone surrogate counts as U+FFFD). */
  originalBytes: number
  /** Retained head length. */
  headChars: number
  /** Retained tail length (0 for head-only windows). */
  tailChars: number
}

/** Key: JSON.stringify(pathArray), row-relative in row-streaming mode. */
export type TruncationIndex = Map<string, TruncationMeta>

export interface TargetScope {
  messageID: string
  /** v1 part id, or v2 synthetic id (`<messageID>-text-<i>` / `-tool-<callID|i>`). */
  partID?: string
  /** Reserved target-primary head window (3 Mi). */
  headChars: number
  /** Reserved target-primary tail window (1 Mi). */
  tailChars: number
}

export interface CappedParseOptions {
  /**
   * Messages-array location: [] for v1 top-level arrays, ["data"] for v2
   * envelopes. Each element is delivered at element close and released;
   * the parent array retains only the element count. Omit for non-message
   * payloads (SSE events), which parse as one graph under payload budgets.
   */
  onMessageRow?: (row: unknown, rowTruncations: TruncationIndex) => void
  target?: TargetScope
}

export interface CappedParseResult {
  /** Envelope without message rows (v2: {cursor}; v1: row count). */
  value: unknown
  /** Envelope-level truncations (cursor); row truncations ride onMessageRow. */
  truncations: TruncationIndex
  bytesRead: number
  rowCount: number
}

export type CappedParseErrorKind =
  | "malformed"
  | "node-budget"
  | "read-abort"
  | "depth"
  | "key-too-long"
  | "structural-too-long"
  | "structural-budget"
  | "row-budget"

export class CappedParseError extends Error {
  kind: CappedParseErrorKind
  constructor(kind: CappedParseErrorKind, message?: string) {
    super(message ?? `capped parse failed: ${kind}`)
    this.name = "CappedParseError"
    this.kind = kind
  }
}

const Ki = 1024
const Mi = 1024 * 1024

export const ROW_CONTENT_BUDGET = 2 * Mi
export const ROW_STRUCTURAL_BUDGET = 512 * Ki
export const ROW_NODE_BUDGET = 20_000
export const STRUCTURAL_STRING_MAX = 1 * Ki
export const KEY_MAX = 1 * Ki
export const DEPTH_MAX = 512
export const READ_ABORT_BYTES = 256 * Mi
export const ENVELOPE_STRUCTURAL_BUDGET = 512 * Ki
export const ENVELOPE_CONTENT_BUDGET = 64 * Ki
export const ENVELOPE_NODE_BUDGET = 2_000
export const TARGET_NON_TARGET_BUDGET = 512 * Ki
export const TARGET_MESSAGE_CONTENT_BUDGET = 4.5 * Mi

const CONTENT_HEAD = 192 * Ki
const CONTENT_TAIL = 128 * Ki
const PAYLOAD_HEAD = 2 * Mi

// Structural set (design §1.2, completed by enumeration + Revision 9 `label`):
// 0-retention of any of these would drop an event silently, misroute, or
// corrupt a keyed mapping (answer keys, delta field selection, patterns).
const STRUCTURAL_KEYS = new Set([
  "id", "sessionID", "messageID", "partID", "type", "role", "tool", "callID",
  "status", "mime", "agent", "modelID", "providerID", "finish", "next",
  "assistantMessageID", "inboxID", "parentID", "field", "requestID",
  "permission", "action", "key", "value", "projectID", "directory",
  "patterns", "resources", "save", "label",
])

type PathSeg = string | number

function pathKey(path: PathSeg[]): string {
  return JSON.stringify(path)
}

function malformed(message: string): CappedParseError {
  return new CappedParseError("malformed", message)
}

// --- UTF-8 byte counting ----------------------------------------------------
// originalBytes = UTF-8 bytes of the decoded value. Segments go through
// chunkwise native TextEncoder (<=64 Ki-char chunks, surrogate-safe
// boundaries, encoded into a reused scratch buffer): the encoded byte
// length is exact for ASCII and non-ASCII alike, and a native encode
// beats a JS-side ASCII pre-scan over tens of MiB in Hermes. A pending
// high surrogate is held across segment boundaries so an astral pair
// always counts 4 bytes and a lone surrogate 3 (TextEncoder's U+FFFD),
// matching the pinned rule.


const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
}
const encoder: {
  encode(input: string): Uint8Array
  encodeInto?(input: string, dest: Uint8Array): { read: number; written: number }
} | null = typeof TextEncoder !== "undefined" ? new TextEncoder() : null
// 64 Ki chars encode to at most 192 KiB (3 bytes/char worst case).
const encodeScratch = new Uint8Array(192 * 1024)

function utf8LengthFallback(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

class ByteCounter {
  bytes = 0
  private pendingHigh = ""

  addSegment(seg: string): void {
    if (!seg) return
    let s = seg
    if (this.pendingHigh) {
      s = this.pendingHigh + s
      this.pendingHigh = ""
    }
    const last = s.charCodeAt(s.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      this.pendingHigh = s[s.length - 1]
      s = s.slice(0, -1)
      if (!s) return
    }
    if (!encoder) {
      this.bytes += utf8LengthFallback(s)
      return
    }
    let i = 0
    while (i < s.length) {
      let end = Math.min(s.length, i + 64 * Ki)
      if (end < s.length) {
        const c = s.charCodeAt(end - 1)
        if (c >= 0xd800 && c <= 0xdbff) end++
      }
      const part = s.slice(i, end)
      this.bytes += encoder.encodeInto ? encoder.encodeInto(part, encodeScratch).written : encoder.encode(part).byteLength
      i = end
    }
  }

  finish(): number {
    if (this.pendingHigh) {
      this.bytes += 3
      this.pendingHigh = ""
    }
    return this.bytes
  }
}

// --- window accumulator -----------------------------------------------------

class WindowAccumulator {
  headChunks: string[] = []
  headLen = 0
  // Tail kept as a segment list with a front offset (design residual 2:
  // chunk-array joins at tokenize, never sliced-string retention). The
  // previous single-string tail re-joined and re-sliced O(tailCap) chars
  // per 64 Ki input chars and chained sliced strings to every flushed
  // buffer — on a 50 Mi-char field that copied ~16x the input and held
  // rope parents for the whole value, which is the hp4 resync transient
  // (slow consumption starves the native reader queue). Segments are
  // dropped whole from the front; the front offset advances without
  // slicing, so trimming copies nothing and retention overhead is at
  // most one segment past the cap. finish() joins once.
  private tailSegs: string[] = []
  private tailOffset = 0
  private tailLen = 0
  originalChars = 0
  private counter = new ByteCounter()

  private headCap: number
  private tailCap: number

  constructor(headCap: number, tailCap: number) {
    this.headCap = headCap
    this.tailCap = tailCap
  }

  feed(seg: string): void {
    if (!seg) return
    this.originalChars += seg.length
    this.counter.addSegment(seg)
    let rest = seg
    if (this.headLen < this.headCap) {
      const take = Math.min(this.headCap - this.headLen, rest.length)
      this.headChunks.push(rest.slice(0, take))
      this.headLen += take
      rest = rest.slice(take)
    }
    if (rest && this.tailCap > 0) {
      this.tailSegs.push(rest)
      this.tailLen += rest.length
      while (this.tailLen > this.tailCap) {
        const excess = this.tailLen - this.tailCap
        const avail = this.tailSegs[0].length - this.tailOffset
        if (avail <= excess) {
          this.tailSegs.shift()
          this.tailLen -= avail
          this.tailOffset = 0
        } else {
          this.tailOffset += excess
          this.tailLen -= excess
        }
      }
    }
  }

  finish(): { value: string; meta: TruncationMeta | null } {
    const originalBytes = this.counter.finish()
    const head = this.headChunks.join("")
    const tail = this.tailSegs
      .map((seg, i) => (i === 0 && this.tailOffset > 0 ? seg.slice(this.tailOffset) : seg))
      .join("")
    const retained = head.length + tail.length
    if (this.originalChars <= retained) return { value: head + tail, meta: null }
    return {
      value: head + tail,
      meta: { originalChars: this.originalChars, originalBytes, headChars: head.length, tailChars: tail.length },
    }
  }
}

// --- target primary tracker (joined blocks share one reservation) -----------

interface TargetBlock {
  path: PathSeg[]
  headText: string
  originalChars: number
  counter: ByteCounter
  patch: (value: string) => void
}

class TargetTracker {
  private headUsed = 0
  private tailSegs: Array<{ block: TargetBlock; text: string }> = []
  // Offset into tailSegs[0].text already trimmed away. Segments are
  // capped at 64 Ki chars and dropped whole from the front; the offset
  // advances without slicing, so trimming copies nothing. The previous
  // shape appended every segment onto one rope string and sliced it at
  // 64 Ki offsets — the rope retained every fed piece of a huge field
  // and each slice copied the rope remainder (hp4 resync transient).
  // finish() slices the front segment once and joins.
  private tailOffset = 0
  private tailUsed = 0
  blocks: TargetBlock[] = []

  private headCap: number
  private tailCap: number

  constructor(headCap: number, tailCap: number) {
    this.headCap = headCap
    this.tailCap = tailCap
  }

  beginBlock(path: PathSeg[], patch: (value: string) => void): TargetBlock {
    const block: TargetBlock = { path, headText: "", originalChars: 0, counter: new ByteCounter(), patch }
    this.blocks.push(block)
    return block
  }

  feed(block: TargetBlock, seg: string): void {
    if (!seg) return
    block.originalChars += seg.length
    block.counter.addSegment(seg)
    let rest = seg
    if (this.headUsed < this.headCap) {
      const take = Math.min(this.headCap - this.headUsed, rest.length)
      block.headText += rest.slice(0, take)
      this.headUsed += take
      rest = rest.slice(take)
    }
    if (rest && this.tailCap > 0) {
      const last = this.tailSegs[this.tailSegs.length - 1]
      if (last && last.block === block && last.text.length < 64 * Ki) last.text += rest
      else this.tailSegs.push({ block, text: rest })
      this.tailUsed += rest.length
      while (this.tailUsed > this.tailCap) {
        const excess = this.tailUsed - this.tailCap
        const first = this.tailSegs[0]
        const avail = first.text.length - this.tailOffset
        if (avail <= excess) {
          this.tailSegs.shift()
          this.tailUsed -= avail
          this.tailOffset = 0
        } else {
          this.tailOffset += excess
          this.tailUsed -= excess
        }
      }
    }
  }

  /** Patch retained block strings into the graph; returns per-block metas. */
  finish(): Array<{ path: PathSeg[]; meta: TruncationMeta | null; retained: number }> {
    const out: Array<{ path: PathSeg[]; meta: TruncationMeta | null; retained: number }> = []
    for (const block of this.blocks) {
      const tail = this.tailSegs
        .map((s, i) => ({ block: s.block, text: i === 0 ? s.text.slice(this.tailOffset) : s.text }))
        .filter((s) => s.block === block)
        .map((s) => s.text)
        .join("")
      const value = block.headText + tail
      block.patch(value)
      const originalBytes = block.counter.finish()
      const retained = value.length
      out.push({
        path: block.path,
        retained,
        meta:
          block.originalChars > retained
            ? { originalChars: block.originalChars, originalBytes, headChars: block.headText.length, tailChars: tail.length }
            : null,
      })
    }
    return out
  }
}

// --- budget contexts --------------------------------------------------------

interface BudgetCtx {
  kind: "row" | "envelope"
  contentUsed: number
  structuralUsed: number
  nodes: number
  truncations: TruncationIndex
  // Row-only target state.
  targetEngaged?: boolean
  nonTargetUsed?: number
  targetPartPath?: PathSeg[] | null
  tracker?: TargetTracker | null
  trackerFinalized?: boolean
}

function contentBudgetOf(ctx: BudgetCtx, target: TargetScope | undefined, inTargetPartPrimary: boolean): number {
  if (ctx.kind === "envelope") return ENVELOPE_CONTENT_BUDGET
  if (ctx.targetEngaged && target) {
    if (target.partID === undefined) return TARGET_MESSAGE_CONTENT_BUDGET
    if (inTargetPartPrimary) return Number.POSITIVE_INFINITY // reservation, tracker-bounded
    return TARGET_NON_TARGET_BUDGET
  }
  return ROW_CONTENT_BUDGET
}

function contentUsedOf(ctx: BudgetCtx, target: TargetScope | undefined, inTargetPartPrimary: boolean): number {
  if (ctx.targetEngaged && target && target.partID !== undefined && !inTargetPartPrimary) {
    return ctx.nonTargetUsed ?? 0
  }
  return ctx.contentUsed
}

function chargeContent(ctx: BudgetCtx, target: TargetScope | undefined, inTargetPartPrimary: boolean, chars: number): void {
  if (ctx.targetEngaged && target && target.partID !== undefined && !inTargetPartPrimary) {
    ctx.nonTargetUsed = (ctx.nonTargetUsed ?? 0) + chars
    return
  }
  ctx.contentUsed += chars
}

function chargeStructural(ctx: BudgetCtx, chars: number): void {
  ctx.structuralUsed += chars
  const budget = ctx.kind === "envelope" ? ENVELOPE_STRUCTURAL_BUDGET : ROW_STRUCTURAL_BUDGET
  if (ctx.structuralUsed > budget) {
    throw new CappedParseError("structural-budget", `structural budget exceeded (${ctx.structuralUsed} > ${budget})`)
  }
}

function countNode(ctx: BudgetCtx | null): void {
  if (!ctx) return
  ctx.nodes++
  const budget = ctx.kind === "envelope" ? ENVELOPE_NODE_BUDGET : ROW_NODE_BUDGET
  if (ctx.nodes > budget) {
    throw new CappedParseError("node-budget", `node budget exceeded (${ctx.nodes} > ${budget})`)
  }
}

// --- frames -----------------------------------------------------------------

type InheritedClass = "structural" | "payload" | "content"

interface ObjFrame {
  kind: "obj"
  entries: Array<[string, unknown]>
  state: "keyOrEnd" | "key" | "colon" | "value" | "commaOrEnd"
  key: string | null
  path: PathSeg[]
  ctx: BudgetCtx | null // null = discard subtree
  freeForm: boolean
  rootMode?: boolean
  seenData?: boolean
  seenCursor?: boolean
  isTargetPart?: boolean
  builtValue?: Record<string, unknown>
}

interface ArrFrame {
  kind: "arr"
  items: unknown[] | null // null = streaming rows or discard
  count: number
  state: "valueOrEnd" | "value" | "commaOrEnd"
  path: PathSeg[]
  ctx: BudgetCtx | null
  freeForm: boolean
  inherited: InheritedClass
  isMessages?: boolean
}

type Frame = ObjFrame | ArrFrame

interface StringState {
  role: "key" | "structural" | "content" | "discard" | "target"
  // key/structural exact collection
  exact: string
  exactLen: number
  // content window
  win: WindowAccumulator | null
  // target
  block: TargetBlock | null
  // completion info
  path: PathSeg[]
  ctx: BudgetCtx | null
  freeForm: boolean
  inTargetPrimary: boolean
  discardKey?: boolean
}

interface NumberState {
  raw: string
  rawDropped: boolean
  len: number
  negative: boolean
  phase: "minus" | "intFirst" | "int" | "fracFirst" | "frac" | "expSign" | "expFirst" | "exp"
  intZero: boolean
  sig: string
  sigCount: number
  seenNonZero: boolean
  fracLen: number
  expValue: number
  expNegative: boolean
  expDigits: number
}

const NEED_MORE = Symbol("need-more")

class CappedParser {
  private buf = ""
  private pos = 0
  private ended = false
  private stack: Frame[] = []
  private rootStarted = false
  private rootDone = false
  private rootValue: unknown = undefined
  private str: StringState | null = null
  private num: NumberState | null = null
  private bomChecked = false
  rowCount = 0
  private cursorValue: unknown = undefined
  private cursorSeen = false
  private payloadCtx: BudgetCtx | null = null
  private envelopeCtx: BudgetCtx | null = null

  private opts: CappedParseOptions

  constructor(opts: CappedParseOptions) {
    this.opts = opts
  }

  feed(text: string): void {
    if (!text) return
    this.buf += text
    this.run()
  }

  finish(): CappedParseResult {
    this.ended = true
    this.run()
    if (this.str || this.num) throw malformed("unterminated token at end of input")
    if (!this.rootDone) throw malformed("unexpected end of input")
    const streaming = Boolean(this.opts.onMessageRow)
    let value: unknown
    if (streaming) {
      value = this.cursorSeen ? { cursor: this.cursorValue } : this.rootWasArray ? this.rowCount : {}
    } else {
      value = this.rootValue
    }
    const truncations = streaming
      ? (this.envelopeCtx?.truncations ?? new Map())
      : (this.payloadCtx?.truncations ?? new Map())
    return { value, truncations, bytesRead: 0, rowCount: this.rowCount }
  }

  private rootWasArray = false

  // -- main loop -------------------------------------------------------------

  private run(): void {
    for (;;) {
      if (this.pos > 64 * Ki) {
        this.buf = this.buf.slice(this.pos)
        this.pos = 0
      }
      if (this.rootDone) {
        this.skipWs()
        if (this.pos < this.buf.length) throw malformed("trailing characters after root value")
        return
      }
      const progressed = this.step()
      if (progressed === NEED_MORE) {
        if (this.ended) throw malformed("unexpected end of input")
        return
      }
    }
  }

  private skipWs(): void {
    while (this.pos < this.buf.length) {
      const c = this.buf[this.pos]
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.pos++
      else break
    }
  }

  private peek(): string | null {
    return this.pos < this.buf.length ? this.buf[this.pos] : null
  }

  private step(): boolean | typeof NEED_MORE {
    if (!this.bomChecked) {
      if (this.pos >= this.buf.length) return NEED_MORE
      if (this.buf[this.pos] === "\uFEFF") this.pos++
      this.bomChecked = true
    }
    if (this.str) return this.stepString()
    if (this.num) return this.stepNumber()

    this.skipWs()
    const c = this.peek()
    if (c === null) return NEED_MORE

    const top = this.stack[this.stack.length - 1]
    if (!top) {
      if (!this.rootStarted) {
        this.rootStarted = true
        return this.startValue(c, null)
      }
      return NEED_MORE
    }

    if (top.kind === "obj") {
      switch (top.state) {
        case "keyOrEnd":
        case "key": {
          if (c === "}") {
            if (top.state === "key") throw malformed("trailing comma in object")
            this.pos++
            this.closeObject(top)
            return true
          }
          if (c !== '"') throw malformed(`expected object key, found ${JSON.stringify(c)}`)
          return this.startKeyString(top)
        }
        case "colon": {
          if (c !== ":") throw malformed("expected ':' in object")
          this.pos++
          top.state = "value"
          return true
        }
        case "value":
          return this.startValue(c, top)
        case "commaOrEnd": {
          if (c === ",") {
            this.pos++
            top.state = "key"
            return true
          }
          if (c === "}") {
            this.pos++
            this.closeObject(top)
            return true
          }
          throw malformed("expected ',' or '}' in object")
        }
      }
    }

    // array frame
    switch (top.state) {
      case "valueOrEnd": {
        if (c === "]") {
          this.pos++
          this.closeArray(top)
          return true
        }
        return this.startValue(c, top)
      }
      case "value":
        return this.startValue(c, top)
      case "commaOrEnd": {
        if (c === ",") {
          this.pos++
          top.state = "value"
          return true
        }
        if (c === "]") {
          this.pos++
          this.closeArray(top)
          return true
        }
        throw malformed("expected ',' or ']' in array")
      }
    }
  }

  // -- value dispatch ----------------------------------------------------------

  private ctxForChild(parent: Frame | null, key: string | null): { ctx: BudgetCtx | null; freeForm: boolean; path: PathSeg[]; inherited: InheritedClass } {
    const streaming = Boolean(this.opts.onMessageRow)
    if (!parent) {
      // Root value.
      if (streaming) {
        // Root container handled by startValue root branch; scalars malformed.
        return { ctx: null, freeForm: false, path: [], inherited: "content" }
      }
      if (!this.payloadCtx) {
        this.payloadCtx = { kind: "row", contentUsed: 0, structuralUsed: 0, nodes: 0, truncations: new Map() }
      }
      return { ctx: this.payloadCtx, freeForm: false, path: [], inherited: "content" }
    }
    if (parent.kind === "obj") {
      const k = key ?? ""
      const path = [...parent.path, k]
      if (parent.rootMode) {
        if (k === "data") return { ctx: null, freeForm: false, path, inherited: "content" }
        if (k === "cursor") {
          if (!this.envelopeCtx) {
            this.envelopeCtx = { kind: "envelope", contentUsed: 0, structuralUsed: 0, nodes: 0, truncations: new Map() }
          }
          return { ctx: this.envelopeCtx, freeForm: false, path, inherited: "content" }
        }
        return { ctx: null, freeForm: false, path, inherited: "content" } // discard (rootMode marker distinguishes)
      }
      const freeForm = parent.freeForm || k === "input" || k === "metadata"
      const inherited: InheritedClass = STRUCTURAL_KEYS.has(k) ? "structural" : k === "data" || k === "url" ? "payload" : "content"
      return { ctx: parent.ctx, freeForm, path, inherited }
    }
    // array element
    const path = [...parent.path, parent.count]
    if (parent.isMessages) {
      const ctx: BudgetCtx = { kind: "row", contentUsed: 0, structuralUsed: 0, nodes: 0, truncations: new Map(), targetEngaged: false, nonTargetUsed: 0, targetPartPath: null, tracker: null, trackerFinalized: false }
      this.currentRowCtx = ctx
      return { ctx, freeForm: false, path: [], inherited: "content" }
    }
    return { ctx: parent.ctx, freeForm: parent.freeForm, path, inherited: parent.inherited }
  }

  private isDiscardChild(parent: Frame | null, key: string | null): boolean {
    if (!parent) return false
    if (parent.kind === "obj" && parent.rootMode) {
      return key !== "data" && key !== "cursor"
    }
    if (parent.kind === "obj") return parent.ctx === null
    return parent.ctx === null && !parent.isMessages
  }

  private startValue(c: string, parent: Frame | null): boolean | typeof NEED_MORE {
    const key = parent?.kind === "obj" ? parent.key : null
    const streaming = Boolean(this.opts.onMessageRow)
    const discard = this.isDiscardChild(parent, key)

    if (!parent && streaming) {
      // Root of a message response: array (v1) or envelope object (v2).
      if (c === "[") {
        this.pos++
        this.rootWasArray = true
        this.pushFrame({ kind: "arr", items: null, count: 0, state: "valueOrEnd", path: [], ctx: null, freeForm: false, inherited: "content", isMessages: true })
        return true
      }
      if (c === "{") {
        this.pos++
        this.pushFrame({ kind: "obj", entries: [], state: "keyOrEnd", key: null, path: [], ctx: null, freeForm: false, rootMode: true })
        return true
      }
      throw malformed("message response root must be an array or envelope object")
    }

    const child = this.ctxForChild(parent, key)
    const ctx = discard ? null : child.ctx

    if (c === "{") {
      this.pos++
      countNode(ctx)
      const frame: ObjFrame = {
        kind: "obj", entries: [], state: "keyOrEnd", key: null,
        path: child.path, ctx, freeForm: child.freeForm,
      }
      this.maybeEngageTargetPart(frame, parent)
      this.pushFrame(frame)
      return true
    }
    if (c === "[") {
      this.pos++
      const isDataArray = parent?.kind === "obj" && parent.rootMode && key === "data"
      if (isDataArray) {
        this.pushFrame({ kind: "arr", items: null, count: 0, state: "valueOrEnd", path: child.path, ctx: null, freeForm: false, inherited: "content", isMessages: true })
        return true
      }
      countNode(ctx)
      this.pushFrame({
        kind: "arr", items: ctx === null ? null : [], count: 0, state: "valueOrEnd",
        path: child.path, ctx, freeForm: child.freeForm, inherited: child.inherited,
      })
      return true
    }
    if (c === '"') {
      return this.startValueString(parent, key, child, discard)
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      countNode(ctx)
      this.num = {
        raw: "", rawDropped: false, len: 0, negative: false, phase: "minus",
        intZero: false, sig: "", sigCount: 0, seenNonZero: false, fracLen: 0,
        expValue: 0, expNegative: false, expDigits: 0,
      }
      // Remember completion context on the number state via closure fields.
      this.numParent = parent
      this.numKey = key
      this.numChild = child
      return this.stepNumber()
    }
    if (c === "t" || c === "f" || c === "n") {
      return this.parseLiteral(parent, key, child, discard)
    }
    throw malformed(`unexpected character ${JSON.stringify(c)}`)
  }

  private numParent: Frame | null = null
  private numKey: string | null = null
  private numChild: { ctx: BudgetCtx | null; freeForm: boolean; path: PathSeg[]; inherited: InheritedClass } | null = null

  private pushFrame(frame: Frame): void {
    this.stack.push(frame)
    if (this.stack.length > DEPTH_MAX) {
      throw new CappedParseError("depth", `nesting deeper than ${DEPTH_MAX}`)
    }
  }

  // -- target scope ------------------------------------------------------------

  private targetPartIndexFromID(partID: string, messageID: string): { kind: "text" | "reasoning" | "tool" | "file" | "raw"; index?: number; callID?: string } {
    const prefix = `${messageID}-`
    if (!partID.startsWith(prefix)) return { kind: "raw" }
    const rest = partID.slice(prefix.length)
    const m = rest.match(/^(text|reasoning|file)-(\d+)$/)
    if (m) return { kind: m[1] as "text" | "reasoning" | "file", index: Number(m[2]) }
    if (rest.startsWith("tool-")) {
      const suffix = rest.slice(5)
      if (/^\d+$/.test(suffix)) return { kind: "tool", index: Number(suffix) }
      return { kind: "tool", callID: suffix }
    }
    return { kind: "raw" }
  }

  private maybeEngageTargetPart(frame: ObjFrame, parent: Frame | null): void {
    const target = this.opts.target
    const ctx = frame.ctx
    if (!target?.partID || !ctx || ctx.kind !== "row" || !ctx.targetEngaged) return
    if (ctx.targetPartPath) return
    // v1 part frame: row path ["parts", i]
    // v2 content entry: ["content", i]; file entry: ["files", j]
    const p = frame.path
    const parsed = this.targetPartIndexFromID(target.partID, target.messageID)
    if (p.length === 2 && p[0] === "parts" && typeof p[1] === "number") {
      // v1: engage on part id match (checked at id token completion).
      frame.isTargetPart = false
      return
    }
    if (p.length === 2 && p[0] === "content" && typeof p[1] === "number") {
      if ((parsed.kind === "text" || parsed.kind === "reasoning") && parsed.index === p[1]) {
        ctx.targetPartPath = p
        frame.isTargetPart = true
      } else if (parsed.kind === "tool" && parsed.index === p[1]) {
        ctx.targetPartPath = p
        frame.isTargetPart = true
      }
      return
    }
    if (p.length === 2 && p[0] === "files" && typeof p[1] === "number") {
      if (parsed.kind === "file" && (parsed.index === p[1] || parsed.index === p[1] + 1)) {
        ctx.targetPartPath = p
        frame.isTargetPart = true
      }
    }
    void parent
  }

  private checkTargetEngagement(path: PathSeg[], value: string, ctx: BudgetCtx): void {
    const target = this.opts.target
    if (!target || ctx.kind !== "row") return
    if (!ctx.targetEngaged) {
      const isV2ID = path.length === 1 && path[0] === "id"
      const isV1ID = path.length === 2 && path[0] === "info" && path[1] === "id"
      if ((isV2ID || isV1ID) && value === target.messageID) {
        ctx.targetEngaged = true
        ctx.nonTargetUsed = ctx.contentUsed
      }
      return
    }
    if (!target.partID || ctx.targetPartPath) return
    const parsed = this.targetPartIndexFromID(target.partID, target.messageID)
    // v1 part id: ["parts", i, "id"]
    if (path.length === 3 && path[0] === "parts" && path[2] === "id" && value === target.partID) {
      ctx.targetPartPath = [path[0], path[1]]
      const frame = this.stack.find((f) => f.kind === "obj" && f.path.length === 2 && f.path[0] === "parts" && f.path[1] === path[1]) as ObjFrame | undefined
      if (frame) frame.isTargetPart = true
      return
    }
    // v2 tool callID: ["content", i, "id"]
    if (path.length === 3 && path[0] === "content" && path[2] === "id" && parsed.kind === "tool" && parsed.callID !== undefined && value === parsed.callID) {
      ctx.targetPartPath = [path[0], path[1]]
      const frame = this.stack.find((f) => f.kind === "obj" && f.path.length === 2 && f.path[0] === "content" && f.path[1] === path[1]) as ObjFrame | undefined
      if (frame) frame.isTargetPart = true
    }
  }

  private isTargetPrimaryPath(path: PathSeg[], ctx: BudgetCtx): boolean {
    const target = this.opts.target
    if (!target?.partID || !ctx.targetEngaged || !ctx.targetPartPath) return false
    const tp = ctx.targetPartPath
    if (path.length <= tp.length) return false
    for (let i = 0; i < tp.length; i++) if (path[i] !== tp[i]) return false
    const rest = path.slice(tp.length)
    // v1 part primaries
    if (tp[0] === "parts") {
      if (rest.length === 1 && (rest[0] === "text" || rest[0] === "url")) return true
      if (rest.length === 2 && rest[0] === "state" && rest[1] === "output") return true
      return false
    }
    // v2 content entry primaries
    if (tp[0] === "content") {
      if (rest.length === 1 && rest[0] === "text") return true
      if (rest.length === 4 && rest[0] === "state" && rest[1] === "content" && typeof rest[2] === "number" && rest[3] === "text") return true
      return false
    }
    // v2 file entry payload
    if (tp[0] === "files") {
      return rest.length === 1 && (rest[0] === "data" || rest[0] === "uri")
    }
    return false
  }

  private finalizeTargetTracker(ctx: BudgetCtx): void {
    if (!ctx.tracker || ctx.trackerFinalized) return
    ctx.trackerFinalized = true
    const results = ctx.tracker.finish()
    for (const r of results) {
      this.recordMeta(ctx, r.path, r.meta)
      chargeContent(ctx, this.opts.target, true, r.retained)
    }
  }

  private recordMeta(ctx: BudgetCtx, path: PathSeg[], meta: TruncationMeta | null): void {
    const k = pathKey(path)
    if (meta) ctx.truncations.set(k, meta)
    else ctx.truncations.delete(k)
  }

  // -- strings -----------------------------------------------------------------

  private startKeyString(frame: ObjFrame): boolean | typeof NEED_MORE {
    this.pos++ // opening quote
    // Discard-subtree keys still complete as keys (frame state machine and
    // the <=1 Ki key rule apply); only retention is skipped.
    const discardKey = !frame.rootMode && frame.ctx === null
    this.str = {
      role: "key",
      exact: "", exactLen: 0, win: null, block: null,
      path: frame.path, ctx: frame.ctx, freeForm: frame.freeForm, inTargetPrimary: false,
      discardKey,
    }
    this.strFrame = frame
    return this.stepString()
  }

  private strFrame: ObjFrame | null = null

  private startValueString(
    parent: Frame | null,
    key: string | null,
    child: { ctx: BudgetCtx | null; freeForm: boolean; path: PathSeg[]; inherited: InheritedClass },
    discard: boolean,
  ): boolean | typeof NEED_MORE {
    this.pos++ // opening quote
    const ctx = child.ctx
    if (discard || !ctx) {
      this.str = { role: "discard", exact: "", exactLen: 0, win: null, block: null, path: child.path, ctx: null, freeForm: child.freeForm, inTargetPrimary: false }
      this.strParent = parent
      this.strKey = key
      return this.stepString()
    }
    countNode(ctx)

    const inTargetPrimary = this.isTargetPrimaryPath(child.path, ctx)
    // Classification.
    let structural = false
    let payload = false
    if (!child.freeForm) {
      if (parent?.kind === "obj" && key !== null) {
        structural = STRUCTURAL_KEYS.has(key)
        payload = key === "data" || key === "url"
      } else if (parent?.kind === "arr") {
        structural = child.inherited === "structural"
        payload = child.inherited === "payload"
      }
    }

    if (inTargetPrimary && this.opts.target) {
      if (!ctx.tracker) {
        const isFilePayload = payload || child.path[child.path.length - 1] === "data" || child.path[child.path.length - 1] === "uri" || child.path[child.path.length - 1] === "url"
        ctx.tracker = isFilePayload
          ? new TargetTracker(PAYLOAD_HEAD, 0)
          : new TargetTracker(this.opts.target.headChars, this.opts.target.tailChars)
      }
      const patch = this.makePatcher(parent, key)
      const block = ctx.tracker.beginBlock(child.path, patch)
      this.str = { role: "target", exact: "", exactLen: 0, win: null, block, path: child.path, ctx, freeForm: child.freeForm, inTargetPrimary: true }
      this.strParent = parent
      this.strKey = key
      return this.stepString()
    }

    if (structural) {
      this.str = { role: "structural", exact: "", exactLen: 0, win: null, block: null, path: child.path, ctx, freeForm: child.freeForm, inTargetPrimary: false }
      this.strParent = parent
      this.strKey = key
      return this.stepString()
    }

    const headCap = payload ? PAYLOAD_HEAD : CONTENT_HEAD
    const tailCap = payload ? 0 : CONTENT_TAIL
    const budget = contentBudgetOf(ctx, this.opts.target, false)
    const used = contentUsedOf(ctx, this.opts.target, false)
    const allowance = Math.max(0, Math.min(headCap + tailCap, budget - used))
    const headEff = Math.min(headCap, allowance)
    const tailEff = Math.min(tailCap, allowance - headEff)
    this.str = {
      role: "content", exact: "", exactLen: 0,
      win: new WindowAccumulator(headEff, tailEff), block: null,
      path: child.path, ctx, freeForm: child.freeForm, inTargetPrimary: false,
    }
    this.strParent = parent
    this.strKey = key
    return this.stepString()
  }

  private strParent: Frame | null = null
  private strKey: string | null = null

  private makePatcher(parent: Frame | null, key: string | null): (value: string) => void {
    if (parent?.kind === "obj") {
      const entry: [string, unknown] = [key ?? "", ""]
      parent.entries.push(entry)
      parent.state = "commaOrEnd"
      parent.key = null
      const k = key ?? ""
      // The frame may close (building its object via fromEntries) before
      // the tracker finalizes at the part-frame close; patch the built
      // object when it exists, the pending entry otherwise.
      return (v) => {
        if (parent.builtValue) parent.builtValue[k] = v
        else entry[1] = v
      }
    }
    if (parent?.kind === "arr") {
      const idx = parent.items ? parent.items.length : 0
      if (parent.items) parent.items.push("")
      parent.count++
      parent.state = "commaOrEnd"
      return (v) => {
        if (parent.items) parent.items[idx] = v
      }
    }
    return () => {}
  }

  // Decoded string text is batched before feeding: escape-dense input
  // (a \n every ~50 chars in tool output) otherwise pays a
  // feedStringSegment + ByteCounter encodeInto call per escape — over
  // a million calls on a 50 MiB part, which dominated hydration time
  // on device. Batching to 64 Ki chars keeps every downstream
  // consumer (window accumulator, byte counter, key/structural
  // accumulators) on the same segment stream, just coarser: all of
  // them are segment-boundary invariant (the byte counter carries a
  // split surrogate pair across segments). Plain (unescaped) segments
  // are still control-char validated individually before batching;
  // escape outputs are exempt exactly as before.
  private strBatch: string[] = []
  private strBatchLen = 0
  // Plain (unescaped) text accumulated alongside the batch, validated
  // once at flush: control-char detection over the concatenation is
  // equivalent to per-segment checks, without a regex call per
  // ~50-char segment on escape-dense input.
  private strPlainBatch: string[] = []

  private batchPlainSegment(seg: string): void {
    this.strPlainBatch.push(seg)
    this.batchDecoded(seg)
  }

  private batchDecoded(seg: string): void {
    if (!seg) return
    this.strBatch.push(seg)
    this.strBatchLen += seg.length
    if (this.strBatchLen >= 64 * Ki) this.flushStrBatch()
  }

  private flushStrBatch(): void {
    if (this.strBatchLen === 0) return
    const joined = this.strBatch.length === 1 ? this.strBatch[0] : this.strBatch.join("")
    this.strBatch = []
    this.strBatchLen = 0
    if (this.strPlainBatch.length > 0) {
      this.validateSegment(this.strPlainBatch.length === 1 ? this.strPlainBatch[0] : this.strPlainBatch.join(""))
      this.strPlainBatch = []
    }
    this.feedStringSegment(joined)
  }

  private feedStringSegment(seg: string): void {
    const st = this.str!
    if (!seg) return
    switch (st.role) {
      case "discard":
        return
      case "key": {
        st.exactLen += seg.length
        if (st.exactLen > KEY_MAX) throw new CappedParseError("key-too-long", `object key exceeds ${KEY_MAX} chars`)
        if (!st.discardKey) st.exact += seg
        return
      }
      case "structural": {
        st.exactLen += seg.length
        if (st.exactLen > STRUCTURAL_STRING_MAX) {
          throw new CappedParseError("structural-too-long", `structural string exceeds ${STRUCTURAL_STRING_MAX} chars`)
        }
        st.exact += seg
        return
      }
      case "content":
        st.win!.feed(seg)
        return
      case "target":
        st.ctx!.tracker!.feed(st.block!, seg)
        return
    }
  }

  private stepString(): boolean | typeof NEED_MORE {
    for (;;) {
      if (this.pos >= this.buf.length) {
        this.flushStrBatch()
        return NEED_MORE
      }
      // A special already at pos (the escape-dense case) skips the scan.
      let idx = this.pos
      const atPos = this.buf[this.pos]
      if (atPos !== '"' && atPos !== "\\") {
        // indexOf scan (native memchr): a RegExp exec over tens of MiB
        // of string content costs seconds in Hermes. Searching for the
        // backslash first keeps the scan linear on escape-dense input:
        // the quote search runs only inside the slice up to the
        // backslash (reused as the fed segment), or once when no
        // backslash remains, so no scan rescans past the next special.
        const bs = this.buf.indexOf("\\", this.pos)
        if (bs === -1) {
          const q = this.buf.indexOf('"', this.pos)
          if (q === -1) {
            // No special in buffer: consume the rest as a segment (validate).
            const seg = this.buf.slice(this.pos)
            this.batchPlainSegment(seg)
            this.pos = this.buf.length
            this.flushStrBatch()
            return NEED_MORE
          }
          idx = q
        } else {
          const seg = this.buf.slice(this.pos, bs)
          const q = seg.indexOf('"')
          if (q === -1) {
            this.batchPlainSegment(seg)
            this.pos = bs
            idx = bs
          } else {
            idx = this.pos + q
          }
        }
      }

      if (idx > this.pos) {
        const seg = this.buf.slice(this.pos, idx)
        this.batchPlainSegment(seg)
        this.pos = idx
      }
      const c = this.buf[this.pos]
      if (c === '"') {
        this.pos++
        this.flushStrBatch()
        this.finishString()
        return true
      }
      // Escape sequence.
      if (this.pos + 1 >= this.buf.length) {
        this.flushStrBatch()
        return NEED_MORE
      }
      const esc = this.buf[this.pos + 1]
      // Escape-run fast path: a maximal run of simple (non-\u) escapes
      // decodes in one feed. Per-escape feeding makes escape-dense
      // input (e.g. 10M \n) pay a segment call per 2 wire chars.
      if (SIMPLE_ESCAPES[esc] !== undefined) {
        let end = this.pos
        const limit = Math.min(this.buf.length - 1, this.pos + 64 * 1024)
        while (end < limit && this.buf[end] === "\\" && SIMPLE_ESCAPES[this.buf[end + 1]] !== undefined) end += 2
        if (end - this.pos >= 16) {
          const decoded: string[] = []
          for (let j = this.pos; j < end; j += 2) decoded.push(SIMPLE_ESCAPES[this.buf[j + 1]])
          this.batchDecoded(decoded.join(""))
          this.pos = end
          continue
        }
      }
      switch (esc) {
        case '"': this.batchDecoded('"'); this.pos += 2; break
        case "\\": this.batchDecoded("\\"); this.pos += 2; break
        case "/": this.batchDecoded("/"); this.pos += 2; break
        case "b": this.batchDecoded("\b"); this.pos += 2; break
        case "f": this.batchDecoded("\f"); this.pos += 2; break
        case "n": this.batchDecoded("\n"); this.pos += 2; break
        case "r": this.batchDecoded("\r"); this.pos += 2; break
        case "t": this.batchDecoded("\t"); this.pos += 2; break
        case "u": {
          if (this.pos + 5 >= this.buf.length) {
            if (this.ended) throw malformed("truncated \\u escape")
            this.flushStrBatch()
            return NEED_MORE
          }
          const hex = this.buf.slice(this.pos + 2, this.pos + 6)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw malformed("invalid \\u escape")
          this.batchDecoded(String.fromCharCode(parseInt(hex, 16)))
          this.pos += 6
          break
        }
        default:
          throw malformed(`invalid escape \\${esc}`)
      }
    }
  }

  private validateSegment(seg: string): void {
    if (/[\x00-\x1F]/.test(seg)) throw malformed("unescaped control character in string")
  }

  private finishString(): void {
    const st = this.str!
    this.str = null
    if (st.role === "key") {
      const frame = this.strFrame!
      this.strFrame = null
      const key = st.exact
      if (frame.rootMode) {
        if (key === "data") {
          if (frame.seenData) throw malformed("duplicate root data key")
          frame.seenData = true
        }
        if (key === "cursor") {
          if (frame.seenCursor) throw malformed("duplicate root cursor key")
          frame.seenCursor = true
        }
      } else if (frame.ctx) {
        countNode(frame.ctx)
        if (frame.freeForm) {
          const budget = contentBudgetOf(frame.ctx, this.opts.target, false)
          const used = contentUsedOf(frame.ctx, this.opts.target, false)
          if (used + key.length > budget) {
            throw new CappedParseError("row-budget", "free-form key exceeds row content budget")
          }
          chargeContent(frame.ctx, this.opts.target, false, key.length)
        } else {
          chargeStructural(frame.ctx, key.length)
        }
      }
      frame.key = key
      frame.state = "colon"
      return
    }

    const parent = this.strParent
    const key = this.strKey
    this.strParent = null
    this.strKey = null

    if (st.role === "discard") {
      this.completeValue("", parent, key, true)
      return
    }
    if (st.role === "target") {
      // Graph slot already patched-in-progress by makePatcher; retained
      // string lands at tracker finalization (part frame close / row close).
      return
    }
    if (st.role === "structural") {
      chargeStructural(st.ctx!, st.exact.length)
      this.recordMeta(st.ctx!, st.path, null)
      this.checkTargetEngagement(st.path, st.exact, st.ctx!)
      this.completeValue(st.exact, parent, key, false)
      return
    }
    // content
    const { value, meta } = st.win!.finish()
    chargeContent(st.ctx!, this.opts.target, false, value.length)
    this.recordMeta(st.ctx!, st.path, meta)
    this.completeValue(value, parent, key, false)
  }

  // -- numbers -----------------------------------------------------------------

  private stepNumber(): boolean | typeof NEED_MORE {
    const n = this.num!
    for (;;) {
      if (this.pos >= this.buf.length) {
        if (!this.ended) return NEED_MORE
        this.finishNumber()
        return true
      }
      const c = this.buf[this.pos]
      const isDigit = c >= "0" && c <= "9"
      const pushRaw = () => {
        n.len++
        if (!n.rawDropped) {
          n.raw += c
          if (n.raw.length > 128) {
            n.rawDropped = true
            n.raw = ""
          }
        }
      }
      const pushDigit = (inFrac: boolean) => {
        const d = c.charCodeAt(0) - 48
        if (inFrac) n.fracLen++
        if (!n.seenNonZero && d === 0) return
        n.seenNonZero = true
        n.sigCount++
        if (n.sig.length < 100) n.sig += c
      }

      switch (n.phase) {
        case "minus": {
          if (c === "-") {
            n.negative = true
            pushRaw()
            this.pos++
            n.phase = "intFirst"
            break
          }
          n.phase = "intFirst"
          break
        }
        case "intFirst": {
          if (!isDigit) throw malformed("invalid number")
          n.intZero = c === "0"
          pushRaw()
          pushDigit(false)
          this.pos++
          n.phase = "int"
          break
        }
        case "int": {
          if (isDigit) {
            if (n.intZero) throw malformed("leading zero in number")
            pushRaw()
            pushDigit(false)
            this.pos++
            break
          }
          if (c === ".") {
            pushRaw()
            this.pos++
            n.phase = "fracFirst"
            break
          }
          if (c === "e" || c === "E") {
            pushRaw()
            this.pos++
            n.phase = "expSign"
            break
          }
          this.finishNumber()
          return true
        }
        case "fracFirst": {
          if (!isDigit) throw malformed("invalid number fraction")
          pushRaw()
          pushDigit(true)
          this.pos++
          n.phase = "frac"
          break
        }
        case "frac": {
          if (isDigit) {
            pushRaw()
            pushDigit(true)
            this.pos++
            break
          }
          if (c === "e" || c === "E") {
            pushRaw()
            this.pos++
            n.phase = "expSign"
            break
          }
          this.finishNumber()
          return true
        }
        case "expSign": {
          if (c === "+" || c === "-") {
            n.expNegative = c === "-"
            pushRaw()
            this.pos++
            n.phase = "expFirst"
            break
          }
          n.phase = "expFirst"
          break
        }
        case "expFirst": {
          if (!isDigit) throw malformed("invalid number exponent")
          pushRaw()
          n.expDigits++
          n.expValue = Math.min(10000, n.expValue * 10 + (c.charCodeAt(0) - 48))
          this.pos++
          n.phase = "exp"
          break
        }
        case "exp": {
          if (isDigit) {
            pushRaw()
            n.expDigits++
            n.expValue = Math.min(10000, n.expValue * 10 + (c.charCodeAt(0) - 48))
            this.pos++
            break
          }
          this.finishNumber()
          return true
        }
      }
    }
  }

  private finishNumber(): void {
    const n = this.num!
    this.num = null
    if (n.phase === "minus" || n.phase === "intFirst" || n.phase === "fracFirst" || n.phase === "expSign" || n.phase === "expFirst") {
      throw malformed("incomplete number")
    }
    let value: number
    if (!n.rawDropped) {
      value = Number(n.raw)
    } else if (!n.seenNonZero) {
      value = n.negative ? -0 : 0
    } else {
      const droppedSig = n.sigCount - n.sig.length
      const exp = (n.expNegative ? -n.expValue : n.expValue) - n.fracLen + droppedSig
      value = Number(`${n.negative ? "-" : ""}${n.sig}e${exp}`)
    }
    const parent = this.numParent
    const key = this.numKey
    this.numParent = null
    this.numKey = null
    this.numChild = null
    this.completeValue(value, parent, key, false)
  }

  private parseLiteral(
    parent: Frame | null,
    key: string | null,
    child: { ctx: BudgetCtx | null; freeForm: boolean; path: PathSeg[]; inherited: InheritedClass },
    discard: boolean,
  ): boolean | typeof NEED_MORE {
    const rest = this.buf.slice(this.pos, this.pos + 5)
    const candidates: Array<[string, unknown]> = [["true", true], ["false", false], ["null", null]]
    for (const [word, value] of candidates) {
      if (rest.startsWith(word)) {
        this.pos += word.length
        if (!discard && child.ctx) countNode(child.ctx)
        this.completeValue(value, parent, key, discard)
        return true
      }
      if (word.startsWith(rest) && this.pos + rest.length >= this.buf.length && !this.ended) {
        return NEED_MORE
      }
    }
    throw malformed("invalid literal")
  }

  // -- completion ----------------------------------------------------------------

  private completeValue(value: unknown, parent: Frame | null, key: string | null, discard: boolean): void {
    if (!parent) {
      this.rootValue = value
      this.rootDone = true
      return
    }
    if (parent.kind === "obj") {
      if (parent.rootMode && key === "cursor") {
        this.cursorValue = value
        this.cursorSeen = true
      }
      // Discard and root-envelope frames retain no entries: pushing them
      // would retain one slot per discarded key (memory ∝ discarded nodes).
      if (!parent.rootMode && parent.ctx !== null) {
        parent.entries.push([key ?? "", value])
      }
      parent.key = null
      parent.state = "commaOrEnd"
      return
    }
    // array
    if (parent.isMessages) {
      this.deliverRow(value)
      parent.count++
      parent.state = "commaOrEnd"
      return
    }
    if (!discard && parent.items) parent.items.push(value)
    parent.count++
    parent.state = "commaOrEnd"
  }

  private deliverRow(value: unknown): void {
    this.rowCount++
    // The row ctx was created for this element; recover it from the value's
    // frame bookkeeping: rows carry their ctx via the element frame stack —
    // instead, the ctx is stashed on the parser when the element started.
    const ctx = this.currentRowCtx
    this.currentRowCtx = null
    if (ctx) this.finalizeTargetTracker(ctx)
    this.opts.onMessageRow?.(value, ctx?.truncations ?? new Map())
  }

  private currentRowCtx: BudgetCtx | null = null

  private closeObject(frame: ObjFrame): void {
    this.stack.pop()
    if (frame.isTargetPart && frame.ctx) {
      this.finalizeTargetTracker(frame.ctx)
    }
    if (frame.rootMode) {
      this.rootDone = true
      return
    }
    const value = frame.ctx === null ? null : Object.fromEntries(frame.entries)
    if (value && typeof value === "object") frame.builtValue = value as Record<string, unknown>
    const parent = this.stack[this.stack.length - 1] ?? null
    const key = parent?.kind === "obj" ? parent.key : null
    const discard = frame.ctx === null
    if (parent?.kind === "arr" && parent.isMessages) {
      // Row object: ctx is the row ctx created at element start.
      this.currentRowCtx = frame.ctx
    }
    this.completeValue(value, parent, key, discard)
  }

  private closeArray(frame: ArrFrame): void {
    this.stack.pop()
    const parent = this.stack[this.stack.length - 1] ?? null
    const key = parent?.kind === "obj" ? parent.key : null
    if (frame.isMessages) {
      // Messages array itself completes the root (v1) or the data slot (v2).
      if (!parent) {
        this.rootDone = true
        return
      }
      parent.state = "commaOrEnd"
      if (parent.kind === "obj") parent.key = null
      return
    }
    const value = frame.items ?? []
    const discard = frame.ctx === null
    if (parent?.kind === "arr" && parent.isMessages) {
      this.currentRowCtx = frame.ctx
    }
    this.completeValue(value, parent, key, discard)
  }
}

export function parseCappedString(text: string, opts: CappedParseOptions = {}): CappedParseResult {
  const parser = new CappedParser(opts)
  parser.feed(text)
  const result = parser.finish()
  result.bytesRead = encoder ? encoder.encode(text).byteLength : utf8LengthFallback(text)
  if (result.bytesRead > READ_ABORT_BYTES) {
    throw new CappedParseError("read-abort", "input exceeds read abort bound")
  }
  return result
}

export async function parseCappedStream(
  chunks: AsyncIterable<Uint8Array>,
  opts: CappedParseOptions = {},
): Promise<CappedParseResult> {
  const parser = new CappedParser(opts)
  const decoder = new TextDecoder()
  let bytesRead = 0
  let yieldedAt = 0
  for await (const chunk of chunks) {
    bytesRead += chunk.byteLength
    if (bytesRead > READ_ABORT_BYTES) {
      throw new CappedParseError("read-abort", `read abort at ${bytesRead} bytes`)
    }
    // Decode+feed in bounded pieces: a single huge transport chunk
    // must not materialize as one giant string + buffer copy.
    for (let off = 0; off < chunk.byteLength; off += 256 * 1024) {
      parser.feed(decoder.decode(chunk.subarray(off, off + 256 * 1024), { stream: true }))
    }
    // Cooperative macrotask yield every 1 MiB: native transport
    // events (expo/fetch didReceiveResponseData, XHR progress) queue
    // on the JS event loop's macrotask side; a microtask-only consume
    // loop starves them while a fast producer fills the Java-side
    // queue (harness hp2/hp4 Java peaks). Yielding bounds the native
    // queue by drain rate instead of body size; 1 MiB keeps each
    // JS-blocking parse stretch short against a concurrent SSE
    // stream's progress events.
    if (bytesRead - yieldedAt >= 1024 * 1024) {
      yieldedAt = bytesRead
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  parser.feed(decoder.decode())
  const result = parser.finish()
  result.bytesRead = bytesRead
  return result
}
