import { useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet, useColorScheme, Platform } from "react-native"
import * as Clipboard from "expo-clipboard"
import { wideTextSelection } from "../../lib/scroll-config"
import { boundForDisplay, chunkText, MAX_INITIAL_LINES } from "../../lib/text-bounds"

interface Props {
  code: string
  language?: string
}

export function CodeBlock({ code, language }: Props) {
  const isDark = useColorScheme() === "dark"
  const [copied, setCopied] = useState(false)
  const [windows, setWindows] = useState(1)
  const sel = wideTextSelection(Platform.OS)

  // Cosmetic wrapping: one Text per logical line, so indentation survives and a
  // long line folds inside the block instead of needing sideways scrolling.
  // The clipboard gets `code` — the raw string from the server — so what you
  // paste is byte-identical to what was sent, line breaks and all. Wrapping only
  // exists in the rendering. See ../../lib/scroll-config for why these blocks no
  // longer scroll horizontally.
  //
  // Bounded measure (issue #335): mounting one Text per line is unbounded in
  // both directions — a multi-thousand-line block mounts thousands of views,
  // and one minified line is one huge measure. Bounded mount batch (issue
  // #345): rows (line × chunk) mount in windows of MAX_INITIAL_LINES —
  // windowing by lines alone would still mount a 1M-char line's 500 chunk
  // Texts in one batch. Each "Show more" tap mounts another window instead
  // of the whole rest. This keeps issue #21's guarantee (no permanent
  // truncation): every line stays reachable, and Copy still returns the
  // raw string.
  const rows = code.split("\n").flatMap((line, idx) => chunkText(line).map((chunk, chunkIdx) => ({ chunk, idx, chunkIdx })))
  const visibleRows = rows.slice(0, MAX_INITIAL_LINES * windows)
  const remaining = rows.length - visibleRows.length

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <View style={[styles.container, isDark && styles.containerDark]}>
      <View style={[styles.header, isDark && styles.headerDark]}>
        <Text style={[styles.language, isDark && styles.languageDark]}>{boundForDisplay(language || "code", 100)}</Text>
        <TouchableOpacity onPress={copy} hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{copied ? "Copied!" : "Copy"}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.codeBody} testID="code-block-body">
        {visibleRows.map(({ chunk, idx, chunkIdx }) => (
          // An empty Text collapses to zero height, which would eat blank lines
          // and make pasted-vs-displayed line counts disagree. chunkText("")
          // is [""], so the blank-line rule below covers empty lines; a line
          // longer than the per-Text cap stacks its chunks as sibling Texts
          // with the same style, so the line still folds inside the block.
          <Text key={`${idx}-${chunkIdx}`} style={[styles.code, isDark && styles.codeDark]} selectable={sel.selectable}>
            {chunk.length > 0 ? chunk : " "}
          </Text>
        ))}
      </View>
      {remaining > 0 && (
        <TouchableOpacity style={styles.expandBtn} onPress={() => setWindows((w) => w + 1)} testID="code-block-expand" hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{`Show more (${remaining} more)`}</Text>
        </TouchableOpacity>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: "#f5f5f5",
    borderRadius: 8,
    marginVertical: 8,
    overflow: "hidden",
  },
  containerDark: {
    backgroundColor: "#1a1a1a",
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: "#e8e8e8",
  },
  headerDark: {
    backgroundColor: "#2a2a2a",
  },
  language: {
    fontSize: 11,
    fontWeight: "600",
    color: "#666666",
    textTransform: "uppercase",
  },
  languageDark: {
    color: "#888888",
  },
  copyBtn: {
    fontSize: 11,
    color: "#8b5cf6",
    fontWeight: "600",
  },
  copyBtnDark: {
    color: "#a78bfa",
  },
  codeBody: {
    padding: 12,
  },
  expandBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
  },
  code: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 13,
    lineHeight: 20,
    color: "#1a1a1a",
  },
  codeDark: {
    color: "#e5e5e5",
  },
})
