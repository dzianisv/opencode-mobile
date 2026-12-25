import { useEffect, useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import type { Message, Part } from "../../lib/sdk"
import {
  composeSequenceA11yLabel,
  isValidA11yOrder,
  sequenceRowLayout,
  type SequenceRowLike,
  type SequenceSummary,
} from "../../lib/chat-sequence-collapse"
import { boundForDisplay } from "../../lib/text-bounds"
import { useAppTheme } from "../../hooks/useAppTheme"

// Ultra Compact sequence row (issue #360, docs/ultra-compact-chat.md §4.3):
// a run of >= 2 assistant messages with no visible output collapses into
// one summary row, visually a sibling of the #320 activity group row.
// Tapping expands in place to the member messages rendered exactly as
// Messages Only renders them (the caller supplies renderMember with
// displayMode="messages"); collapsed mounts zero member bubbles/cards.
// Mount windows, anchor, and staging are owned by the screen-level
// sequenceStateReducer — this component only reports cell mount/unmount.

interface Props {
  rowKey: string
  summary: SequenceSummary
  expanded: boolean
  /** Anchor-end mounted subset of members (reducer-owned window). */
  mountedMembers: SequenceRowLike<Message, Part[]>[]
  windowAnchor: "head" | "tail" | null
  showMoreVisible: boolean
  showMoreRemaining: number
  isDark: boolean
  onToggle: (key: string) => void
  onShowMore: (key: string) => void
  onCellMounted: (key: string) => void
  onCellUnmounted: (key: string) => void
  /** Measured header height for intra-cell anchor offsets (AC8). */
  onHeaderLayout?: (key: string, height: number) => void
  /** Measured member height for intra-cell anchor offsets (AC8). */
  onMemberLayout?: (messageId: string, height: number) => void
  renderMember: (row: SequenceRowLike<Message, Part[]>) => ReactNode
}

export function SequenceRow({
  rowKey,
  summary,
  expanded,
  mountedMembers,
  windowAnchor,
  showMoreVisible,
  showMoreRemaining,
  isDark,
  onToggle,
  onShowMore,
  onCellMounted,
  onCellUnmounted,
  onHeaderLayout,
  onMemberLayout,
  renderMember,
}: Props) {
  const { isAmoled } = useAppTheme()
  const { t, i18n } = useTranslation()
  const [innerWidth, setInnerWidth] = useState(0)
  const [countsWidth, setCountsWidth] = useState(0)
  const [durationWidth, setDurationWidth] = useState(0)

  // Confirmed-mount reporting for the reducer's mountedCells set: staging
  // only ever mounts members into a cell React has actually mounted.
  useEffect(() => {
    onCellMounted(rowKey)
    return () => onCellUnmounted(rowKey)
  }, [rowKey, onCellMounted, onCellUnmounted])

  const formatted = (count: number) => new Intl.NumberFormat(i18n.language).format(count)
  const countText = (key: string, count: number) =>
    t(key, { count, formattedCount: formatted(count) })

  const stepsText = countText("chat.sequenceRow.steps", summary.steps)
  const countsText = summary.live
    ? `${stepsText} · ${countText("chat.sequenceRow.actionsSoFar", summary.actions)}`
    : summary.actions === 0
      ? `${stepsText} · ${t("chat.sequenceRow.noActions")}`
      : `${stepsText} · ${countText("chat.sequenceRow.actions", summary.actions)}`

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

  const orderValue: unknown = t("chat.sequenceRow.a11yOrder", { returnObjects: true })
  const order = isValidA11yOrder(orderValue) ? orderValue : ["lead", "steps", "actions", "state"]
  const accessibilityLabel = composeSequenceA11yLabel(order, t("chat.sequenceRow.a11yJoin"), {
    lead: summary.live ? t("chat.sequenceRow.a11yWorking") : "",
    steps: summary.live ? countText("chat.sequenceRow.stepsSoFar", summary.steps) : stepsText,
    // Live takes precedence: actions segment stays empty even at zero.
    actions: summary.live
      ? ""
      : summary.actions === 0
        ? t("chat.sequenceRow.noActions")
        : countText("chat.sequenceRow.actions", summary.actions),
    state: t(expanded ? "chat.sequenceRow.a11yExpanded" : "chat.sequenceRow.a11yCollapsed"),
  })

  const layout = sequenceRowLayout({
    innerWidth: innerWidth || Number.MAX_SAFE_INTEGER,
    countsWidth,
    durationWidth,
    live: summary.live,
    // Check icon 16, live spinner ~20, expanded completed header none.
    indicatorWidth: summary.live ? 20 : expanded ? 0 : 16,
  })
  const showDuration = !summary.live && !!summary.duration && layout.showDuration
  const runningTitle = summary.runningTitle || t("chat.activityGroup.working")

  const header = (
    <TouchableOpacity
      style={[s.row, isDark && s.rowDark, isAmoled && s.rowAmoled]}
      onPress={() => onToggle(rowKey)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ expanded }}
      testID={expanded ? "sequence-row-header" : "sequence-row"}
      onLayout={(event) => {
        const width = event.nativeEvent.layout.width - 24
        if (Math.abs(width - innerWidth) > 1) setInnerWidth(width)
        onHeaderLayout?.(rowKey, event.nativeEvent.layout.height)
      }}
    >
      <View style={s.rowMain}>
        {summary.live ? (
          <ActivityIndicator size="small" color={isDark ? "#a78bfa" : "#8b5cf6"} />
        ) : expanded ? null : (
          <Ionicons name="checkmark-circle" size={16} color="#22c55e" />
        )}
        <View style={s.rowText}>
          <View style={s.primaryLine}>
            {summary.live && (
              <Text
                style={[s.rowTitle, s.liveTitle, isDark && s.rowTitleDark]}
                numberOfLines={1}
                ellipsizeMode="tail"
                maxFontSizeMultiplier={1.3}
              >
                {boundForDisplay(runningTitle, 500)}
              </Text>
            )}
            <Text
              style={[
                s.rowTitle,
                summary.live ? s.liveCounts : s.completedCounts,
                isDark && s.rowTitleDark,
              ]}
              numberOfLines={1}
              ellipsizeMode="tail"
              maxFontSizeMultiplier={1.3}
            >
              {summary.live ? `· ${countsText}` : countsText}
            </Text>
            {showDuration && (
              <Text
                style={[s.rowTitle, s.durationSegment, isDark && s.rowTitleDark]}
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
              >
                {`· ${summary.duration}`}
              </Text>
            )}
          </View>
          {!!categoryLine && (
            <Text
              style={[s.rowSub, isDark && s.rowSubDark]}
              numberOfLines={1}
              ellipsizeMode="tail"
              maxFontSizeMultiplier={1.3}
            >
              {categoryLine}
            </Text>
          )}
        </View>
      </View>
      <Ionicons
        name={expanded ? "chevron-up" : "chevron-down"}
        size={16}
        color={isDark ? "#666666" : "#999999"}
      />
      {/* Intrinsic segment measurement (§4.3 overflow priority): the
          visible counts Text is flexShrink:1, so its laid-out width is
          already shrunk and duration could never hide. These absolute,
          unconstrained copies report the true counts/duration widths;
          the duration copy stays mounted while hidden so it can return. */}
      <Text
        style={[s.rowTitle, s.measureText]}
        numberOfLines={1}
        maxFontSizeMultiplier={1.3}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onLayout={(event) => {
          const width = event.nativeEvent.layout.width
          if (Math.abs(width - countsWidth) > 1) setCountsWidth(width)
        }}
      >
        {summary.live ? `· ${countsText}` : countsText}
      </Text>
      {!!summary.duration && !summary.live && (
        <Text
          style={[s.rowTitle, s.measureText]}
          numberOfLines={1}
          maxFontSizeMultiplier={1.3}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          onLayout={(event) => {
            const width = event.nativeEvent.layout.width
            if (Math.abs(width - durationWidth) > 1) setDurationWidth(width)
          }}
        >
          {`· ${summary.duration}`}
        </Text>
      )}
    </TouchableOpacity>
  )

  const showMore = showMoreVisible ? (
    <TouchableOpacity
      style={[s.showMore, isDark && s.showMoreDark, isAmoled && s.showMoreAmoled]}
      onPress={() => onShowMore(rowKey)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={countText("chat.sequenceRow.a11yShowMore", showMoreRemaining)}
      testID="sequence-show-more-steps"
    >
      <Text style={[s.showMoreText, isDark && s.showMoreTextDark]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {countText("chat.sequenceRow.showMoreSteps", showMoreRemaining)}
      </Text>
    </TouchableOpacity>
  ) : null

  if (!expanded) return header

  return (
    <View>
      {header}
      {windowAnchor === "tail" && showMore}
      {mountedMembers.map((member) => (
        <View
          key={member.message.id}
          onLayout={(event) => onMemberLayout?.(member.message.id, event.nativeEvent.layout.height)}
        >
          {renderMember(member)}
        </View>
      ))}
      {windowAnchor !== "tail" && showMore}
    </View>
  )
}

const s = StyleSheet.create({
  row: {
    backgroundColor: "#ffffff",
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 44,
    borderRadius: 8,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: "#f0f0f0",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowDark: { backgroundColor: "#2a2a2a", borderColor: "#3a3a3a" },
  rowAmoled: { backgroundColor: "#0a0a0a", borderColor: "#1a1a1a" },
  rowMain: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  rowText: { flex: 1 },
  primaryLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowTitle: { fontSize: 13, fontWeight: "500", color: "#0a0a0a" },
  rowTitleDark: { color: "#e5e5e5" },
  // Live: title ellipsizes first (48dp floor), counts never shrink.
  liveTitle: { flex: 1, minWidth: 48 },
  liveCounts: { flexShrink: 0 },
  // Completed: counts flex, duration segment drops before counts ellipsize.
  completedCounts: { flexShrink: 1 },
  durationSegment: { flexShrink: 0 },
  // Offscreen intrinsic-width measure copy: absolute + shrink-to-fit, so
  // Yoga reports the unconstrained text width, never the shrunk layout.
  measureText: { position: "absolute", left: 0, top: 0, opacity: 0, flexShrink: 0 },
  rowSub: { fontSize: 12, color: "#666666", marginTop: 2 },
  rowSubDark: { color: "#888888" },
  showMore: {
    minHeight: 44,
    marginBottom: 16,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#f0f0f0",
    backgroundColor: "#ffffff",
  },
  showMoreDark: { backgroundColor: "#2a2a2a", borderColor: "#3a3a3a" },
  showMoreAmoled: { backgroundColor: "#0a0a0a", borderColor: "#1a1a1a" },
  showMoreText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
  showMoreTextDark: { color: "#a78bfa" },
})
