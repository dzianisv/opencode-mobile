import type { Message, Part } from "./sdk"

// Bounded multiline composer + scrollable question body (#208's (b) coverage
// for #194/#156). The keyboard offset itself lives in ./keyboard-offset:
// Android applies the IME-reported height as bottom padding, not the static
// top inset — the insets.top offset alone measured 56 dp short on a
// Pixel 11 Pro (see #194), so no keyboardVerticalOffset is defined here.

export const COMPOSER_MAX_HEIGHT = 120
export const COMPOSER_MIN_HEIGHT = 88
const COMPOSER_LINE_HEIGHT = 20
const COMPOSER_VERTICAL_PADDING = 20

export function composerMaxHeight(
  platform: string,
  windowHeight: number,
  keyboardY: number | null,
  insetTop: number,
  fontScale = 1,
): number {
  if (platform !== "android" || keyboardY === null) return COMPOSER_MAX_HEIGHT

  // Keep multiple scaled draft lines usable on compact IME-resized windows while
  // reserving room for the question/transcript surface and composer controls.
  const visibleHeight = Math.max(0, Math.min(windowHeight, keyboardY) - Math.max(0, insetTop))
  const scaledMinimum = Math.ceil(COMPOSER_LINE_HEIGHT * Math.max(1, fontScale) * 2 + COMPOSER_VERTICAL_PADDING)
  return Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_MIN_HEIGHT, scaledMinimum, visibleHeight - 250))
}

export const QUESTION_BODY_SCROLL_PROPS = {
  keyboardShouldPersistTaps: "handled",
  nestedScrollEnabled: true,
  showsVerticalScrollIndicator: true,
} as const

// --- transcript row height estimates (#331) -------------------------------
//
// Per-row content-derived height estimate for the layout table's
// unmeasured rows (see buildLayoutTable in ./list-layout). A capped
// huge part renders thousands of pixels tall; estimating it at the
// constant fallback makes the content size jump by the full bubble
// height on first measurement, and insert-jump compensation then
// scrolls past content the reader never saw. The estimate is a pure
// function of the row's own retained parts — it changes only when
// that row's content changes, preserving the no-estimate-drift
// invariant (#262 round 2). It models the initial render window
// (collapsed cards, first markdown chunk + tail lines), not expanded
// states: expansions are user-driven and measured on tap.

const EST_LINE_PX = 21
const EST_CHARS_PER_LINE = 44
// Markdown initial window: first 32 Ki chunk + 40 tail lines.
const EST_TEXT_RENDER_CHARS = 32 * 1024 + 40 * 64
const EST_ROW_MIN_PX = 48
const EST_ROW_MAX_PX = 16000

function estimateTextPartPx(part: Part): number {
  const chars = Math.min(part.text?.length ?? 0, EST_TEXT_RENDER_CHARS)
  const lines = Math.ceil(chars / EST_CHARS_PER_LINE)
  return lines * EST_LINE_PX + 24 + (part.truncated ? 64 : 0)
}

function estimatePartPx(part: Part): number {
  if (part.truncated?.stub) return 56
  switch (part.type) {
    case "text":
      return estimateTextPartPx(part)
    case "reasoning":
      return 56 // collapsed header; expansion is user-driven
    case "tool":
      return 72 + (part.state?.status === "error" ? 40 : 0)
    case "file":
      return 56
    case "patch":
    case "agent":
    case "subtask":
      return 72
    case "compaction":
    case "retry":
      return 48
    case "step-start":
    case "step-finish":
    case "snapshot":
      return 0 // not rendered as bubble content
    default:
      return 48
  }
}

/** Estimated rendered height (px) of one transcript row. */
export function estimateMessageRowHeightPx(message: Message, parts: readonly Part[]): number {
  let total = 64 // bubble header, padding, margins
  for (const part of parts) total += estimatePartPx(part)
  if (message.error) total += 72
  return Math.max(EST_ROW_MIN_PX, Math.min(EST_ROW_MAX_PX, Math.round(total)))
}
