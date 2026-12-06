// Fence-aware markdown chunk splitter (#331 byte-bound fix, design §3).
//
// Retained text parts are <=256 Ki chars, but lexing/mounting 256 Ki in one
// pass still costs; Markdown renders chunk 1 on mount and appends one chunk
// per Show-more tap. Chunks are <=128 Ki chars including any appended fence
// lines: every in-fence split closes the fence at the chunk end and reopens
// it (marker + language verbatim) at the next chunk start, so each chunk
// renders its code segment as code. Split preference: (1) blank-line
// boundary outside fences once the chunk reaches 64 Ki; (2) last line
// boundary <=128 Ki; (3) hard split at 128 Ki chars.
//
// Pure module, unit-testable under plain `node --test`.

export const MARKDOWN_CHUNK_MAX = 128 * 1024
const BLANK_SPLIT_MIN = 64 * 1024

interface Fence {
  char: string
  len: number
  openLine: string
}

function parseFenceOpen(line: string): Fence | null {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/)
  if (!m) return null
  const marker = m[2]
  // Backtick fence info strings cannot contain backticks (CommonMark).
  if (marker[0] === "`" && m[3].includes("`")) return null
  return { char: marker[0], len: marker.length, openLine: line }
}

function isFenceClose(line: string, fence: Fence): boolean {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})[ \t]*$/)
  if (!m) return false
  return m[2][0] === fence.char && m[2].length >= fence.len
}

export function splitMarkdownChunks(text: string, maxChars: number = MARKDOWN_CHUNK_MAX): string[] {
  if (!text) return []
  if (text.length <= maxChars) {
    // Still close an unclosed fence for rendering when it fits.
    const fence = scanFenceState(text)
    if (fence && text.length + fence.len + 2 <= maxChars) {
      return [text + (text.endsWith("\n") ? "" : "\n") + fence.char.repeat(fence.len) + "\n"]
    }
    if (!fence) return [text]
  }

  const chunks: string[] = []
  let fence: Fence | null = null
  let chunk = ""

  const closeReserve = () => (fence ? fence.len + 2 : 0)
  const limit = () => maxChars - closeReserve()

  const emit = () => {
    if (!chunk && !fence) return
    let out = chunk
    if (fence) {
      out += (out.endsWith("\n") || out === "" ? "" : "\n") + fence.char.repeat(fence.len) + "\n"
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

  for (const rawLine of lines) {
    const lineBody = rawLine.endsWith("\n") ? rawLine.slice(0, -1) : rawLine
    const isBlank = lineBody.trim() === ""
    const opensFence: Fence | null = !fence ? parseFenceOpen(lineBody) : null
    const closesFence = fence ? isFenceClose(lineBody, fence) : false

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

    // Preference (3): hard-split a line that still does not fit.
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
    if (fence) out += (out.endsWith("\n") || out === "" ? "" : "\n") + fence.char.repeat(fence.len) + "\n"
    chunks.push(out)
  }
  return chunks
}

function scanFenceState(text: string): Fence | null {
  let fence: Fence | null = null
  for (const line of text.split("\n")) {
    if (!fence) fence = parseFenceOpen(line)
    else if (isFenceClose(line, fence)) fence = null
  }
  return fence
}
