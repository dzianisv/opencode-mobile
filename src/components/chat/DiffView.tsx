import { useAppTheme } from "../../hooks/useAppTheme"
import { useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet, Platform } from "react-native"
import { wideTextSelection } from "../../lib/scroll-config"
import { chunkText, MAX_INITIAL_DIFF_ROWS } from "../../lib/text-bounds"
import { computeDiff } from "./diff-compute"

const mono = Platform.OS === "ios" ? "Menlo" : "monospace"

interface Props {
  before: string
  after: string
  isDark: boolean
}

export function DiffView({ before, after, isDark }: Props) {
  const { isAmoled } = useAppTheme()
  const [windows, setWindows] = useState(1)
  const lines = computeDiff(before, after)
  const sel = wideTextSelection(Platform.OS)

  if (lines.length === 0) return null

  // Bounded measure (issue #335): computeDiff already caps the line count,
  // but one diff line's length was unbounded — a minified 100k-char line
  // was one huge measure. Each line renders its chunks as stacked rows,
  // the +/- prefix on the first chunk row only and a blank gutter after
  // it, so the gutter stays aligned with the line it belongs to and
  // nothing is truncated (#21).
  // Bounded mount batch (issue #345): rows mount in windows of
  // MAX_INITIAL_DIFF_ROWS — expanding a tool card used to mount up to 600
  // lines × chunks (~1,800 views) in one commit. Each "Show more" tap
  // mounts another window; every row stays reachable.
  const rows = lines.flatMap((line, idx) =>
    chunkText(line.text).map((chunk, chunkIdx) => ({ line, idx, chunk, chunkIdx })),
  )
  const visibleRows = rows.slice(0, MAX_INITIAL_DIFF_ROWS * windows)
  const remaining = rows.length - visibleRows.length

  return (
    <View style={[s.container, isDark && s.containerDark, isAmoled && s.containerAmoled]} testID="diff-view">
      {visibleRows.map(({ line, idx, chunk, chunkIdx }) => (
        <View
          key={`${idx}-${chunkIdx}`}
          style={[
            s.line,
            line.type === "add" && (isDark ? s.addDark : s.add),
            line.type === "remove" && (isDark ? s.removeDark : s.remove),
          ]}
        >
          <Text style={[s.prefix, isDark && s.prefixDark]}>
            {chunkIdx === 0 ? (line.type === "add" ? "+" : line.type === "remove" ? "-" : " ") : " "}
          </Text>
          {/* s.text is flex:1 with no truncation props, so a long diff
              chunk folds inside its own row. Wrapping is rendering only
              — the diff text itself is untouched. */}
          <Text
            style={[
              s.text,
              isDark && s.textDark,
              line.type === "add" && s.addText,
              line.type === "remove" && s.removeText,
            ]}
            selectable={sel.selectable}
          >
            {chunk.length > 0 ? chunk : " "}
          </Text>
        </View>
      ))}
      {remaining > 0 && (
        <TouchableOpacity style={s.expandBtn} onPress={() => setWindows((w) => w + 1)} testID="diff-show-more" hitSlop={8}>
          <Text style={[s.expandText, isDark && s.expandTextDark]}>{`Show more (${remaining} more)`}</Text>
        </TouchableOpacity>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  container: {
    borderRadius: 6,
    overflow: "hidden",
    backgroundColor: "#f8f8f8",
    marginTop: 6,
  },
  containerDark: { backgroundColor: "#1a1a1a" },
  containerAmoled: { backgroundColor: "#000000", borderWidth: 1, borderColor: "#1a1a1a" },

  line: {
    flexDirection: "row",
    paddingHorizontal: 8,
    paddingVertical: 1,
  },
  add: { backgroundColor: "#dcfce7" },
  addDark: { backgroundColor: "#052e16" },
  remove: { backgroundColor: "#fee2e2" },
  removeDark: { backgroundColor: "#2a0a0a" },

  prefix: {
    width: 16,
    fontSize: 12,
    fontFamily: mono,
    color: "#999999",
    lineHeight: 20,
  },
  prefixDark: { color: "#666666" },

  text: {
    // flex:1 is what makes the fold happen inside the row instead of pushing the
    // row wider than the screen.
    flex: 1,
    fontSize: 12,
    fontFamily: mono,
    color: "#0a0a0a",
    lineHeight: 20,
  },
  textDark: { color: "#e5e5e5" },
  addText: { color: "#16a34a" },
  removeText: { color: "#dc2626" },
  expandBtn: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  expandText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
  expandTextDark: { color: "#a78bfa" },
})
