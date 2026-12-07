import { useEffect, useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet, useColorScheme, Platform } from "react-native"
import * as Clipboard from "expo-clipboard"
import { useTranslation } from "react-i18next"
import { wideTextSelection } from "../../lib/scroll-config"
import { boundForDisplay, chunkText, MAX_INITIAL_LINES } from "../../lib/text-bounds"

interface Props {
  code: string
  language?: string
  // Truncation marker (#331 §3): when the surrounding part was truncated,
  // copies append this line so a copied prefix can never pass as the
  // full code.
  copyMarker?: string
}

// Render caps, composed (#331 §3 + #335): the initial window mounts at
// most MAX_INITIAL_LINES lines (#335's bounded first measure), then each
// tap reveals LINE_STEP more (#331's stepped window — a 128 Ki markdown
// chunk can hold ~100k short lines, and mounting them all at once is
// the hang both caps prevent). Every line stays reachable and Copy
// returns the raw string, so no line is ever permanently truncated.
const LINE_STEP = 400

export function CodeBlock({ code, language, copyMarker }: Props) {
  const { t } = useTranslation()
  const isDark = useColorScheme() === "dark"
  const [copied, setCopied] = useState(false)
  const [visibleLines, setVisibleLines] = useState(MAX_INITIAL_LINES)
  const sel = wideTextSelection(Platform.OS)

  useEffect(() => {
    setVisibleLines(MAX_INITIAL_LINES)
  }, [code])

  // Cosmetic wrapping: one Text per logical line, so indentation survives and a
  // long line folds inside the block instead of needing sideways scrolling.
  // The clipboard gets `code` — the raw string from the server — so what you
  // paste is byte-identical to what was sent, line breaks and all. Wrapping only
  // exists in the rendering. See ../../lib/scroll-config for why these blocks no
  // longer scroll horizontally.
  //
  // Bounded measure (issue #335): each visible line renders as lossless
  // chunks of at most MAX_TEXT_CHARS, so one minified line is never one
  // huge measure; chunking only splits the measure, never the content.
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
        <Text style={[styles.language, isDark && styles.languageDark]}>{boundForDisplay(language || "code", 100)}</Text>
        <TouchableOpacity onPress={copy} hitSlop={8}>
          <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>{copied ? "Copied!" : "Copy"}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.codeBody} testID="code-block-body">
        {shown.map((line, idx) =>
          // An empty Text collapses to zero height, which would eat blank lines
          // and make pasted-vs-displayed line counts disagree. chunkText("")
          // is [""], so the blank-line rule below covers empty lines; a line
          // longer than the per-Text cap stacks its chunks as sibling Texts
          // with the same style, so the line still folds inside the block.
          chunkText(line).map((chunk, chunkIdx) => (
            <Text key={`${idx}-${chunkIdx}`} style={[styles.code, isDark && styles.codeDark]} selectable={sel.selectable}>
              {chunk.length > 0 ? chunk : " "}
            </Text>
          )),
        )}
        {lines.length > visibleLines && (
          <TouchableOpacity
            onPress={() => setVisibleLines((n) => n + LINE_STEP)}
            hitSlop={8}
            style={styles.showMore}
            testID="code-block-expand"
          >
            <Text style={[styles.copyBtn, isDark && styles.copyBtnDark]}>
              {`${t("session.showMore")} (${shown.length}/${lines.length})`}
            </Text>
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
