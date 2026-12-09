import { useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, StyleSheet, type TextStyle, type ViewStyle } from "react-native"
import { MAX_INITIAL_LIST_ITEMS } from "../../lib/text-bounds"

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
// item count windowed: MAX_INITIAL_LIST_ITEMS initially, each "Show more"
// tap mounts another window. Numbering honors startIndex and continues
// across windows; nothing is truncated (#21). Plain Views instead of
// @jsamr/react-native-li (MDList's primitive, only a transitive dependency
// here) keep the dependency surface unchanged.
export function BoundedList({ ordered, li, listStyle, textStyle, startIndex }: Props) {
  const [windows, setWindows] = useState(1)
  const visible = li.slice(0, MAX_INITIAL_LIST_ITEMS * windows)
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
