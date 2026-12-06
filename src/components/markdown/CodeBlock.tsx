import { useEffect, useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet, useColorScheme, Platform } from "react-native"
import * as Clipboard from "expo-clipboard"
import { useTranslation } from "react-i18next"
import { wideTextSelection } from "../../lib/scroll-config"

interface Props {
  code: string
  language?: string
  // Truncation marker (#331 §3): when the surrounding part was truncated,
  // copies append this line so a copied prefix can never pass as the
  // full code.
  copyMarker?: string
}

// Render cap (#331 §3): at most 400 lines at a time, +400 per tap. A
// 128 Ki markdown chunk can hold ~100k short lines; rendering them all
// as Text nodes is the hang this cap prevents.
const LINE_STEP = 400

export function CodeBlock({ code, language, copyMarker }: Props) {
  const { t } = useTranslation()
  const isDark = useColorScheme() === "dark"
  const [copied, setCopied] = useState(false)
  const [visibleLines, setVisibleLines] = useState(LINE_STEP)
  const sel = wideTextSelection(Platform.OS)

  useEffect(() => {
    setVisibleLines(LINE_STEP)
  }, [code])

  // Cosmetic wrapping: one Text per logical line, so indentation survives and a
  // long line folds inside the block instead of needing sideways scrolling.
  // The clipboard gets `code` — the raw string from the server — so what you
  // paste is byte-identical to what was sent, line breaks and all. Wrapping only
  // exists in the rendering. See ../../lib/scroll-config for why these blocks no
  // longer scroll horizontally.
  const lines = code.split("\n")
  const shown = lines.slice(0, visibleLines)

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(copyMarker ? `${code}\n${copyMarker}` : code)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <View style={[styles.container, isDark && styles.containerDark]}>
      <View style={[styles.header, isDark && styles.headerDark]}>
        <Text style={[styles.language, isDark && styles.languageDark]}>{language || "code"}</Text>
        <TouchableOpacity onPress={copy} hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{copied ? "Copied!" : "Copy"}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.codeBody} testID="code-block-body">
        {shown.map((line, idx) => (
          // An empty Text collapses to zero height, which would eat blank lines
          // and make pasted-vs-displayed line counts disagree.
          <Text key={idx} style={[styles.code, isDark && styles.codeDark]} selectable={sel.selectable}>
            {line.length > 0 ? line : " "}
          </Text>
        ))}
        {lines.length > visibleLines && (
          <TouchableOpacity
            onPress={() => setVisibleLines((n) => n + LINE_STEP)}
            hitSlop={8}
            style={styles.showMore}
          >
            <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{t("session.showMore")}</Text>
          </TouchableOpacity>
        )}
      </View>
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
  showMore: {
    paddingVertical: 6,
  },
  codeBody: {
    padding: 12,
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
