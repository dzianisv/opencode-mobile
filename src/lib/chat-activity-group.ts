// Pure grouping logic for compact chat display modes (issue #320).
//
// An assistant message's activity parts (reasoning + tool calls) fold into
// one summary row (Compact) or one chip (Messages Only). This module derives
// everything the summary needs from the parts array — counts by category,
// duration, the currently running tool, and the failure state — with no
// React/RN imports, so it is testable with plain `node --test` like the
// other src/lib modules. Rendering lives in
// src/components/chat/ActivityGroup.tsx; mode wiring in MessageBubble.
//
// Rules (PRD §4, docs/chat-display-modes.md):
// - Activity parts = reasoning (counts as one, however many reasoning parts
//   the message carries — they render as one joined block) + tool parts.
//   File attachments and the eight unrendered part types are not activity.
// - Compact groups at >= 3 activity parts; Messages Only chips at >= 1.
// - Duration = last part end - first part start; omitted when timing is
//   missing. Format: <1s "0.5s", 1-59s "41s", >=60s "1m 04s".
// - Running title = latest-started running tool; none running -> the
//   component shows "Working…" while the message streams.
// - Failures are never hidden: the summary carries every failed tool so the
//   collapsed group can render one full error block per failure.

import type { ChatDisplayMode } from "./settings-merge"

export type { ChatDisplayMode }

/** Structural subset of the SDK Part the summary needs. */
export interface ActivityPartLike {
  type: string
  text?: string
  tool?: string
  state?: {
    status?: string
    title?: string
    error?: { message: string }
    time?: { start?: number; end?: number }
  }
  time?: { start?: number; end?: number }
}

export type ActivityCategory = "edits" | "commands" | "reads"

export interface ActivityFailure {
  /** Tool title as shown on its card (state title, else tool name). */
  title: string
  /** Complete technical error text from the tool state ("" when absent). */
  error: string
  /** Exit code parsed from the error text, when it names one. */
  exitCode: number | null
}

export interface ActivitySummary {
  /** Total activity parts (reasoning counts once). */
  count: number
  edits: number
  commands: number
  reads: number
  /** Tool parts in no named category — counted in `count`, never named. */
  unnamed: number
  hasReasoning: boolean
  /** Wall-clock span of the activity, or null when timing is missing. */
  durationMs: number | null
  /** PRD-formatted duration ("0.5s" / "41s" / "1m 04s"), or null. */
  duration: string | null
  /** True while at least one tool part is running. */
  running: boolean
  /** Latest-started running tool's title; null when no tool is running. */
  runningTitle: string | null
  /** Earliest activity-part start (independent bound, #360 §4.3). */
  firstStart: number | null
  /** Latest activity-part end (independent bound, #360 §4.3). */
  lastEnd: number | null
  /** Start of the named running tool; null when none runs (#360 §4.3). */
  runningStart: number | null
  /** Every failed tool part, in part order. */
  failures: ActivityFailure[]
}

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch", "patch"])
const COMMAND_TOOLS = new Set(["bash", "shell"])
const READ_TOOLS = new Set(["read", "list", "glob", "grep", "codesearch", "websearch"])

export function categorizeTool(name: string | undefined): ActivityCategory | null {
  if (!name) return null
  if (EDIT_TOOLS.has(name)) return "edits"
  if (COMMAND_TOOLS.has(name)) return "commands"
  if (READ_TOOLS.has(name)) return "reads"
  return null
}

/** PRD duration format: under 1s one decimal, 1-59s whole seconds, 60s+ "1m 04s". */
export function formatGroupDuration(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`
  const total = Math.floor(ms / 1000)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`
}

function partStart(part: ActivityPartLike): number | undefined {
  return part.state?.time?.start ?? part.time?.start
}

function partEnd(part: ActivityPartLike): number | undefined {
  return part.state?.time?.end ?? part.time?.end
}

function toolTitle(part: ActivityPartLike): string {
  return part.state?.title || part.tool || ""
}

export function parseExitCode(error: string): number | null {
  const match = /exit code[: ]+(\d+)/i.exec(error)
  if (!match) return null
  return Number(match[1])
}

/**
 * Derive the group summary from a message's parts. Non-activity parts
 * (text, file attachments, snapshot/patch/step/subtask/retry/compaction/
 * agent) are ignored — they render exactly as today in every mode.
 */
export function summarizeActivity(parts: readonly ActivityPartLike[]): ActivitySummary {
  const toolParts = parts.filter((p) => p.type === "tool")
  // Reasoning renders as one joined block; it counts once, and only when it
  // carries text (an empty reasoning part renders nothing today either).
  const hasReasoning = parts.some((p) => p.type === "reasoning" && (p.text ?? "").length > 0)

  let edits = 0
  let commands = 0
  let reads = 0
  let unnamed = 0
  const failures: ActivityFailure[] = []
  let runningTitle: string | null = null
  let runningStart = -Infinity
  let namedRunningStart: number | null = null

  let firstStart: number | undefined
  let lastEnd: number | undefined
  const activity: ActivityPartLike[] = [
    ...parts.filter((p) => p.type === "reasoning" && (p.text ?? "").length > 0),
    ...toolParts,
  ]
  for (const part of activity) {
    const start = partStart(part)
    const end = partEnd(part)
    if (start !== undefined) firstStart = firstStart === undefined ? start : Math.min(firstStart, start)
    if (end !== undefined) lastEnd = lastEnd === undefined ? end : Math.max(lastEnd, end)
  }

  for (const part of toolParts) {
    const category = categorizeTool(part.tool)
    if (category === "edits") edits++
    else if (category === "commands") commands++
    else if (category === "reads") reads++
    else unnamed++

    const status = part.state?.status
    if (status === "running") {
      const start = partStart(part) ?? 0
      // Latest-started wins; on a tie the later part in order wins.
      if (start >= runningStart) {
        runningStart = start
        namedRunningStart = partStart(part) ?? null
        runningTitle = toolTitle(part)
      }
    }
    if (status === "error") {
      const error = part.state?.error?.message ?? ""
      failures.push({ title: toolTitle(part), error, exitCode: parseExitCode(error) })
    }
  }

  const durationMs =
    firstStart !== undefined && lastEnd !== undefined && lastEnd >= firstStart ? lastEnd - firstStart : null

  return {
    count: toolParts.length + (hasReasoning ? 1 : 0),
    edits,
    commands,
    reads,
    unnamed,
    hasReasoning,
    durationMs,
    duration: durationMs === null ? null : formatGroupDuration(durationMs),
    running: runningTitle !== null,
    runningTitle,
    firstStart: firstStart ?? null,
    lastEnd: lastEnd ?? null,
    runningStart: namedRunningStart,
    failures,
  }
}

/**
 * Expanded-state tool-card selection for a completed message (AC4c, #345):
 * non-failed cards mount in batches of `batchSize` per window, but every
 * failed card always mounts — expanding a group must never hide a failure
 * behind "Show more", because the expanded state drops the standalone
 * error blocks and relies on each failed card's own banner. Part order is
 * preserved; `hiddenCount` counts only the non-failed cards still behind
 * the window (the "Show more" remainder).
 */
export function visibleToolCards<T extends ActivityPartLike>(
  toolParts: readonly T[],
  windows: number,
  batchSize: number,
): { visible: T[]; hiddenCount: number } {
  const budget = batchSize * windows
  const visible: T[] = []
  let shown = 0
  let hiddenCount = 0
  for (const part of toolParts) {
    if (part.state?.status === "error") {
      visible.push(part)
      continue
    }
    if (shown < budget) {
      visible.push(part)
      shown++
      continue
    }
    hiddenCount++
  }
  return { visible, hiddenCount }
}

export type ActivityPresentation = "direct" | "group" | "chip" | "none"

/**
 * Threshold rule (PRD §4 / AC5): Full always renders directly; Compact
 * groups at >= 3 activity parts and renders 1-2 directly; Messages Only
 * chips at >= 1. Ultra Compact (#360) bubbles render with Messages Only
 * semantics, so it chips explicitly — never the Full fall-through.
 * Zero activity parts render nothing extra in any mode.
 */
export function activityPresentation(mode: ChatDisplayMode, count: number): ActivityPresentation {
  if (count === 0) return "none"
  if (mode === "messages" || mode === "ultra") return "chip"
  if (mode === "compact") return count >= 3 ? "group" : "direct"
  return "direct"
}
