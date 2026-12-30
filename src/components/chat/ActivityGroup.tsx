import { useAppTheme } from "../../hooks/useAppTheme"
import { useMemo, useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import * as Clipboard from "expo-clipboard"
import type { Part } from "../../lib/sdk"
import { summarizeActivity, visibleToolCards, type ActivityFailure } from "../../lib/chat-activity-group"
import { boundForDisplay, chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_TOOL_CARDS } from "../../lib/text-bounds"
import { ReasoningBlock } from "./ReasoningBlock"
import { ToolCallCard } from "./ToolCallCard"
import { StubRow } from "./StubRow"

// Compact chat display modes (issue #320): one message's reasoning + tool
// parts fold into a single activity group. Two collapsed forms share this
// component — the Compact summary row and the slimmer Messages Only chip —
// and both expand in place to the same ReasoningBlock + ToolCallCards Full
// mode renders, in the same order. Collapsing a chip returns to the chip.
//
// Errors are never hidden: in the collapsed state every failed tool renders
// its own full error block under the row/chip (no cap, part order). In the
// expanded state the standalone blocks yield to each failed card's own
// error banner, so the failure stays visible exactly once (PRD S14) —
// which requires every failed card to mount expanded: the #345 mount
// batch bounds non-failed cards only (visibleToolCards), never failures.
// Run-level message.error is not handled here — MessageBubble renders it
// below the activity area in every mode, untouched.

interface Props {
  /** All parts of the message (the summary derivation ignores non-activity). */
  parts: Part[]
  /** Joined reasoning text ("" when the message has none). */
  reasoning: string
  toolParts: Part[]
  isDark: boolean
  /** "group" = Compact summary row; "chip" = Messages Only chip. */
  variant: "group" | "chip"
  expanded: boolean
  onToggle: () => void
  /** Message still streaming: render tool cards unwindowed, like Full. */
  live: boolean
  // Byte-bound hydration affordances (#331 §2.5), threaded from
  // MessageBubble so grouped rendering keeps the same Load-full /
  // Load-part actions as direct rendering: stub parts load via
  // onLoadPart, truncated parts via onLoadFull. Absent handlers
  // (callers without hydration) render exactly as before.
  reasoningParts?: Part[]
  onLoadFull?: (partID: string) => void
  onLoadPart?: (partID: string) => void
  couldntLoad?: Record<string, boolean>
}

function ErrorBlock({
  failure,
  isDark,
  onExpand,
}: {
  failure: ActivityFailure
  isDark: boolean
  onExpand: () => void
}) {
  const { t } = useTranslation()
  const [windows, setWindows] = useState(1)
  const [copied, setCopied] = useState(false)
  // Bounded split rendering (issue #335/#345, same as the run-level error
  // block): the technical detail is server-controlled and unbounded, so it
  // mounts in chunk windows. Copy always copies the complete error.
  const chunks = chunkText(failure.error)
  const visibleChunks = chunks.slice(0, MAX_INITIAL_CHUNKS * windows)
  const title = failure.title || t("chat.toolCallCard.fallbackTitle")

  const copy = async () => {
    await Clipboard.setStringAsync(`${t("chat.activityGroup.failedTitle", { title })}\n${failure.error}`)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <TouchableOpacity
      style={[s.errorBlock, isDark && s.errorBlockDark]}
      onPress={onExpand}
      activeOpacity={0.7}
      testID="activity-error-block"
    >
      <Text style={[s.errorTitle, isDark && s.errorTitleDark]}>
        {t("chat.activityGroup.failedTitle", { title: boundForDisplay(title, 500) })}
      </Text>
      {visibleChunks.map((chunk, index) => (
        <Text key={index} style={[s.errorDetail, isDark && s.errorDetailDark]}>
          {chunk}
        </Text>
      ))}
      {visibleChunks.length < chunks.length && (
        <TouchableOpacity onPress={() => setWindows((w) => w + 1)} testID="activity-error-show-more" hitSlop={8}>
          <Text style={[s.showMore, isDark && s.showMoreDark]}>{t("chat.activityGroup.showMore")}</Text>
        </TouchableOpacity>
      )}
      <View style={s.errorActions}>
        <Text style={[s.errorAction, isDark && s.errorActionDark]}>{t("chat.activityGroup.tapToExpand")}</Text>
        <Text style={[s.errorActionSep, isDark && s.errorActionDark]}>·</Text>
        <TouchableOpacity onPress={copy} hitSlop={8} testID="activity-error-copy">
          <Text style={[s.errorCopy, isDark && s.errorCopyDark]}>
            {copied ? t("session.actions.copied") : t("session.actions.copy")}
          </Text>
        </TouchableOpacity>
      </View>
    </TouchableOpacity>
  )
}

export function ActivityGroup({ parts, reasoning, toolParts, isDark, variant, expanded, onToggle, live, reasoningParts, onLoadFull, onLoadPart, couldntLoad }: Props) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const [toolWindows, setToolWindows] = useState(1)
  const summary = useMemo(() => summarizeActivity(parts), [parts])

  const failed = summary.failures.length
  const running = summary.running || live
  const durationPart = summary.duration ? ` · ${summary.duration}` : ""
  const actionsLabel =
    summary.count === 1
      ? t("chat.activityGroup.actionOne")
      : t("chat.activityGroup.actions", { count: summary.count })

  const categoryLine = [
    summary.edits > 0
      ? summary.edits === 1
        ? t("chat.activityGroup.editOne")
        : t("chat.activityGroup.edits", { count: summary.edits })
      : null,
    summary.commands > 0
      ? summary.commands === 1
        ? t("chat.activityGroup.commandOne")
        : t("chat.activityGroup.commands", { count: summary.commands })
      : null,
    summary.reads > 0
      ? summary.reads === 1
        ? t("chat.activityGroup.readOne")
        : t("chat.activityGroup.reads", { count: summary.reads })
      : null,
    summary.hasReasoning ? t("chat.activityGroup.thinking") : null,
  ]
    .filter(Boolean)
    .join(" · ")

  const failureLine = (() => {
    if (failed === 0) return null
    if (failed === 1) {
      const failure = summary.failures[0]
      const title = boundForDisplay(failure.title || t("chat.toolCallCard.fallbackTitle"), 500)
      if (failure.exitCode !== null) return t("chat.activityGroup.failureExit", { title, code: failure.exitCode })
      const firstLine = failure.error.split("\n")[0]
      return firstLine ? `${title} — ${boundForDisplay(firstLine, 500)}` : title
    }
    const titles = summary.failures
      .slice(0, 2)
      .map((f) => boundForDisplay(f.title || t("chat.toolCallCard.fallbackTitle"), 500))
    if (failed > 2) titles.push(t("chat.activityGroup.moreFailures", { count: failed - 2 }))
    return titles.join(" · ")
  })()

  const runningTitle = summary.runningTitle || t("chat.activityGroup.working")

  const summaryTitle = (() => {
    if (running) return runningTitle
    if (failed > 0) return `${t("chat.activityGroup.failed", { count: failed })} · ${actionsLabel}${durationPart}`
    return `${actionsLabel}${durationPart}`
  })()

  const summarySub = (() => {
    if (running) {
      const soFar = t("chat.activityGroup.actionsSoFar", { count: summary.count })
      return categoryLine ? `${soFar} · ${categoryLine}` : soFar
    }
    if (failed > 0) return failureLine
    return categoryLine || null
  })()

  const chipTitle = (() => {
    if (running) return `${runningTitle} · ${actionsLabel}`
    if (failed > 0) return `${t("chat.activityGroup.failed", { count: failed })} · ${actionsLabel}${durationPart}`
    return `${actionsLabel}${durationPart}`
  })()

  const { visible: visibleTools, hiddenCount: hiddenTools } = live
    ? { visible: toolParts, hiddenCount: 0 }
    : visibleToolCards(toolParts, toolWindows, MAX_INITIAL_TOOL_CARDS)

  const header =
    variant === "chip" && !expanded ? (
      <TouchableOpacity
        style={[s.chip, isDark && s.chipDark, isAmoled && s.chipAmoled, failed > 0 && s.chipFailed, failed > 0 && isDark && s.chipFailedDark]}
        onPress={onToggle}
        activeOpacity={0.7}
        testID="activity-chip"
      >
        {running ? (
          <ActivityIndicator size="small" color={isDark ? "#a78bfa" : "#8b5cf6"} />
        ) : failed > 0 ? (
          <Ionicons name="close-circle" size={14} color="#ef4444" />
        ) : (
          <Ionicons name="checkmark-circle" size={14} color="#22c55e" />
        )}
        <Text
          style={[s.chipText, isDark && s.chipTextDark, failed > 0 && s.chipTextFailed]}
          numberOfLines={1}
        >
          {boundForDisplay(chipTitle, 500)}
        </Text>
        <Ionicons name="chevron-forward" size={14} color={isDark ? "#666666" : "#999999"} />
      </TouchableOpacity>
    ) : (
      <TouchableOpacity
        style={[s.row, isDark && s.rowDark, isAmoled && s.rowAmoled, failed > 0 && s.rowFailed, failed > 0 && isDark && s.rowFailedDark]}
        onPress={onToggle}
        activeOpacity={0.7}
        testID="activity-group-row"
      >
        <View style={s.rowMain}>
          {running && <ActivityIndicator size="small" color={isDark ? "#a78bfa" : "#8b5cf6"} />}
          {failed > 0 && !running && <Ionicons name="close-circle" size={16} color="#ef4444" />}
          <View style={s.rowText}>
            <Text
              style={[s.rowTitle, isDark && s.rowTitleDark, failed > 0 && !running && s.rowTitleFailed]}
              numberOfLines={1}
            >
              {boundForDisplay(summaryTitle, 500)}
            </Text>
            {summarySub && (
              <Text style={[s.rowSub, isDark && s.rowSubDark]} numberOfLines={1}>
                {boundForDisplay(summarySub, 500)}
              </Text>
            )}
          </View>
        </View>
        <Ionicons
          name={expanded ? "chevron-up" : "chevron-down"}
          size={16}
          color={isDark ? "#666666" : "#999999"}
        />
      </TouchableOpacity>
    )

  return (
    <View>
      {header}

      {/* Collapsed: one full error block per failed tool, stacked in part
          order, no cap. Expanded: the failed cards' own banners carry the
          failure — no standalone blocks, no duplication. */}
      {!expanded &&
        summary.failures.map((failure, index) => (
          <ErrorBlock key={index} failure={failure} isDark={isDark} onExpand={onToggle} />
        ))}

      {expanded && (
        <View>
          {/* Per-part reasoning when the caller provides parts (#331):
              stub reasoning keeps its preview + Load row, truncated
              reasoning keeps its Load-full marker row. The joined
              block remains the fallback for part-less callers. */}
          {reasoningParts && reasoningParts.length > 0
            ? reasoningParts.map((part) =>
                part.truncated?.stub ? (
                  <View key={part.id}>
                    {!!part.text && <ReasoningBlock text={part.text} isDark={isDark} />}
                    <StubRow part={part} isDark={isDark} onLoad={onLoadPart} couldntLoad={!!couldntLoad?.[part.id]} />
                  </View>
                ) : (
                  <ReasoningBlock
                    key={part.id}
                    text={part.text ?? ""}
                    isDark={isDark}
                    truncated={part.truncated}
                    partID={part.id}
                    onLoadFull={onLoadFull}
                    couldntLoad={!!couldntLoad?.[part.id]}
                  />
                ),
              )
            : reasoning.length > 0 && <ReasoningBlock text={reasoning} isDark={isDark} />}
          {visibleTools.map((tool) => (
            <ToolCallCard
              key={tool.id}
              tool={tool}
              isDark={isDark}
              onLoadFull={tool.truncated?.stub ? onLoadPart : onLoadFull}
              couldntLoad={!!couldntLoad?.[tool.id]}
            />
          ))}
          {hiddenTools > 0 && (
            <TouchableOpacity
              style={s.toolShowMore}
              onPress={() => setToolWindows((w) => w + 1)}
              testID="activity-tool-cards-show-more"
              hitSlop={8}
            >
              <Text style={[s.toolShowMoreText, isDark && s.toolShowMoreTextDark]}>
                {t("chat.activityGroup.showMoreTools", { count: hiddenTools })}
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  row: {
    backgroundColor: "#ffffff",
    padding: 10,
    borderRadius: 8,
    marginTop: 8,
    borderWidth: 1,
    borderColor: "#f0f0f0",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowDark: { backgroundColor: "#2a2a2a", borderColor: "#3a3a3a" },
  rowAmoled: { backgroundColor: "#0a0a0a", borderColor: "#1a1a1a" },
  rowFailed: { borderColor: "#fecaca" },
  rowFailedDark: { borderColor: "#7f1d1d" },
  rowMain: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  rowText: { flex: 1 },
  rowTitle: { fontSize: 13, fontWeight: "500", color: "#0a0a0a" },
  rowTitleDark: { color: "#e5e5e5" },
  rowTitleFailed: { color: "#dc2626" },
  rowSub: { fontSize: 12, color: "#666666", marginTop: 2 },
  rowSubDark: { color: "#888888" },

  chip: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: "#e5e5e5",
    backgroundColor: "#ffffff",
    maxWidth: "100%",
  },
  chipDark: { backgroundColor: "#2a2a2a", borderColor: "#3a3a3a" },
  chipAmoled: { backgroundColor: "#0a0a0a", borderColor: "#1a1a1a" },
  chipFailed: { borderColor: "#fecaca" },
  chipFailedDark: { borderColor: "#7f1d1d" },
  chipText: { fontSize: 12, fontWeight: "500", color: "#0a0a0a", flexShrink: 1 },
  chipTextDark: { color: "#e5e5e5" },
  chipTextFailed: { color: "#dc2626" },

  errorBlock: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  errorBlockDark: { backgroundColor: "#3b1212", borderColor: "#7f1d1d" },
  errorTitle: { fontSize: 13, fontWeight: "600", color: "#b91c1c" },
  errorTitleDark: { color: "#fca5a5" },
  errorDetail: { fontSize: 12, color: "#b91c1c", marginTop: 4, lineHeight: 18 },
  errorDetailDark: { color: "#fca5a5" },
  errorActions: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 },
  errorAction: { fontSize: 12, color: "#991b1b" },
  errorActionDark: { color: "#fca5a5" },
  errorActionSep: { fontSize: 12, color: "#991b1b" },
  errorCopy: { fontSize: 12, fontWeight: "700", color: "#991b1b" },
  errorCopyDark: { color: "#fca5a5" },
  showMore: { fontSize: 12, color: "#8b5cf6", fontWeight: "600", marginTop: 6 },
  showMoreDark: { color: "#a78bfa" },

  toolShowMore: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  toolShowMoreText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
  toolShowMoreTextDark: { color: "#a78bfa" },
})
