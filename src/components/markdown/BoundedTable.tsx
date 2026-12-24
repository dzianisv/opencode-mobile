import { useState, type ReactNode } from "react"
import { View, Text, TouchableOpacity, ScrollView, Dimensions, StyleSheet, type ViewStyle } from "react-native"
import { MAX_INITIAL_TABLE_COLS, MAX_INITIAL_VIEWS, windowCount } from "../../lib/text-bounds"
import { countBlockViews } from "./count-views"

interface Props {
  header: ReactNode[][]
  rows: ReactNode[][][]
  tableStyle?: ViewStyle
  rowStyle?: ViewStyle
  cellStyle?: ViewStyle
}

// Bounded table rendering (issue #345): react-native-marked's MDTable maps
// every row and cell eagerly — a 1,000-row × 4-column table mounted 4,005
// views in one commit (executed repro on #345), and detaching the row cost
// the same batch again (Sentry OPENCODE-MOBILE-17). This renders the same
// layout (horizontal scroll, fixed column width, bordered cells) with
// both dimensions windowed by counted views: columns mount
// MAX_INITIAL_TABLE_COLS at a time (the header alone mounts every column,
// so width is a batch dimension too), rows mount a MAX_INITIAL_VIEWS
// budget at a time, and each "Show more" tap grows both windows by one.
// Nothing is truncated (#21) — every row and column stays reachable, and
// cell content is the already-bounded nodes the Parser produced. Plain
// Views instead of react-native-reanimated-table (MDTable's primitive,
// only a transitive dependency here) keep the dependency surface
// unchanged.
export function BoundedTable({ header, rows, tableStyle, rowStyle, cellStyle }: Props) {
  const [windows, setWindows] = useState(1)
  const visibleCols = Math.min(Math.max(1, header.length), MAX_INITIAL_TABLE_COLS * windows)
  const rowCosts = rows.map((row) => countBlockViews(row.slice(0, visibleCols)))
  // Header cost shares the first window budget (issue #361): a
  // multi-formula header plus a full row window must not mount both.
  // count-views.ts mirrors this exact computation.
  const headerCost = countBlockViews(header.slice(0, visibleCols))
  const visibleRows = rows.slice(0, windowCount(rowCosts, MAX_INITIAL_VIEWS, windows, headerCost))
  const remainingRows = rows.length - visibleRows.length
  const remainingCols = Math.max(1, header.length) - visibleCols
  // Same column width MDTable uses (getTableWidthArr in react-native-marked).
  const colWidth = Math.floor(Dimensions.get("window").width * (1.3 / 3))
  const borderWidth = typeof tableStyle?.borderWidth === "number" ? tableStyle.borderWidth : 1
  const borderColor = typeof tableStyle?.borderColor === "string" ? tableStyle.borderColor : "#999999"

  const renderRow = (cells: ReactNode[][], rowIndex: number, isHeader: boolean) => (
    <View
      key={isHeader ? "header" : rowIndex}
      style={[
        s.row,
        rowStyle,
        rowIndex < visibleRows.length - 1 || isHeader ? { borderBottomWidth: borderWidth, borderBottomColor: borderColor } : null,
      ]}
    >
      {cells.slice(0, visibleCols).map((cell, cellIndex) => (
        <View
          key={cellIndex}
          style={[
            { width: colWidth },
            cellIndex < visibleCols - 1 ? { borderRightWidth: borderWidth, borderRightColor: borderColor } : null,
          ]}
        >
          <View style={cellStyle}>{cell}</View>
        </View>
      ))}
    </View>
  )

  return (
    <View>
      <ScrollView horizontal>
        <View style={[{ borderWidth, borderColor }, tableStyle]}>
          {renderRow(header, -1, true)}
          {visibleRows.map((row, index) => renderRow(row, index, false))}
        </View>
      </ScrollView>
      {(remainingRows > 0 || remainingCols > 0) && (
        <TouchableOpacity style={s.expandBtn} onPress={() => setWindows((w) => w + 1)} testID="table-show-more" hitSlop={8}>
          <Text style={s.expandText}>
            {remainingCols > 0 ? `Show more (${remainingRows} rows, ${remainingCols} columns more)` : `Show more rows (${remainingRows} more)`}
          </Text>
        </TouchableOpacity>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  row: { flexDirection: "row" },
  expandBtn: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  expandText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
})
