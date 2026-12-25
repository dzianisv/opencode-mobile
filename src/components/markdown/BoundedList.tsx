import { useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, StyleSheet, type TextStyle, type ViewStyle } from "react-native"
import { MAX_INITIAL_LIST_ITEMS, MAX_INITIAL_VIEWS, windowCount } from "../../lib/text-bounds"
import { countBlockViews } from "./count-views"

interface Props {
  ordered: boolean
  li: ReactNode[]
  listStyle?: ViewStyle
  textStyle?: TextStyle
  startIndex?: number
}

// Bounded list rendering (issue #345): react-native-marked's MDList maps
// every item eagerly — a 2,000-item list mounted 6,001 views in one commit
// (executed repro on #345), the mount/detach batch behind Sentry
// OPENCODE-MOBILE-17. This renders the same marker+content rows with the
// item count windowed by BOTH item count and counted views: nested lists
// multiply (30 items × a 10-item nested list each mounts ~1,000 views),
// so the initial window is min(MAX_INITIAL_LIST_ITEMS items,
// MAX_INITIAL_VIEWS views) and each "Show more" tap grows both windows by
// one. Numbering honors startIndex and continues across windows; nothing
// is truncated (#21). Plain Views instead of @jsamr/react-native-li
// (MDList's primitive, only a transitive dependency here) keep the
// dependency surface unchanged.
export function BoundedList({ ordered, li, listStyle, textStyle, startIndex }: Props) {
  const [windows, setWindows] = useState(1)
  const costs = li.map((item) => countBlockViews(item))
  const shown = Math.min(windowCount(costs, MAX_INITIAL_VIEWS, windows), MAX_INITIAL_LIST_ITEMS * windows)
  const visible = li.slice(0, shown)
  const remaining = li.length - visible.length
  const start = startIndex ?? 1

  return (
    <View>
      {visible.map((node, index) => (
        <View key={index} style={s.item}>
          <View style={[s.markerBox, listStyle]}>
            <Text style={textStyle}>{ordered ? `${start + index}.` : "•"}</Text>
          </View>
          <View style={s.content}>{node}</View>
        </View>
      ))}
      {remaining > 0 && (
        <TouchableOpacity style={s.expandBtn} onPress={() => setWindows((w) => w + 1)} testID="list-show-more" hitSlop={8}>
          <Text style={s.expandText}>{`Show more (${remaining} more)`}</Text>
        </TouchableOpacity>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  item: { flexDirection: "row" },
  markerBox: { minWidth: 24, alignItems: "flex-end", paddingRight: 6 },
  content: { flex: 1 },
  expandBtn: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  expandText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
})
