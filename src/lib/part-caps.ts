// Per-part caps, truncation affordance helpers, retention counters
// (#331 byte-bound fix, design §2/§4).
//
// One helper set applied at every ingestion point (v2 shaping, v1 row
// mapping, v1 SSE yield, v2 translator emission, delta path): capPart
// deep-walks every string in the part graph, applies the §2.1 field caps
// plus the per-part retained-node cap, and aggregates Part.truncated.
// Walkers count retained chars AND retained nodes (object/array/string/
// number/boolean/null/key each = 1, keys charged as chars) so the store
// budgets in message-merge.ts bound graph overhead, not just string bytes.
//
// Pure module: type-only imports from sdk.ts/capped-json.ts, so it runs
// under plain `node --test`.

import type { Message, Part } from "./sdk"
import type { TruncationMeta } from "./capped-json"

const Ki = 1024
const Mi = 1024 * 1024

export const TEXT_CAP = { head: 192 * Ki, tail: 64 * Ki }
export const REASONING_CAP = { head: 96 * Ki, tail: 32 * Ki }
export const TOOL_OUTPUT_CAP = { head: 128 * Ki, tail: 128 * Ki }
export const INPUT_STRING_CAP = 128 * Ki
export const INPUT_TOTAL_CAP = 256 * Ki
export const FILE_PAYLOAD_CAP = 2 * Mi
export const SUBTASK_CAP = 32 * Ki
export const OTHER_STRING_CAP = 8 * Ki
export const PER_MESSAGE_CHAR_CAP = 512 * Ki
export const TARGET_AGGREGATE_CAP = 4.5 * Mi
export const PARTS_PER_MESSAGE_CAP = 256
export const PER_PART_NODE_CAP = 2_000
export const PER_MESSAGE_NODE_CAP = 20_000
export const INFO_NODE_CAP = 200
export const INFO_ERROR_CAP = 8 * Ki
export const INFO_COSMETIC_CAP = 1 * Ki
export const DISPLAY_SLICE_CAP = 64 * Ki
export const SHEET_TEXT_CAP = 256 * Ki

export interface PartTruncationInfo {
  /** Tokenizer meta for the part's primary field, when truncated there. */
  primaryMeta?: TruncationMeta
  /** Sum of originalBytes over every truncated field of the part. */
  originalBytes: number
  /** Any tool-input string truncated (tokenizer or walker). */
  inputTruncated?: boolean
  /** File payload truncated -> placeholder (0 payload retained). */
  filePlaceholder?: boolean
}

export interface CapPartOptions {
  trunc?: PartTruncationInfo
  /** Target-mode primary caps (Load full): primary retained up to 4 Mi. */
  targetPrimary?: { head: number; tail: number }
}

// --- utf8 helpers -------------------------------------------------------------

const encoder: { encode(input: string): Uint8Array } | null =
  typeof TextEncoder !== "undefined" ? new TextEncoder() : null

/** UTF-8 byte length, chunkwise native TextEncoder (no retained encoding). */
export function utf8ByteLength(s: string): number {
  if (!s) return 0
  if (!/[^\x00-\x7F]/.test(s)) return s.length
  if (!encoder) {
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
  let total = 0
  let i = 0
  while (i < s.length) {
    let end = Math.min(s.length, i + 64 * Ki)
    if (end < s.length) {
      const c = s.charCodeAt(end - 1)
      if (c >= 0xd800 && c <= 0xdbff) end++
    }
    total += encoder.encode(s.slice(i, end)).byteLength
    i = end
  }
  return total
}

/** Chunked join-copy: materializes a fresh string so slices never retain a parent. */
export function joinCopy(s: string): string {
  if (s.length <= 16 * Ki) return s.split("").join("")
  const chunks: string[] = []
  for (let i = 0; i < s.length; i += 16 * Ki) chunks.push(s.slice(i, i + 16 * Ki))
  return chunks.join("")
}

/**
 * Slice a tokenizer-retained value (head+tail concatenated) down to field
 * caps using its truncation meta. Materialized through a chunked join-copy.
 */
export function sliceRetained(value: string, meta: TruncationMeta, fieldHead: number, fieldTail: number): string {
  const head = value.slice(0, meta.headChars)
  const tail = value.slice(meta.headChars)
  const tailPart = fieldTail > 0 ? tail.slice(Math.max(0, tail.length - fieldTail)) : ""
  return joinCopy(head.slice(0, fieldHead) + tailPart)
}

function sliceHeadTail(value: string, head: number, tail: number): { text: string; headChars: number; truncated: boolean } {
  if (value.length <= head + tail) return { text: value, headChars: value.length, truncated: false }
  return { text: joinCopy(value.slice(0, head) + value.slice(value.length - tail)), headChars: head, truncated: true }
}

// --- walkers (chars + nodes, keys charged) ------------------------------------

// Shaping depth bound: capPart replaces subtrees past this depth with
// null (counted as dropped), so the retained graph is depth-bounded by
// construction. The accounting walkers below are exact at ANY depth —
// they never stop at this bound (#331 Stage 4 F1).
const WALK_DEPTH_MAX = 32

interface WalkTotals {
  chars: number
  nodes: number
}

/**
 * Define an own enumerable data property. Plain assignment would let a
 * "__proto__" key set the prototype instead of becoming an own counted
 * key, hiding its chars/nodes from every budget (#331 Stage 4 F1).
 */
function setOwn(out: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true })
}

function walkValue(value: unknown, _depth: number, seen: WeakSet<object>, totals: WalkTotals): void {
  // Exact iterative walk: no depth cutoff, so no retained char or node
  // hides past any depth (the tokenizer admits depth 512). The explicit
  // stack keeps hostile depth from overflowing the call stack. Cycles
  // and shared refs count once at first encounter — the retained graph
  // holds them once, and the node above the break was already counted.
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const v = stack.pop()
    totals.nodes++
    if (typeof v === "string") {
      totals.chars += v.length
      continue
    }
    if (v === null || typeof v !== "object") continue
    if (seen.has(v)) continue
    seen.add(v)
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item)
      continue
    }
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      totals.nodes++
      totals.chars += k.length
      stack.push(val)
    }
  }
}

export function partRetainedChars(part: Part): number {
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(part, 0, new WeakSet(), t)
  return t.chars
}

export function partRetainedNodes(part: Part): number {
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(part, 0, new WeakSet(), t)
  return t.nodes
}

export function infoRetainedChars(info: Message): number {
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(info, 0, new WeakSet(), t)
  return t.chars
}

export function infoRetainedNodes(info: Message): number {
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(info, 0, new WeakSet(), t)
  return t.nodes
}

export function windowRetainedChars(messages: Message[], parts: Record<string, Part[]>): number {
  let total = 0
  for (const m of messages) total += infoRetainedChars(m)
  for (const list of Object.values(parts)) for (const p of list) total += partRetainedChars(p)
  return total
}

export function windowRetainedNodes(messages: Message[], parts: Record<string, Part[]>): number {
  let total = 0
  for (const m of messages) total += infoRetainedNodes(m)
  for (const list of Object.values(parts)) for (const p of list) total += partRetainedNodes(p)
  return total
}

export function windowTotalParts(parts: Record<string, Part[]>): number {
  let total = 0
  for (const list of Object.values(parts)) total += list.length
  return total
}

function countNodes(value: unknown): number {
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(value, 0, new WeakSet(), t)
  return t.nodes
}

function estimateSubtreeBytes(value: unknown, _depth: number, seen: WeakSet<object>): number {
  // Exact at any depth (iterative; see walkValue). A cycle/shared ref
  // contributes the 2-byte placeholder it was counted as at first
  // encounter, matching the walker's once-only accounting.
  let total = 0
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const v = stack.pop()
    if (typeof v === "string") {
      total += utf8ByteLength(v) + 2
      continue
    }
    if (typeof v === "number" || typeof v === "boolean") {
      total += String(v).length
      continue
    }
    if (v === null || v === undefined) {
      total += 4
      continue
    }
    if (typeof v !== "object") {
      total += String(v).length
      continue
    }
    if (seen.has(v)) {
      total += 2
      continue
    }
    seen.add(v)
    total += 2
    if (Array.isArray(v)) {
      for (const item of v) {
        total += 1
        stack.push(item)
      }
      continue
    }
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      total += k.length + 3 + 1
      stack.push(val)
    }
  }
  return total
}

/** Wire-size estimate for the v1-fallback refusal (design §4). */
export function estimatePartWireBytes(part: Part): number {
  if (part.truncated?.originalBytes !== undefined) return part.truncated.originalBytes
  const t: WalkTotals = { chars: 0, nodes: 0 }
  walkValue(part, 0, new WeakSet(), t)
  // Chars approximate bytes for the estimate; info strings measured exactly
  // by the caller via utf8ByteLength where the design pins it.
  return t.chars
}

export function estimateWindowWireBytes(messages: Message[], parts: Record<string, Part[]>): number {
  let total = 0
  for (const m of messages) {
    const t: WalkTotals = { chars: 0, nodes: 0 }
    walkValue(m, 0, new WeakSet(), t)
    total += t.chars
  }
  for (const list of Object.values(parts)) for (const p of list) total += estimatePartWireBytes(p)
  return Math.ceil(total * 1.15)
}

// --- capPart ------------------------------------------------------------------

const IDENTITY_KEYS = new Set(["id", "sessionID", "messageID", "type", "tool", "callID", "status", "mime"])

interface CapState {
  originalBytes: number
  inputTruncated: boolean
  primaryHeadChars: number | undefined
  primaryTruncated: boolean
  droppedNodes: number
  droppedBytes: number
}

function primaryCapsFor(part: Part, opts?: CapPartOptions): { head: number; tail: number } {
  if (opts?.targetPrimary) return opts.targetPrimary
  if (part.type === "reasoning") return REASONING_CAP
  if (part.type === "tool") return TOOL_OUTPUT_CAP
  return TEXT_CAP
}

function capPrimaryString(
  value: string,
  part: Part,
  opts: CapPartOptions | undefined,
  state: CapState,
): string {
  const caps = primaryCapsFor(part, opts)
  const meta = opts?.trunc?.primaryMeta
  if (meta) {
    const sliced = sliceRetained(value, meta, caps.head, caps.tail)
    state.primaryTruncated = true
    state.primaryHeadChars = Math.min(meta.headChars, caps.head)
    if (sliced.length >= meta.originalChars) {
      state.primaryTruncated = false
      state.primaryHeadChars = undefined
    }
    return sliced
  }
  const r = sliceHeadTail(value, caps.head, caps.tail)
  if (r.truncated) {
    state.primaryTruncated = true
    state.primaryHeadChars = r.headChars
    state.originalBytes += utf8ByteLength(value)
  }
  return r.text
}

function capGenericString(value: string, cap: number, state: CapState, isInput: boolean): string {
  if (value.length <= cap) return value
  state.originalBytes += utf8ByteLength(value)
  if (isInput) state.inputTruncated = true
  return joinCopy(value.slice(0, cap))
}

/**
 * Rebuild a value under a node allowance. Allowance is spent depth-first in
 * key order (callers order keys so identity/primary/output shape before
 * input/unknown subtrees); an exhausted subtree is replaced by null and
 * counted into state.droppedNodes/droppedBytes.
 */
function rebuildWithNodeBudget(
  value: unknown,
  budget: { left: number },
  state: CapState,
  inInput: boolean,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (budget.left <= 0) {
    state.droppedNodes += countNodes(value)
    state.droppedBytes += estimateSubtreeBytes(value, 0, new WeakSet())
    if (inInput) state.inputTruncated = true
    return null
  }
  budget.left--
  if (value === null || typeof value !== "object") return value
  if (depth >= WALK_DEPTH_MAX || seen.has(value)) {
    state.droppedNodes += countNodes(value)
    state.droppedBytes += estimateSubtreeBytes(value, 0, new WeakSet())
    if (inInput) state.inputTruncated = true
    return null
  }
  seen.add(value)
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (let i = 0; i < value.length; i++) {
      if (budget.left <= 0) {
        // Truncate the array: appending a null per dropped element would
        // keep the node count (each null is a node), defeating the cap.
        for (let j = i; j < value.length; j++) {
          state.droppedNodes += countNodes(value[j])
          state.droppedBytes += estimateSubtreeBytes(value[j], 0, new WeakSet())
        }
        if (inInput) state.inputTruncated = true
        break
      }
      out.push(rebuildWithNodeBudget(value[i], budget, state, inInput, depth + 1, seen))
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (budget.left <= 0) {
      state.droppedNodes += 1 + countNodes(v)
      state.droppedBytes += k.length + 3 + estimateSubtreeBytes(v, 0, new WeakSet())
      if (inInput || k === "input") state.inputTruncated = true
      continue
    }
    budget.left-- // the key node
    setOwn(out, k, rebuildWithNodeBudget(v, budget, state, inInput || k === "input", depth + 1, seen))
  }
  return out
}

const STATE_KEY_ORDER = ["status", "title", "error", "output", "time", "input"]

function orderStateKeys(state: Record<string, unknown>): Array<[string, unknown]> {
  const entries = Object.entries(state)
  const rank = (k: string) => {
    const i = STATE_KEY_ORDER.indexOf(k)
    return i === -1 ? STATE_KEY_ORDER.length : i
  }
  return entries.sort((a, b) => rank(a[0]) - rank(b[0]))
}

function capValueStrings(
  value: unknown,
  path: string[],
  part: Part,
  opts: CapPartOptions | undefined,
  state: CapState,
  depth: number,
  seen: Map<object, unknown>,
): unknown {
  if (typeof value === "string") {
    const key = path[path.length - 1] ?? ""
    const inInput = path.includes("input")
    const isPrimary =
      (path.length === 1 && key === "text" && (part.type === "text" || part.type === "reasoning")) ||
      (path.length === 2 && path[0] === "state" && key === "output" && part.type === "tool")
    if (isPrimary) return capPrimaryString(value, part, opts, state)
    if (path.length === 1 && IDENTITY_KEYS.has(key)) return value
    if (part.type === "file" && path.length === 1 && key === "url") {
      if (opts?.trunc?.filePlaceholder || value.length > FILE_PAYLOAD_CAP) {
        if (!opts?.trunc?.filePlaceholder) state.originalBytes += utf8ByteLength(value)
        state.primaryTruncated = true
        return ""
      }
      return value
    }
    if (path.length === 1 && (key === "prompt" || key === "description")) {
      return capGenericString(value, SUBTASK_CAP, state, false)
    }
    if (inInput) {
      // Per-string input cap now; the 256 Ki total is enforced by
      // enforceInputTotal's second pass over the capped part.
      return capGenericString(value, INPUT_STRING_CAP, state, true)
    }
    return capGenericString(value, OTHER_STRING_CAP, state, false)
  }
  if (value === null || typeof value !== "object") return value
  if (depth >= WALK_DEPTH_MAX) {
    // Depth bound (#331 Stage 4 F1): a subtree past depth 32 is dropped
    // unconditionally — replaced by null and charged to the dropped
    // accounting with exact (depth-blind-free) counts — instead of
    // being retained uncapped where no walker could see it.
    state.droppedNodes += countNodes(value)
    state.droppedBytes += estimateSubtreeBytes(value, 0, new WeakSet())
    if (path.includes("input")) state.inputTruncated = true
    return null
  }
  if (seen.has(value)) return seen.get(value)
  if (Array.isArray(value)) {
    const out: unknown[] = []
    seen.set(value, out)
    value.forEach((item, i) => {
      out.push(capValueStrings(item, [...path, String(i)], part, opts, state, depth + 1, seen))
    })
    return out
  }
  const entries = path.length === 1 && path[0] === "state"
    ? orderStateKeys(value as Record<string, unknown>)
    : Object.entries(value as Record<string, unknown>)
  const out: Record<string, unknown> = {}
  seen.set(value, out)
  for (const [k, v] of entries) {
    setOwn(out, k, capValueStrings(v, [...path, k], part, opts, state, depth + 1, seen))
  }
  return out
}

/** Reduce tool-input strings largest-first until their total fits the cap. */
function enforceInputTotal(part: Part, state: CapState): Part {
  const input = part.state?.input
  if (input === undefined) return part
  const strings: Array<{ parent: Record<string, unknown> | unknown[]; key: string | number; len: number }> = []
  const collect = (v: unknown, parent: Record<string, unknown> | unknown[] | null, key: string | number, depth: number, seen: WeakSet<object>) => {
    if (typeof v === "string") {
      if (parent) strings.push({ parent, key, len: v.length })
      return
    }
    if (v === null || typeof v !== "object" || seen.has(v)) return
    seen.add(v)
    if (Array.isArray(v)) v.forEach((item, i) => collect(item, v, i, depth + 1, seen))
    else Object.entries(v as Record<string, unknown>).forEach(([k, val]) => collect(val, v as Record<string, unknown>, k, depth + 1, seen))
  }
  if (typeof input === "string") {
    if (input.length <= INPUT_TOTAL_CAP) return part
    state.inputTruncated = true
    return {
      ...part,
      state: { ...part.state, status: part.state?.status ?? "pending", input: joinCopy(input.slice(0, INPUT_TOTAL_CAP)) },
    }
  }
  collect(input, null, "", 0, new WeakSet())
  let total = strings.reduce((a, s) => a + s.len, 0)
  if (total <= INPUT_TOTAL_CAP) return part
  state.inputTruncated = true
  strings.sort((a, b) => b.len - a.len)
  for (const s of strings) {
    if (total <= INPUT_TOTAL_CAP) break
    const excess = total - INPUT_TOTAL_CAP
    const current = (s.parent as Record<string, unknown>)[s.key as string] as string
    const keep = Math.max(0, current.length - excess)
    const sliced = joinCopy(current.slice(0, keep))
    if (Array.isArray(s.parent)) s.parent[s.key as number] = sliced
    else setOwn(s.parent as Record<string, unknown>, s.key as string, sliced)
    total -= current.length - keep
  }
  return part
}

export function capPart(part: Part, opts?: CapPartOptions): Part {
  const state: CapState = {
    originalBytes: opts?.trunc?.originalBytes ?? 0,
    inputTruncated: opts?.trunc?.inputTruncated ?? false,
    primaryHeadChars: undefined,
    primaryTruncated: false,
    droppedNodes: 0,
    droppedBytes: 0,
  }
  let capped = capValueStrings(part, [], part, opts, state, 0, new Map()) as Part
  capped = enforceInputTotal(capped, state)

  // Per-part retained-node cap: rebuild with a 2,000-node allowance spent
  // identity/primary -> output -> input/unknown (state keys reordered).
  if (partRetainedNodes(capped) > PER_PART_NODE_CAP) {
    // Reserve nodes for the truncated meta attached after the rebuild
    // (object + up to 4 keys + 4 values) so the final part stays capped.
    const budget = { left: PER_PART_NODE_CAP - 12 }
    const ordered: Record<string, unknown> = {}
    const src = capped as unknown as Record<string, unknown>
    const partKeyOrder = ["id", "sessionID", "messageID", "type", "tool", "callID", "time", "mime", "filename", "url", "text", "state"]
    const keys = Object.keys(src).sort((a, b) => {
      const ra = partKeyOrder.indexOf(a)
      const rb = partKeyOrder.indexOf(b)
      return (ra === -1 ? partKeyOrder.length : ra) - (rb === -1 ? partKeyOrder.length : rb)
    })
    budget.left-- // part object node
    for (const k of keys) {
      if (budget.left <= 0) {
        state.droppedNodes += 1 + countNodes(src[k])
        state.droppedBytes += k.length + 3 + estimateSubtreeBytes(src[k], 0, new WeakSet())
        if (k === "state") state.inputTruncated = true
        continue
      }
      budget.left-- // key node
      if (k === "state" && src[k] && typeof src[k] === "object" && !Array.isArray(src[k])) {
        const stObj: Record<string, unknown> = {}
        budget.left-- // state object node
        for (const [sk, sv] of orderStateKeys(src[k] as Record<string, unknown>)) {
          if (budget.left <= 0) {
            state.droppedNodes += 1 + countNodes(sv)
            state.droppedBytes += sk.length + 3 + estimateSubtreeBytes(sv, 0, new WeakSet())
            if (sk === "input") state.inputTruncated = true
            continue
          }
          budget.left--
          setOwn(stObj, sk, rebuildWithNodeBudget(sv, budget, state, sk === "input", 2, new WeakSet()))
        }
        setOwn(ordered, k, stObj)
      } else {
        setOwn(ordered, k, rebuildWithNodeBudget(src[k], budget, state, k === "input", 1, new WeakSet()))
      }
    }
    capped = ordered as unknown as Part
  }

  const originalBytes = state.originalBytes + state.droppedBytes
  const truncated = state.primaryTruncated || state.inputTruncated || state.droppedNodes > 0 || originalBytes > 0
  if (!truncated) {
    const { truncated: _drop, ...rest } = capped
    return rest as Part
  }
  return {
    ...capped,
    truncated: {
      originalBytes,
      ...(state.primaryTruncated && state.primaryHeadChars !== undefined ? { headChars: state.primaryHeadChars } : {}),
      ...(state.inputTruncated ? { inputTruncated: true } : {}),
      ...(state.droppedNodes > 0 ? { droppedNodes: state.droppedNodes } : {}),
    },
  }
}

// --- message info caps --------------------------------------------------------

const STRUCTURAL_INFO_KEYS = new Set(["id", "sessionID", "role", "parentID"])

function sliceInfoStrings(value: unknown, key: string, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    if (STRUCTURAL_INFO_KEYS.has(key)) return value
    if (key === "message" && depth === 2) return value.length > INFO_ERROR_CAP ? joinCopy(value.slice(0, INFO_ERROR_CAP)) : value
    return value.length > INFO_COSMETIC_CAP ? joinCopy(value.slice(0, INFO_COSMETIC_CAP)) : value
  }
  if (value === null || typeof value !== "object") return value
  // Past the shaping depth bound (or a cycle/shared ref) the subtree is
  // dropped, never retained uncapped (#331 Stage 4 F1).
  if (depth >= WALK_DEPTH_MAX || seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => sliceInfoStrings(item, key, depth + 1, seen))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) setOwn(out, k, sliceInfoStrings(v, k, depth + 1, seen))
  return out
}

const KNOWN_INFO_KEYS = new Set([
  "id", "sessionID", "role", "parentID", "time", "agent", "model", "modelID",
  "providerID", "cost", "tokens", "error", "finish",
])

export function capMessageInfo(info: Message): Message {
  let out = sliceInfoStrings(info, "", 0, new WeakSet()) as unknown as unknown as Message
  if (infoRetainedNodes(out) <= INFO_NODE_CAP) return out
  // Drop unknown-key subtrees first, then cosmetic subtrees; structural
  // info is never dropped.
  const rec = { ...(out as unknown as Record<string, unknown>) }
  for (const k of Object.keys(rec)) {
    if (infoRetainedNodes(rec as unknown as Message) <= INFO_NODE_CAP) break
    if (!KNOWN_INFO_KEYS.has(k)) delete rec[k]
  }
  for (const k of ["tokens", "model", "cost", "finish", "agent"]) {
    if (infoRetainedNodes(rec as unknown as Message) <= INFO_NODE_CAP) break
    delete rec[k]
  }
  out = rec as unknown as Message
  return out
}

/** Enforcement info-slice tiers: error 8K->1K->256->0, then cosmetic 1K->256->0. */
export function sliceMessageInfo(info: Message, tier: number): Message {
  const errorCaps = [INFO_ERROR_CAP, 1 * Ki, 256, 0]
  const cosmeticCaps = [INFO_COSMETIC_CAP, INFO_COSMETIC_CAP, INFO_COSMETIC_CAP, INFO_COSMETIC_CAP, 256, 0]
  const errorCap = errorCaps[Math.min(tier, 3)]
  const cosmeticCap = cosmeticCaps[Math.min(tier, 5)]
  const walk = (value: unknown, key: string, depth: number, seen: WeakSet<object>): unknown => {
    if (typeof value === "string") {
      if (STRUCTURAL_INFO_KEYS.has(key)) return value
      const cap = key === "message" && depth === 2 ? errorCap : cosmeticCap
      return value.length > cap ? joinCopy(value.slice(0, cap)) : value
    }
    if (value === null || typeof value !== "object") return value
    if (depth >= WALK_DEPTH_MAX || seen.has(value)) return null
    seen.add(value)
    if (Array.isArray(value)) return value.map((item) => walk(item, key, depth + 1, seen))
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) setOwn(out, k, walk(v, k, depth + 1, seen))
    return out
  }
  return walk(info, "", 0, new WeakSet()) as unknown as Message
}

/** Enforcement info-node-trim: drop cosmetic/unknown subtrees toward the structural floor. */
export function trimMessageInfoNodes(info: Message): Message {
  const rec = { ...(info as unknown as Record<string, unknown>) }
  for (const k of Object.keys(rec)) {
    if (!KNOWN_INFO_KEYS.has(k)) delete rec[k]
  }
  for (const k of ["tokens", "model", "cost", "finish", "agent", "modelID", "providerID"]) delete rec[k]
  const err = rec.error as { message?: string } | undefined
  if (err && (!err.message || err.message.length === 0)) delete rec.error
  return rec as unknown as Message
}

// --- stub ---------------------------------------------------------------------

function stubTime(time: { start?: number; end?: number } | undefined): { start?: number; end?: number } | undefined {
  if (!time) return undefined
  const out: { start?: number; end?: number } = {}
  if (typeof time.start === "number") out.start = time.start
  if (typeof time.end === "number") out.end = time.end
  return out
}

/**
 * Retention-evicted stub (design §2.5): field-by-field rebuild — no wire
 * sub-object reference survives (time -> {start,end}, error -> {message}),
 * so the <=40-node stub floor holds by construction.
 */
export function stubPart(part: Part, previewTier: number): Part {
  const originalBytes = part.truncated?.originalBytes ?? estimatePartWireBytes(part)
  const stub: Part = {
    id: part.id,
    ...(part.sessionID !== undefined ? { sessionID: part.sessionID } : {}),
    messageID: part.messageID,
    type: part.type,
    ...(part.tool !== undefined ? { tool: part.tool } : {}),
    ...(part.callID !== undefined ? { callID: part.callID } : {}),
    ...(part.mime !== undefined ? { mime: part.mime } : {}),
    ...(stubTime(part.time) ? { time: stubTime(part.time) } : {}),
    truncated: { originalBytes, stub: true },
  }
  if (part.type === "text" || part.type === "reasoning") {
    stub.text = previewTier > 0 ? joinCopy((part.text ?? "").slice(0, previewTier)) : ""
  } else if (part.type === "tool") {
    const st = part.state
    // Stub state is exactly {status, title, error} (design §2.5) — no
    // state.time; the part-level time above carries {start,end}.
    stub.state = {
      status: st?.status ?? "pending",
      ...(st?.title !== undefined ? { title: joinCopy(st.title.slice(0, previewTier)) } : {}),
      ...(st?.error?.message !== undefined ? { error: { message: joinCopy(st.error.message.slice(0, previewTier)) } } : {}),
    }
  } else if (part.type === "file") {
    stub.url = ""
    if (part.filename !== undefined) stub.filename = joinCopy(part.filename.slice(0, previewTier))
  }
  return stub
}

export function isStub(part: Part): boolean {
  return part.truncated?.stub === true
}

export function isFilePlaceholder(part: Part): boolean {
  return part.type === "file" && part.truncated !== undefined && !part.url
}

// --- per-message caps -----------------------------------------------------------

export interface CappedMessage {
  info: Message
  parts: Part[]
  droppedPartCount: number
}

export function capMessageWithParts(
  info: Message,
  parts: Part[],
  opts?: { targetPartID?: string; targetMessage?: boolean; partTrunc?: Map<string, PartTruncationInfo> },
): CappedMessage {
  const cappedInfo = capMessageInfo(info)
  const kept = parts.slice(0, PARTS_PER_MESSAGE_CAP)
  const droppedPartCount = parts.length - kept.length
  const isTargetMessage = opts?.targetMessage === true || opts?.targetPartID !== undefined
  let capped = kept.map((p) =>
    capPart(p, {
      trunc: opts?.partTrunc?.get(p.id),
      ...(opts?.targetPartID === p.id ? { targetPrimary: { head: 3 * Mi, tail: 1 * Mi } } : {}),
    }),
  )

  const charCap = isTargetMessage ? TARGET_AGGREGATE_CAP : PER_MESSAGE_CHAR_CAP
  const totalChars = () => capped.reduce((a, p) => a + partRetainedChars(p), 0) + infoRetainedChars(cappedInfo)
  const totalNodes = () => capped.reduce((a, p) => a + partRetainedNodes(p), 0) + infoRetainedNodes(cappedInfo)

  // Node cap first: stub node-heaviest parts (nodes desc, chars desc, index desc).
  while (totalNodes() > PER_MESSAGE_NODE_CAP) {
    let best = -1
    let bestNodes = -1
    let bestChars = -1
    capped.forEach((p, i) => {
      if (isStub(p) || p.id === opts?.targetPartID) return
      const n = partRetainedNodes(p)
      const c = partRetainedChars(p)
      if (n > bestNodes || (n === bestNodes && c >= bestChars)) {
        best = i
        bestNodes = n
        bestChars = c
      }
    })
    if (best === -1) break
    capped[best] = stubPart(capped[best], 256)
  }
  // Char cap: stub largest parts first (chars desc, index desc).
  while (totalChars() > charCap) {
    let best = -1
    let bestChars = -1
    capped.forEach((p, i) => {
      if (isStub(p) || p.id === opts?.targetPartID) return
      const c = partRetainedChars(p)
      if (c >= bestChars) {
        best = i
        bestChars = c
      }
    })
    if (best === -1) break
    capped[best] = stubPart(capped[best], 256)
  }
  // Target aggregate remainder: if the target part's secondary strings push
  // past 4.5 Mi after stubbing everything else, cut its input first.
  if (isTargetMessage && totalChars() > charCap && opts?.targetPartID) {
    const idx = capped.findIndex((p) => p.id === opts.targetPartID)
    if (idx !== -1 && capped[idx].state?.input !== undefined) {
      const excess = totalChars() - charCap
      const p = capped[idx]
      const inputStr = typeof p.state?.input === "string" ? p.state.input : null
      if (inputStr !== null) {
        capped[idx] = {
          ...p,
          state: {
            ...p.state,
            status: p.state?.status ?? "pending",
            input: joinCopy(inputStr.slice(0, Math.max(0, inputStr.length - excess))),
          },
          truncated: { ...(p.truncated ?? { originalBytes: 0 }), inputTruncated: true },
        }
      }
    }
  }
  return { info: cappedInfo, parts: capped, droppedPartCount }
}

// --- delta accumulation ---------------------------------------------------------

export interface DeltaCapResult {
  next: string
  /** Retained-char change (next.length - current.length). */
  netDelta: number
  /** Chars appended to the logical stream (for originalBytes growth). */
  appendedChars: number
  headChars: number | undefined
  truncated: boolean
}

/**
 * Cap-aware delta append: fills the head, then rolls the tail window.
 * `headChars` is the current truncation boundary when already truncated.
 */
export function capDeltaAppend(
  current: string,
  delta: string,
  cap: { head: number; tail: number },
  headChars?: number,
): DeltaCapResult {
  if (headChars === undefined) {
    const combined = current + delta
    if (combined.length <= cap.head + cap.tail) {
      return { next: combined, netDelta: delta.length, appendedChars: delta.length, headChars: undefined, truncated: false }
    }
    const next = joinCopy(combined.slice(0, cap.head) + combined.slice(combined.length - cap.tail))
    return { next, netDelta: next.length - current.length, appendedChars: delta.length, headChars: cap.head, truncated: true }
  }
  const head = current.slice(0, headChars)
  const tail = current.slice(headChars)
  const rolled = tail + delta
  const nextTail = cap.tail > 0 ? rolled.slice(Math.max(0, rolled.length - cap.tail)) : ""
  const next = joinCopy(head + nextTail)
  return { next, netDelta: next.length - current.length, appendedChars: delta.length, headChars, truncated: true }
}

// --- bounded serializer + display slice -----------------------------------------

export const BOUNDED_STRINGIFY_CAP = 256 * Ki

export function boundedStringify(value: unknown): string {
  const out: string[] = []
  let used = 0
  let stopped = false
  const push = (s: string) => {
    if (stopped) return
    if (used + s.length > BOUNDED_STRINGIFY_CAP - 16) {
      stopped = true
      return
    }
    out.push(s)
    used += s.length
  }
  const write = (v: unknown, depth: number, indent: string): void => {
    if (stopped) return
    if (typeof v === "string") {
      const capped = v.length > 4 * Ki ? v.slice(0, 4 * Ki) + "…" : v
      push(JSON.stringify(capped))
      return
    }
    if (typeof v === "number" || typeof v === "boolean") {
      push(String(v))
      return
    }
    if (v === null || v === undefined) {
      push("null")
      return
    }
    if (depth >= 6) {
      push('"…"')
      return
    }
    if (Array.isArray(v)) {
      if (v.length === 0) {
        push("[]")
        return
      }
      push("[\n")
      const items = v.slice(0, 100)
      items.forEach((item, i) => {
        push(indent + "  ")
        write(item, depth + 1, indent + "  ")
        if (i < items.length - 1) push(",")
        push("\n")
      })
      if (v.length > 100) push(indent + `  "… ${v.length - 100} more items"\n`)
      push(indent + "]")
      return
    }
    if (typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>)
      if (entries.length === 0) {
        push("{}")
        return
      }
      push("{\n")
      const shown = entries.slice(0, 100)
      shown.forEach(([k, val], i) => {
        push(indent + "  " + JSON.stringify(k) + ": ")
        write(val, depth + 1, indent + "  ")
        if (i < shown.length - 1) push(",")
        push("\n")
      })
      if (entries.length > 100) push(indent + `  "…": "${entries.length - 100} more properties"\n`)
      push(indent + "}")
      return
    }
    push(JSON.stringify(String(v)))
  }
  write(value, 0, "")
  let result = out.join("")
  if (stopped) result += "\n…[truncated]"
  if (result.length > BOUNDED_STRINGIFY_CAP) result = result.slice(0, BOUNDED_STRINGIFY_CAP - 13) + "\n…[truncated]"
  return result
}

/** Tool-output display slice: head 32 Ki + marker + tail 32 Ki past 64 Ki. */
export function displaySliceToolOutput(output: string, markerLine: string): string {
  if (output.length <= DISPLAY_SLICE_CAP) return output
  const half = DISPLAY_SLICE_CAP / 2
  return output.slice(0, half) + "\n" + markerLine + "\n" + output.slice(output.length - half)
}

/** Structured display slice for renderers that show head/marker/tail as
 * separate bounded blocks. Null when the output fits unsliced. */
export function displaySliceParts(
  output: string,
  markerLine: string,
): { head: string; marker: string; tail: string } | null {
  if (output.length <= DISPLAY_SLICE_CAP) return null
  const half = DISPLAY_SLICE_CAP / 2
  return { head: output.slice(0, half), marker: markerLine, tail: output.slice(output.length - half) }
}

export function formatSize(bytes: number): string {
  if (bytes >= Mi) return `${(bytes / Mi).toFixed(1)} MiB`
  if (bytes >= Ki) return `${Math.round(bytes / Ki)} KiB`
  return `${bytes} B`
}

// --- retention counter (exhaustive mutation union, design §4) -------------------

export interface RetentionCounter {
  chars: number
  parts: number
  nodes: number
}

export type CounterMutation =
  | { kind: "temp-add"; chars: number; parts: number; nodes: number }
  | { kind: "temp-resolve"; tempChars: number; tempParts: number; tempNodes: number; newInfoChars: number; newInfoNodes: number }
  | { kind: "info-replace"; oldInfoChars: number; newInfoChars: number; oldInfoNodes: number; newInfoNodes: number }
  | { kind: "message-add"; infoChars: number; infoNodes: number }
  | { kind: "part-replace"; oldChars: number; newChars: number; oldNodes: number; newNodes: number }
  | { kind: "part-add"; chars: number; nodes: number }
  | { kind: "delta"; netDelta: number; createdField: boolean; fieldLength: number; nodeDelta?: number }
  | { kind: "message-removed"; chars: number; parts: number; nodes: number }
  | { kind: "recompute"; chars: number; parts: number; nodes: number }

export function applyCounterMutation(counter: RetentionCounter, mutation: CounterMutation): RetentionCounter {
  switch (mutation.kind) {
    case "temp-add":
      return { chars: counter.chars + mutation.chars, parts: counter.parts + mutation.parts, nodes: counter.nodes + mutation.nodes }
    case "temp-resolve":
      return {
        chars: counter.chars - mutation.tempChars + mutation.newInfoChars,
        parts: counter.parts - mutation.tempParts,
        nodes: counter.nodes - mutation.tempNodes + mutation.newInfoNodes,
      }
    case "info-replace":
      return {
        chars: counter.chars - mutation.oldInfoChars + mutation.newInfoChars,
        parts: counter.parts,
        nodes: counter.nodes - mutation.oldInfoNodes + mutation.newInfoNodes,
      }
    case "message-add":
      return { chars: counter.chars + mutation.infoChars, parts: counter.parts, nodes: counter.nodes + mutation.infoNodes }
    case "part-replace":
      return {
        chars: counter.chars - mutation.oldChars + mutation.newChars,
        parts: counter.parts,
        nodes: counter.nodes - mutation.oldNodes + mutation.newNodes,
      }
    case "part-add":
      return { chars: counter.chars + mutation.chars, parts: counter.parts + 1, nodes: counter.nodes + mutation.nodes }
    case "delta":
      // Field creation charges the key chars plus key+string nodes (+2);
      // nodeDelta carries truncation-meta creation on the same append.
      return {
        chars: counter.chars + mutation.netDelta + (mutation.createdField ? mutation.fieldLength : 0),
        parts: counter.parts,
        nodes: counter.nodes + (mutation.createdField ? 2 : 0) + (mutation.nodeDelta ?? 0),
      }
    case "message-removed":
      return { chars: counter.chars - mutation.chars, parts: counter.parts - mutation.parts, nodes: counter.nodes - mutation.nodes }
    case "recompute":
      return { chars: mutation.chars, parts: mutation.parts, nodes: mutation.nodes }
  }
}

export function recomputeCounter(messages: Message[], parts: Record<string, Part[]>): RetentionCounter {
  return {
    chars: windowRetainedChars(messages, parts),
    parts: windowTotalParts(parts),
    nodes: windowRetainedNodes(messages, parts),
  }
}
