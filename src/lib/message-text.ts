import type { Part } from "./sdk"
import { boundedStringify, formatSize } from "./part-caps.ts"

// Plain-text rendering of a message's parts for the full-screen selection
// sheet. Selection needs a single selectable <Text> (FlatList rows break
// Android selection — react-native#46999), so every part kind is flattened
// into one text blob: assistant text verbatim, reasoning under a "Thinking"
// heading, tool calls as name + input + result/error blocks.
//
// Byte-bound (#331 §3): truncated parts render head + marker + tail,
// stubs render their preview + marker, file placeholders render a
// too-large line, dropped parts append a count line, and the whole
// sheet slices at 256 Ki chars with a final marker. Copies include the
// marker line so a copied prefix can never pass as the full text.

export type SheetLabels = {
  thinking: string
  tool: string
  input: string
  result: string
  error: string
  file: string
  truncated: (size: string) => string
  stub: (size: string) => string
  fileTooLarge: (size: string) => string
  partsDropped: (count: number) => string
  sheetTruncated: string
}

const DEFAULT_LABELS: SheetLabels = {
  thinking: "Thinking",
  tool: "Tool",
  input: "Input",
  result: "Result",
  error: "Error",
  file: "File",
  truncated: (size) => `Truncated — original ${size}. The middle of this content was not loaded.`,
  stub: (size) => `Not loaded — original ${size}. Load the message to see the full content.`,
  fileTooLarge: (size) => `File too large to show (${size})`,
  partsDropped: (count) => `${count} parts of this message were not loaded.`,
  sheetTruncated: "Truncated — the rest of this message was not loaded.",
}

const SHEET_CAP = 256 * 1024

function formatValue(value: unknown): string {
  if (typeof value === "string") return value
  return boundedStringify(value)
}

// head + marker + tail for a truncated string field, using the
// truncation metadata's headChars split when present.
function withMarker(text: string, part: Part, labels: SheetLabels): string {
  const trunc = part.truncated
  if (!trunc) return text
  if (trunc.stub) {
    return text ? `${text}\n${labels.stub(formatSize(trunc.originalBytes))}` : labels.stub(formatSize(trunc.originalBytes))
  }
  const head = trunc.headChars !== undefined ? Math.min(trunc.headChars, text.length) : text.length
  const marker = labels.truncated(formatSize(trunc.originalBytes))
  if (head >= text.length) return `${text}\n${marker}`
  return `${text.slice(0, head)}\n${marker}\n${text.slice(head)}`
}

export function messagePartsToSelectableText(
  parts: Part[],
  labels: SheetLabels = DEFAULT_LABELS,
  droppedCount = 0,
): string {
  const blocks: string[] = []
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text) blocks.push(withMarker(part.text, part, labels))
      else if (part.truncated) blocks.push(withMarker("", part, labels))
      continue
    }
    if (part.type === "reasoning") {
      if (part.text) blocks.push(`${labels.thinking}:\n${withMarker(part.text, part, labels)}`)
      else if (part.truncated) blocks.push(`${labels.thinking}:\n${withMarker("", part, labels)}`)
      continue
    }
    if (part.type === "tool") {
      const lines = [`${labels.tool}: ${part.tool || part.callID || "unknown"}`]
      if (part.state?.input !== undefined) {
        lines.push(`${labels.input}:\n${formatValue(part.state.input)}`)
      }
      if (part.state?.status === "error") {
        lines.push(`${labels.error}:\n${part.state.error?.message || "Tool call failed"}`)
      } else if (part.state?.output !== undefined) {
        lines.push(`${labels.result}:\n${withMarker(formatValue(part.state.output), part, labels)}`)
      } else if (part.truncated) {
        lines.push(withMarker("", part, labels))
      }
      if (part.truncated?.inputTruncated) {
        lines.push(labels.truncated(formatSize(part.truncated.originalBytes)))
      }
      blocks.push(lines.join("\n"))
      continue
    }
    if (part.type === "file") {
      if (part.truncated && !part.url) {
        blocks.push(
          `${labels.file}: ${part.filename || "file"} — ${labels.fileTooLarge(formatSize(part.truncated.originalBytes))}`,
        )
      } else if (part.filename) {
        blocks.push(`${labels.file}: ${part.filename}`)
      }
    }
  }
  if (droppedCount > 0) blocks.push(labels.partsDropped(droppedCount))
  const text = blocks.join("\n\n")
  if (text.length <= SHEET_CAP) return text
  return `${text.slice(0, SHEET_CAP)}\n${labels.sheetTruncated}`
}

// True when a message has any part worth opening the selection sheet for.
export function hasSelectableContent(parts: Part[]): boolean {
  return parts.some(
    (part) =>
      (part.type === "text" && (!!part.text || !!part.truncated)) ||
      (part.type === "reasoning" && (!!part.text || !!part.truncated)) ||
      part.type === "tool" ||
      (part.type === "file" && (!!part.filename || !!part.truncated)),
  )
}
