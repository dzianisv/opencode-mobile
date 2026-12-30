import { useAppTheme } from "../../hooks/useAppTheme"
import { useEffect, useState } from "react"
import { View, Text, TouchableOpacity, StyleSheet } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { formatSize } from "../../lib/part-caps"
import { chunkText, MAX_INITIAL_CHUNKS } from "../../lib/text-bounds"
import type { Part } from "../../lib/sdk"

interface Props {
  text: string
  isDark: boolean
  // Byte-bound truncation affordance (#331 §3): 32 Ki reveal steps; the
  // marker row appears once the reveal crosses into the retained tail.
  truncated?: Part["truncated"]
  partID?: string
  onLoadFull?: (partID: string) => void
  // Failed-hydration note (#331 fold-in): renders in the marker row when
  // Load full could not fetch this part.
  couldntLoad?: boolean
}

const STEP = 32 * 1024

export function ReasoningBlock({ text, isDark, truncated, partID, onLoadFull, couldntLoad }: Props) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const [expanded, setExpanded] = useState(false)
  const [visible, setVisible] = useState(STEP)
  const [mountedChunks, setMountedChunks] = useState(MAX_INITIAL_CHUNKS)

  useEffect(() => {
    setVisible(STEP)
    setMountedChunks(MAX_INITIAL_CHUNKS)
  }, [partID])

  // Composed bounds (#331 + #345): the 32 Ki reveal window decides how
  // much text is eligible; inside it, chunks mount in windows of
  // MAX_INITIAL_CHUNKS so one tap never mounts an unbounded batch of
  // chunk Texts (the mount/detach cost behind Sentry
  // OPENCODE-MOBILE-17). Chunking is lossless, so no reasoning text is
  // ever hidden permanently.
  const shown = text.slice(0, visible)
  const chunks = chunkText(shown)
  const visibleChunks = chunks.slice(0, mountedChunks)
  const mountedChars = visibleChunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const hasMoreChunks = mountedChunks < chunks.length

  const headChars = truncated && !truncated.stub ? truncated.headChars : undefined
  const crossedHead = headChars !== undefined && mountedChars > headChars
  const fullyMounted = visible >= text.length && !hasMoreChunks

  return (
    <View style={[s.block, isDark && s.blockDark, isAmoled && s.blockAmoled]}>
      <TouchableOpacity onPress={() => setExpanded(!expanded)} activeOpacity={0.7}>
        <View style={s.header}>
          <Ionicons name="bulb-outline" size={14} color="#f59e0b" />
          <Text style={[s.label, isDark && s.labelDark]}>{t("chat.reasoningBlock.label")}</Text>
          <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={isDark ? "#666666" : "#999999"} />
        </View>
      </TouchableOpacity>
      {expanded && (
        <>
          {/* Bounded measure (#335) inside the #331 reveal window: the
              revealed text renders as lossless chunks so no single Text
              measures more than MAX_TEXT_CHARS, windowed per #345. */}
          <View style={s.textWrap}>
            {visibleChunks.map((chunk, index) => (
              <Text key={index} style={[s.text, isDark && s.textDark]} selectable>
                {chunk}
              </Text>
            ))}
          </View>
          {truncated && (crossedHead || fullyMounted) && (
            <View testID={partID ? `part-truncated-${partID}` : undefined} style={s.marker}>
              <Text style={[s.markerText, isDark && s.markerTextDark]}>
                {t("session.partTruncated", { size: formatSize(truncated.originalBytes) })}
              </Text>
              {partID && onLoadFull && (
                <TouchableOpacity onPress={() => onLoadFull(partID)} hitSlop={8} testID={`part-load-full-${partID}`}>
                  <Text style={s.loadText}>{t("session.loadFull")}</Text>
                </TouchableOpacity>
              )}
              {couldntLoad && (
                <Text
                  testID={partID ? `part-couldnt-load-${partID}` : undefined}
                  style={[s.markerText, isDark && s.markerTextDark]}
                >
                  {t("session.couldntLoadPart")}
                </Text>
              )}
            </View>
          )}
          {(hasMoreChunks || visible < text.length) && (
            <TouchableOpacity
              onPress={() => {
                if (hasMoreChunks) {
                  setMountedChunks((n) => n + MAX_INITIAL_CHUNKS)
                } else {
                  setVisible((n) => n + STEP)
                  setMountedChunks((n) => n + MAX_INITIAL_CHUNKS)
                }
              }}
              hitSlop={8}
              testID={partID ? `reasoning-show-more-${partID}` : "reasoning-show-more"}
            >
              <Text style={s.loadText}>{t("session.showMore")}</Text>
            </TouchableOpacity>
          )}
        </>
      )}
    </View>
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
  blockAmoled: { backgroundColor: "#0a0a04", borderColor: "#242200" },
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  label: { fontSize: 12, fontWeight: "600", color: "#92400e", flex: 1 },
  labelDark: { color: "#f59e0b" },
  textWrap: { marginTop: 8 },
  text: { fontSize: 13, lineHeight: 20, color: "#78350f" },
  textDark: { color: "#d4a574" },
  marker: { marginTop: 8 },
  markerText: { fontSize: 12, color: "#92400e" },
  markerTextDark: { color: "#d4a574" },
  loadText: { color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingTop: 6 },
})
