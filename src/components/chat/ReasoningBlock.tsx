import { useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { chunkText, MAX_INITIAL_CHUNKS } from "../../lib/text-bounds"

interface Props {
  text: string
  isDark: boolean
}

export function ReasoningBlock({ text, isDark }: Props) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [windows, setWindows] = useState(1)

  // Bounded measure (issue #335): the expanded reasoning text used to mount
  // as one selectable <Text> of unbounded length — expanding a long
  // reasoning trace was one full-string measure. It now renders as bounded
  // chunks, at most MAX_INITIAL_CHUNKS initially. Bounded mount batch
  // (issue #345): each "Show more" tap mounts another MAX_INITIAL_CHUNKS
  // window instead of the whole rest in one batch. Chunking is lossless,
  // so no reasoning text is ever hidden permanently.
  const chunks = chunkText(text)
  const visibleChunks = chunks.slice(0, MAX_INITIAL_CHUNKS * windows)
  const hasMore = visibleChunks.length < chunks.length

  return (
    <TouchableOpacity
      style={[s.block, isDark && s.blockDark]}
      onPress={() => setExpanded(!expanded)}
      activeOpacity={0.7}
    >
      <View style={s.header}>
        <Ionicons name="bulb-outline" size={14} color="#f59e0b" />
        <Text style={[s.label, isDark && s.labelDark]}>{t("chat.reasoningBlock.label")}</Text>
        <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={isDark ? "#666666" : "#999999"} />
      </View>
      {expanded && (
        <View style={s.textWrap}>
          {visibleChunks.map((chunk, index) => (
            <Text key={index} style={[s.text, isDark && s.textDark]} selectable>
              {chunk}
            </Text>
          ))}
          {hasMore && (
            <TouchableOpacity onPress={() => setWindows((w) => w + 1)} testID="reasoning-show-more" hitSlop={8}>
              <Text style={[s.showMore, isDark && s.showMoreDark]}>Show more</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </TouchableOpacity>
  )
}

const s = StyleSheet.create({
  block: {
    backgroundColor: "#fffbeb",
    borderRadius: 8,
    padding: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: "#fef3c7",
  },
  blockDark: { backgroundColor: "#1a1a0a", borderColor: "#333300" },
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  label: { fontSize: 12, fontWeight: "600", color: "#92400e", flex: 1 },
  labelDark: { color: "#f59e0b" },
  textWrap: { marginTop: 8 },
  text: { fontSize: 13, lineHeight: 20, color: "#78350f" },
  textDark: { color: "#d4a574" },
  showMore: { fontSize: 12, fontWeight: "600", color: "#92400e", marginTop: 6 },
  showMoreDark: { color: "#f59e0b" },
})
