// Pure LaTeX math segmentation (issue #361, design docs/latex-math.md).
// Scans one markdown chunk before react-native-marked lexes it and replaces
// each accepted math span with a private-use placeholder
// `<marker><index>\uE001`, so TeX (`_`, `*`, backticks, `\(`) never reaches
// the marked lexer. Caps and the per-part budget are enforced here, before
// substitution: an over-cap or over-budget span stays in the text as source
// and renders as ordinary markdown, exactly as before math support.
// No React Native imports; tested with node --test like markdown-chunks.ts.

import { chunkText, MAX_TEXT_CHARS } from "./text-bounds.ts"

export const MAX_INLINE_TEX_CHARS = 200
export const MAX_DISPLAY_TEX_CHARS = 2000
export const MAX_MATH_SEGMENTS_PER_PART = 64
export const MAX_MATH_TEX_CHARS_PER_PART = 16000
export const MATH_FENCE_LANGUAGES = ["math", "latex", "tex"] as const

export interface MathSegment {
  tex: string
  // Exact original slice including delimiters; fallback + copy use it verbatim.
  source: string
  // Delimiter kind: display delimiters (\[ \], $$ $$) vs inline (\( \), $ $).
  // Block vs inline *layout* is decided later by the tree transform.
  display: boolean
}

export interface MathFenceVerdict {
  language: string
  body: string
  // False when the fence is over the display cap / budget: it renders as an
  // ordinary CodeBlock. The verdict is still recorded so code() can match
  // identity (language + exact body) instead of guessing.
  accepted: boolean
}

export interface MathBudget {
  segmentsLeft: number
  charsLeft: number
}

export function newMathBudget(): MathBudget {
  return { segmentsLeft: MAX_MATH_SEGMENTS_PER_PART, charsLeft: MAX_MATH_TEX_CHARS_PER_PART }
}

export interface SegmentedMath {
  text: string
  segments: MathSegment[]
  fences: MathFenceVerdict[]
  budgetLeft: MathBudget
  marker: string
}

// Estimated Fabric host views for one formula without converting it:
// min(600, 16 + 3 * tex.length). Glyph density measured in the design spike
// is ~2 nodes/TeX char, 2.92/char for all-distinct glyphs, so 3/char + a
// fixed wrapper overhead stays above actual (asserted against the real
// engine in markdown-math.regression.test.ts); 600 is the parser node cap.
export function estimateMathViews(tex: string): number {
  return Math.min(600, 16 + 3 * tex.length)
}

const MARKER_BASE = "\uE000"
const MARKER_END = "\uE001"

function growMarker(chunk: string): string {
  let marker = MARKER_BASE
  while (chunk.includes(marker)) marker += MARKER_BASE
  return marker
}

export interface PlaceholderPart {
  text?: string
  index?: number
}

// Split a string that may carry placeholders into plain runs and segment
// indices. Stray marker sequences (split/duplicated placeholders that never
// formed a valid token) are stripped so orphan marker characters never
// reach a <Text>; a single \uE000 that is user text (marker had to grow
// past it) is preserved.
export function parsePlaceholders(text: string, marker: string): PlaceholderPart[] {
  if (!text.includes(marker)) return text ? [{ text }] : []
  const parts: PlaceholderPart[] = []
  let rest = text
  for (;;) {
    const at = rest.indexOf(marker)
    if (at < 0) break
    if (at > 0) parts.push({ text: rest.slice(0, at) })
    const match = new RegExp(`^${escapeRegExp(marker)}(\\d+)${MARKER_END}`).exec(rest.slice(at))
    if (match) {
      parts.push({ index: Number(match[1]) })
      rest = rest.slice(at + match[0].length)
    } else {
      // Stray marker: drop the marker (and a following end marker if any).
      rest = rest.slice(at + marker.length)
      if (rest.startsWith(MARKER_END)) rest = rest.slice(1)
    }
  }
  if (rest) parts.push({ text: rest })
  return parts
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Length a string is charged against the #335 MAX_TEXT_CHARS bound: plain
// runs at face value, a placeholder at its segment's source length (capped)
// — the fallback worst case. Every binning decision uses this, never raw
// .length, so a placeholder can never be hard-split and a fallback mono
// source can never push a <Text> past the bound.
export function chargedLength(text: string, segments: MathSegment[], marker: string): number {
  if (!text.includes(marker)) return text.length
  let total = 0
  for (const part of parsePlaceholders(text, marker)) {
    if (part.text !== undefined) total += part.text.length
    else {
      const segment = segments[part.index ?? -1]
      total += segment ? Math.min(segment.source.length, MAX_TEXT_CHARS) : 0
    }
  }
  return total
}

// Split into bins of at most `max` charged chars; a placeholder is atomic
// and only ever sits beside a bin boundary, never inside one.
export function chunkChargedText(text: string, segments: MathSegment[], marker: string, max: number = MAX_TEXT_CHARS): string[] {
  if (chargedLength(text, segments, marker) <= max) return [text]
  const atoms: Array<{ text: string; charged: number }> = []
  for (const part of parsePlaceholders(text, marker)) {
    if (part.text !== undefined) {
      for (const chunk of chunkText(part.text, max)) atoms.push({ text: chunk, charged: chunk.length })
    } else {
      const segment = segments[part.index ?? -1]
      atoms.push({
        text: `${marker}${part.index}${MARKER_END}`,
        charged: segment ? Math.min(segment.source.length, MAX_TEXT_CHARS) : 0,
      })
    }
  }
  const bins: string[] = []
  let bin = ""
  let binCharged = 0
  for (const atom of atoms) {
    if (binCharged > 0 && binCharged + atom.charged > max) {
      bins.push(bin)
      bin = ""
      binCharged = 0
    }
    bin += atom.text
    binCharged += atom.charged
  }
  if (bin) bins.push(bin)
  return bins.length > 0 ? bins : [""]
}

const INLINE_OPEN_PREV = "([{ '\"*_>:=;-/+"
const OPERATOR_END = "+-/=<>,.;:"
const OPERATOR_START = "+-*/=<>"

interface ScanState {
  segments: MathSegment[]
  fences: MathFenceVerdict[]
  budget: MathBudget
  marker: string
  out: string[]
  lastAcceptedEnd: number
}

function tryAccept(state: ScanState, tex: string, source: string, display: boolean, end: number): boolean {
  const cap = display ? MAX_DISPLAY_TEX_CHARS : MAX_INLINE_TEX_CHARS
  if (tex.length > cap) return false
  if (state.budget.segmentsLeft <= 0 || state.budget.charsLeft < tex.length) return false
  state.budget = {
    segmentsLeft: state.budget.segmentsLeft - 1,
    charsLeft: state.budget.charsLeft - tex.length,
  }
  const index = state.segments.length
  state.segments.push({ tex, source, display })
  state.out.push(`${state.marker}${index}${MARKER_END}`)
  state.lastAcceptedEnd = end
  return true
}

// Find `closer` (e.g. "\\)") not preceded by an odd run of backslashes
// beyond the closer's own. `\\]` does not close a `\[` span.
function findEscapedCloser(text: string, from: number, closer: string): number {
  let i = from
  for (;;) {
    const at = text.indexOf(closer, i)
    if (at < 0) return -1
    // Count backslashes immediately before the closer's backslash.
    let slashes = 0
    for (let j = at - 1; j >= 0 && text[j] === "\\"; j--) slashes++
    if (slashes % 2 === 0) return at
    i = at + closer.length
  }
}

function findUnescaped(text: string, from: number, needle: string): number {
  let i = from
  for (;;) {
    const at = text.indexOf(needle, i)
    if (at < 0) return -1
    let slashes = 0
    for (let j = at - 1; j >= 0 && text[j] === "\\"; j--) slashes++
    if (slashes % 2 === 0) return at
    i = at + needle.length
  }
}

// Strict inline $...$ validation (design "Inline $...$ false-positive
// rules"): $ is currency/shell far more often than math in this app.
function inlineDollarCloser(text: string, open: number, lastAcceptedEnd: number): number {
  const prev = open > 0 ? text[open - 1] : ""
  // `\\$x$`: an escaped backslash before the opener still opens math.
  let slashes = 0
  for (let j = open - 1; j >= 0 && text[j] === "\\"; j--) slashes++
  const prevOk =
    open === 0 ||
    lastAcceptedEnd === open ||
    /\s/.test(prev) ||
    INLINE_OPEN_PREV.includes(prev) ||
    (slashes >= 2 && slashes % 2 === 0)
  if (!prevOk) return -1
  const next = text[open + 1] ?? ""
  if (!next || /\s/.test(next) || next === "$") return -1
  const lineEnd = text.indexOf("\n", open)
  const limit = lineEnd < 0 ? text.length : lineEnd
  const close = findUnescaped(text.slice(0, limit), open + 1, "$")
  if (close < 0) return -1
  const content = text.slice(open + 1, close)
  if (!content || /\s/.test(content[content.length - 1])) return -1
  if (OPERATOR_END.includes(content[content.length - 1])) return -1
  if (OPERATOR_START.includes(content[0])) return -1
  const after = text[close + 1] ?? ""
  if (/[A-Za-z0-9]/.test(after)) return -1
  if (/[0-9]/.test(content[0])) {
    const digitRun = /^[0-9]+/.exec(content)?.[0] ?? ""
    const afterDigits = content[digitRun.length] ?? ""
    const letterAfter = /[A-Za-z]/.test(afterDigits)
    const texSignal = /[\\^_{}=<>]/.test(content)
    if (!letterAfter && !texSignal) return -1
  }
  return close
}

const FENCE_OPEN = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/
const REF_DEF = /^[ ]{0,3}\[[^\]]+\]:/
const AUTOLINK = /^<(?:https?:\/\/|mailto:)[^>\s]*>/
const BARE_URL = /^(?:https?:\/\/|www\.)[^\s<>"]+/

function scanRange(state: ScanState, text: string, base: number): void {
  let i = 0
  let lineStart = base === 0
  let prevBlank = true
  let prevIndented = false
  const emit = (s: string) => {
    if (s) state.out.push(s)
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\n") {
      // Was the line just ended blank? (Indented-code exclusion needs it.)
      let j = i - 1
      while (j >= 0 && text[j] !== "\n" && (text[j] === " " || text[j] === "\t")) j--
      prevBlank = j < 0 || text[j] === "\n"
      if (!prevBlank && !/^ {4}/.test(text.slice(text.lastIndexOf("\n", i - 1) + 1, i))) prevIndented = false
      emit("\n")
      i++
      lineStart = true
      continue
    }
    if (lineStart) {
      const lineEnd = text.indexOf("\n", i)
      const line = text.slice(i, lineEnd < 0 ? text.length : lineEnd)
      const fence = FENCE_OPEN.exec(line)
      // A backtick fence's info string may not contain backticks (CommonMark);
      // such a line is a paragraph with codespans, not a fence.
      if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
        const markerChar = fence[2][0]
        const markerLen = fence[2].length
        const info = fence[3].trim()
        const language = (info.split(/\s+/)[0] ?? "").toLowerCase()
        // Find the closing fence line.
        let pos = lineEnd < 0 ? text.length : lineEnd + 1
        let bodyEnd = text.length
        let fenceEnd = text.length
        while (pos < text.length) {
          const end = text.indexOf("\n", pos)
          const candidate = text.slice(pos, end < 0 ? text.length : end)
          const closeMatch = /^([ ]{0,3})(`{3,}|~{3,})[ ]*$/.exec(candidate)
          if (closeMatch && closeMatch[2][0] === markerChar && closeMatch[2].length >= markerLen) {
            bodyEnd = pos
            fenceEnd = end < 0 ? text.length : end
            break
          }
          if (end < 0) break
          pos = end + 1
        }
        const bodyStart = lineEnd < 0 ? text.length : lineEnd + 1
        const body = text.slice(bodyStart, bodyEnd)
        if ((MATH_FENCE_LANGUAGES as readonly string[]).includes(language)) {
          const accepted =
            body.trim().length > 0 &&
            body.length <= MAX_DISPLAY_TEX_CHARS &&
            state.budget.segmentsLeft > 0 &&
            state.budget.charsLeft >= body.length
          if (accepted) {
            state.budget = {
              segmentsLeft: state.budget.segmentsLeft - 1,
              charsLeft: state.budget.charsLeft - body.length,
            }
          }
          state.fences.push({ language, body, accepted })
        }
        emit(text.slice(i, fenceEnd))
        i = fenceEnd
        lineStart = false
        prevBlank = false
        prevIndented = false
        continue
      }
      if (REF_DEF.test(line)) {
        emit(line)
        i += line.length
        lineStart = false
        prevBlank = false
        continue
      }
      if (/^ {4}/.test(line) && (prevBlank || prevIndented)) {
        emit(line)
        i += line.length
        lineStart = false
        prevIndented = true
        prevBlank = false
        continue
      }
      if (line.trim() === "") {
        prevBlank = true
      } else if (!/^ {4}/.test(line)) {
        // Blank tracking only matters at line starts; a non-blank,
        // non-indented line clears both for the next line. The flags are
        // updated when the newline is consumed below via line content —
        // simpler: record now, newline handling keeps them.
        prevBlank = false
        prevIndented = false
      }
      lineStart = false
      // fall through to inline scanning of this line
    }

    // Fenced/inline code spans: matched backtick runs are exclusion zones.
    if (ch === "`") {
      let run = 0
      while (text[i + run] === "`") run++
      const ticks = "`".repeat(run)
      let search = i + run
      let closed = -1
      for (;;) {
        const at = text.indexOf(ticks, search)
        if (at < 0) break
        // The closing run must be exactly `run` long.
        let len = 0
        while (text[at + len] === "`") len++
        if (len === run) {
          closed = at
          break
        }
        search = at + len
      }
      if (closed >= 0) {
        emit(text.slice(i, closed + run))
        i = closed + run
      } else {
        emit(ticks)
        i += run
      }
      continue
    }

    // Images: whole construct is an exclusion zone (alt is a plain string
    // prop; a placeholder there could never transform).
    if (ch === "!" && text[i + 1] === "[") {
      const end = matchLinkConstruct(text, i + 1)
      if (end > 0) {
        emit(text.slice(i, end))
        i = end
        continue
      }
    }

    // Links: math may live in the text, never in the destination/reference.
    if (ch === "[") {
      const closeBracket = findUnescaped(text, i + 1, "]")
      if (closeBracket > 0 && (text[closeBracket + 1] === "(" || text[closeBracket + 1] === "[")) {
        const end = matchLinkConstruct(text, i)
        if (end > 0) {
          emit("[")
          scanRange(state, text.slice(i + 1, closeBracket), base + i + 1)
          emit(text.slice(closeBracket, end))
          i = end
          continue
        }
      }
      emit("[")
      i++
      continue
    }

    if (ch === "<") {
      const auto = AUTOLINK.exec(text.slice(i))
      if (auto) {
        emit(auto[0])
        i += auto[0].length
        continue
      }
    }

    if ((ch === "h" || ch === "w") && (i === 0 || /[\s([{'"*_>:=;]/.test(text[i - 1]))) {
      const url = BARE_URL.exec(text.slice(i))
      if (url) {
        emit(url[0])
        i += url[0].length
        continue
      }
    }

    if (ch === "\\") {
      const next = text[i + 1] ?? ""
      if (next === "[" || next === "(") {
        const display = next === "["
        const closer = display ? "\\]" : "\\)"
        const close = findEscapedCloser(text, i + 2, closer)
        if (close >= 0) {
          const tex = text.slice(i + 2, close)
          const source = text.slice(i, close + 2)
          const blankLine = /\n[ \t]*\n/.test(tex)
          if (tex.trim() === "") {
            // Empty form: both delimiters consumed as literal text.
            emit(source)
            i = close + 2
            continue
          }
          if (!display && blankLine) {
            emit(text.slice(i, i + 2))
            i += 2
            continue
          }
          if (!tryAccept(state, tex, source, display, base + close + 2)) emit(source)
          i = close + 2
          continue
        }
        emit(text.slice(i, i + 2))
        i += 2
        continue
      }
      if (next === "$" || next === "\\" || next === "]" || next === ")") {
        emit(text.slice(i, i + 2))
        i += 2
        continue
      }
      emit("\\")
      i++
      continue
    }

    if (ch === "$" && text[i + 1] === "$") {
      const close = findUnescaped(text, i + 2, "$$")
      if (close >= 0) {
        const tex = text.slice(i + 2, close)
        const source = text.slice(i, close + 2)
        if (tex.trim() === "") {
          emit(source)
          i = close + 2
          continue
        }
        if (!tryAccept(state, tex, source, true, base + close + 2)) emit(source)
        i = close + 2
        continue
      }
      emit("$$")
      i += 2
      continue
    }

    if (ch === "$") {
      const close = inlineDollarCloser(text, i, state.lastAcceptedEnd - base)
      if (close > 0) {
        const tex = text.slice(i + 1, close)
        const source = text.slice(i, close + 1)
        if (!tryAccept(state, tex, source, false, base + close + 1)) emit(source)
        i = close + 1
        continue
      }
      emit("$")
      i++
      continue
    }

    emit(ch)
    i++
  }
}

// End index (exclusive) of a `[text](dest)` / `[text][ref]` / `[text][]`
// construct starting at the `[`, or -1. Destinations may contain balanced
// parens one level deep (Wikipedia-style URLs).
function matchLinkConstruct(text: string, open: number): number {
  const closeBracket = findUnescaped(text, open + 1, "]")
  if (closeBracket < 0) return -1
  const after = text[closeBracket + 1]
  if (after === "(") {
    let depth = 0
    for (let j = closeBracket + 1; j < text.length; j++) {
      if (text[j] === "\\") j++
      else if (text[j] === "(") depth++
      else if (text[j] === ")") {
        depth--
        if (depth === 0) return j + 1
      } else if (text[j] === "\n" && text[j + 1] === "\n") return -1
    }
    return -1
  }
  if (after === "[") {
    const refClose = findUnescaped(text, closeBracket + 2, "]")
    if (refClose < 0) return -1
    return refClose + 1
  }
  return -1
}

export function segmentMath(chunk: string, budget: MathBudget = newMathBudget()): SegmentedMath {
  const marker = growMarker(chunk)
  const state: ScanState = {
    segments: [],
    fences: [],
    budget: { ...budget },
    marker,
    out: [],
    lastAcceptedEnd: -1,
  }
  scanRange(state, chunk, 0)
  return {
    text: state.out.join(""),
    segments: state.segments,
    fences: state.fences,
    budgetLeft: state.budget,
    marker,
  }
}
