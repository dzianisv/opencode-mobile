// Fence-aware markdown chunk splitter (#331 byte-bound fix, design §3).
//
// Retained text parts are <=256 Ki chars, but lexing/mounting 256 Ki in one
// pass still costs; Markdown renders chunk 1 on mount and appends one chunk
// per Show-more tap. Chunks are <= the cap (128 Ki default; 32 Ki in the
// harness render path) including any appended fence lines: every in-fence
// split closes the fence at the chunk end and reopens it at the next chunk
// start, so each chunk renders its code segment as code. The reopen line
// is BOUNDED (marker run capped, info string truncated — #331 Stage 4
// F2): a fence info line or marker run longer than the cap must not make
// the reopen itself exceed the cap or stall the hard-split loop. Split
// preference: (1) blank-line boundary outside fences once the chunk
// reaches 64 Ki; (2) last line boundary <= cap; (3) hard split at cap.
//
// Pure module, unit-testable under plain `node --test`.

export const MARKDOWN_CHUNK_MAX = 128 * 1024
const BLANK_SPLIT_MIN = 64 * 1024

interface Fence {
  char: string
  /** Original marker-run length; input close lines must reach it. */
  len: number
  /** Bounded reopen marker actually emitted (<=64 chars, <= cap/4). */
  marker: string
  /** Bounded reopen line: indent + bounded marker + truncated info. */
  openLine: string
}

function parseFenceOpen(line: string, maxChars: number): Fence | null {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/)
  if (!m) return null
  const markerRun = m[2]
  // Backtick fence info strings cannot contain backticks (CommonMark).
  if (markerRun[0] === "`" && m[3].includes("`")) return null
  // Bound the reopen line (#331 Stage 4 F2): the verbatim info string
  // and marker run are server-controlled and can exceed the chunk cap.
  // The reopen keeps the indent, a marker of at most 64 (still >=3, and
  // inner shorter runs stay code), and as much info as fits the budget.
  const budget = Math.max(4, Math.min(512, Math.floor(maxChars / 4), maxChars - 6))
  const markerLen = Math.max(3, Math.min(markerRun.length, 64, budget))
  const marker = markerRun[0].repeat(markerLen)
  const infoRoom = Math.max(0, budget - m[1].length - marker.length)
  return { char: markerRun[0], len: markerRun.length, marker, openLine: m[1] + marker + m[3].slice(0, infoRoom) }
}

function isFenceClose(line: string, fence: Fence): boolean {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})[ \t]*$/)
  if (!m) return false
  return m[2][0] === fence.char && m[2].length >= fence.len
}

export function splitMarkdownChunks(text: string, maxChars: number = MARKDOWN_CHUNK_MAX): string[] {
  if (!text) return []
  // A cap below 64 cannot hold a fence reopen + close with progress;
  // production caps are 32 Ki / 128 Ki. Flooring keeps every chunk
  // bounded and the hard-split loop linear for any caller.
  const cap = Math.max(64, maxChars)
  if (text.length <= cap) {
    // Still close an unclosed fence for rendering when it fits.
    const fence = scanFenceState(text, cap)
    if (fence && text.length + fence.marker.length + 2 <= cap) {
      return [text + (text.endsWith("\n") ? "" : "\n") + fence.marker + "\n"]
    }
    if (!fence) return [text]
  }

  const chunks: string[] = []
  let fence: Fence | null = null
  let chunk = ""

  // Close reserve is bounded by construction (bounded marker + the two
  // newlines around it), so limit() stays positive and the reopen line
  // always leaves room: openLine + "\n" < limit() for cap >= 64.
  const closeReserve = () => (fence ? fence.marker.length + 2 : 0)
  const limit = () => cap - closeReserve()

  const emit = () => {
    if (!chunk && !fence) return
    let out = chunk
    if (fence) {
      out += (out.endsWith("\n") || out === "" ? "" : "\n") + fence.marker + "\n"
    }
    chunks.push(out)
    chunk = fence ? fence.openLine + "\n" : ""
  }

  // Split text into lines, each retaining its trailing newline.
  const lines: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      lines.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))

  for (const rawInputLine of lines) {
    const lineBody = rawInputLine.endsWith("\n") ? rawInputLine.slice(0, -1) : rawInputLine
    const isBlank = lineBody.trim() === ""
    const opensFence: Fence | null = !fence ? parseFenceOpen(lineBody, cap) : null
    const closesFence = fence ? isFenceClose(lineBody, fence) : false
    // Normalize an over-long fence open line to its bounded reopen form
    // so the first chunk carries the same bounded line every reopen
    // does (the truncated info tail is not code content). Likewise an
    // over-long close line (marker run past the cap) is emitted as the
    // bounded marker: hard-splitting it would leave a close-then-reopen
    // artifact in the chunk, and the bounded marker closes the bounded
    // reopen fence exactly.
    const rawLine =
      opensFence && lineBody.length > opensFence.openLine.length
        ? opensFence.openLine + (rawInputLine.endsWith("\n") ? "\n" : "")
        : closesFence && fence && lineBody.length > fence.marker.length + 3
          ? fence.marker + (rawInputLine.endsWith("\n") ? "\n" : "")
          : rawInputLine

    // Preference (1): blank-line boundary outside fences past 64 Ki.
    if (isBlank && !fence && chunk.length >= BLANK_SPLIT_MIN && chunk.length + rawLine.length <= limit()) {
      chunk += rawLine
      emit()
      continue
    }

    // Preference (2): line boundary — emit before this line when it overflows.
    if (chunk.length > 0 && chunk.length + rawLine.length > limit()) {
      emit()
    }

    // Preference (3): hard-split a line that still does not fit. Room
    // is >= 1 by construction (after emit() the chunk is at most the
    // bounded reopen line, and reopen + close reserve < cap), so each
    // iteration consumes a full room of input: linear progress, every
    // emitted chunk <= cap.
    let rest = rawLine
    while (rest.length > 0 && chunk.length + rest.length > limit()) {
      const room = Math.max(1, limit() - chunk.length)
      chunk += rest.slice(0, room)
      rest = rest.slice(room)
      emit()
    }
    chunk += rest

    if (opensFence) fence = opensFence
    else if (closesFence) fence = null
  }

  if (chunk || chunks.length === 0) {
    let out = chunk
    if (fence) out += (out.endsWith("\n") || out === "" ? "" : "\n") + fence.marker + "\n"
    chunks.push(out)
  }
  return chunks
}

function scanFenceState(text: string, maxChars: number): Fence | null {
  let fence: Fence | null = null
  for (const line of text.split("\n")) {
    if (!fence) fence = parseFenceOpen(line, maxChars)
    else if (isFenceClose(line, fence)) fence = null
  }
  return fence
}
