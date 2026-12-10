// Pure helper: turn a reverted message's parts back into editable prompt
// state (text + file attachments), mirroring the TUI's revert-to-edit
// reduce (packages/tui/src/routes/session/dialog-message.tsx). Kept
// dependency-free so it's testable under plain `node --test`.
import type { Part } from "./sdk"

export interface PromptFromParts {
  text: string
  files: Part[]
}

export function extractPromptFromParts(parts: Part[] | undefined): PromptFromParts {
  const list = parts || []
  const text = list
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text)
    .join("\n")
  const files = list.filter((p) => p.type === "file")
  return { text, files }
}

// Revert-edit length cap. The composer itself has no maxLength — long
// prompts must not truncate (#234), and the store caps bound retention
// of the echoed message (#331). This constant bounds only the
// revert-to-edit prefill guard below.
export const COMPOSER_MAX_LENGTH = 10000

// Revert prefill guard (#331 §2.6): prefill is skipped when it cannot
// faithfully reproduce the original prompt — joined text over the
// revert-edit cap, any text/file part truncated or stubbed, a file
// placeholder (payload not retained), or parts dropped by the
// per-message cap. Without this, resending a kept prefix would
// silently lose the unloaded middle or the dropped parts.
export function isRevertTooLarge(parts: Part[] | undefined, droppedCount = 0): boolean {
  if (droppedCount > 0) return true
  const list = parts || []
  let joined = 0
  let textParts = 0
  for (const part of list) {
    if (part.type === "text") {
      if (part.truncated) return true
      // Mirror extractPromptFromParts exactly: only non-empty text
      // parts join, and each join adds a "\n" separator (#331 Stage 4
      // F7 — two 5,000-char parts extract to 10,001 chars, over cap).
      if (part.text) {
        joined += (textParts > 0 ? 1 : 0) + part.text.length
        textParts++
        if (joined > COMPOSER_MAX_LENGTH) return true
      }
    }
    if (part.type === "file") {
      if (part.truncated) return true
      if (!part.url) return true
    }
  }
  return false
}
