import { useAppTheme } from "../../hooks/useAppTheme"
import { useEffect, useState } from "react"
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native"
import * as Clipboard from "expo-clipboard"
import { useTranslation } from "react-i18next"
import { chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_VIEWS } from "../../lib/text-bounds"

interface Props {
  visible: boolean
  text: string
  onClose: () => void
}

// Full-screen selectable-text view for a chat message.
//
// Why a modal instead of selectable <Text> inside the bubble: markdown text
// nodes live in rows of the session screen's FlatList, where selectable Text
// hits the long-standing Android nesting bug (facebook/react-native#46999 —
// the reason Markdown.tsx drops `selectable` entirely). A plain ScrollView
// outside any virtualized list lets the platform's native selection
// (long-press → handles → copy) work reliably on both platforms, and gives a
// "copy all" fallback for whole-message copying.
//
// Bounded measure (issue #335): the sheet used to mount the entire flattened
// message as ONE selectable <Text> — the largest single measure in the app.
// It now renders bounded chunks, at most MAX_INITIAL_CHUNKS initially, with
// a "Show more" affordance mounting the rest. Selection works within each
// chunk; selecting across a chunk boundary is the one capability traded
// away, and Copy-all still copies the raw full text byte-identically.
export function MessageTextSheet({ visible, text, onClose }: Props) {
  const { t } = useTranslation()
  const { isDark, isAmoled } = useAppTheme()
  const [copied, setCopied] = useState(false)
  const [mountedChunks, setMountedChunks] = useState(MAX_INITIAL_CHUNKS)

  // Each open starts from the bounded initial window, whatever the
  // previous message's expansion state was.
  useEffect(() => {
    if (visible) setMountedChunks(MAX_INITIAL_CHUNKS)
  }, [visible, text])

  const chunks = chunkText(text)
  // Composed step (#331 + #345): the sheet text is byte-capped
  // (<=256 Ki, so <=131 chunks), so one tap mounts at most one
  // MAX_INITIAL_VIEWS batch and reaches the end; the initial window
  // stays MAX_INITIAL_CHUNKS. Mounting the whole sheet in one tap was
  // the pre-#345 behavior this replaces — bounded now by the view
  // budget, not by chunk count alone.
  const visibleChunks = chunks.slice(0, mountedChunks)
  const hasMore = visibleChunks.length < chunks.length

  const copyAll = async () => {
    await Clipboard.setStringAsync(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[s.container, isDark && s.containerDark, isAmoled && s.containerAmoled]}>
        <View style={[s.header, isDark && s.headerDark, isAmoled && s.headerAmoled]}>
          <Text style={[s.title, isDark && s.textWhite]}>{t("session.actions.selectText")}</Text>
          <TouchableOpacity onPress={copyAll} style={[s.copyBtn, isDark && s.copyBtnDark, isAmoled && s.copyBtnAmoled]} testID="text-sheet-copy">
            <Text style={[s.copyText, isDark && s.copyTextDark]}>{copied ? t("session.actions.copied") : t("session.actions.copyAll")}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={onClose} style={s.closeBtn} testID="text-sheet-close">
            <Text style={[s.closeText, isDark && s.closeTextDark]}>{t("common.close")}</Text>
          </TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={s.scroll} showsVerticalScrollIndicator>
          {visibleChunks.map((chunk, index) => (
            <Text key={index} style={[s.body, isDark && s.textWhite]} selectable>
              {chunk}
            </Text>
          ))}
          {hasMore && (
            <TouchableOpacity onPress={() => setMountedChunks((n) => n + MAX_INITIAL_VIEWS)} testID="text-sheet-show-more" hitSlop={8}>
              <Text style={[s.showMore, isDark && s.showMoreDark]}>Show more</Text>
            </TouchableOpacity>
          )}
        </ScrollView>
      </View>
    </Modal>
  )
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#fafafa" },
  containerDark: { backgroundColor: "#111111" },
  containerAmoled: { backgroundColor: "#000000" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 60,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  headerDark: { borderBottomColor: "#2a2a2a" },
  headerAmoled: { borderBottomColor: "#1a1a1a" },
  title: { flex: 1, fontSize: 16, fontWeight: "600", color: "#0a0a0a" },
  textWhite: { color: "#ffffff" },
  copyBtn: { paddingHorizontal: 10, paddingVertical: 6, backgroundColor: "#e8e5f0", borderRadius: 8 },
  copyBtnDark: { backgroundColor: "#2a2040" },
  copyBtnAmoled: { backgroundColor: "#0a0a0a" },
  copyText: { color: "#6d28d9", fontSize: 13, fontWeight: "600" },
  copyTextDark: { color: "#c4b5fd" },
  closeBtn: { paddingHorizontal: 10, paddingVertical: 6 },
  closeText: { color: "#666666", fontSize: 13 },
  closeTextDark: { color: "#888888" },
  scroll: { padding: 16 },
  body: { fontSize: 15, lineHeight: 23, color: "#0a0a0a" },
  showMore: { fontSize: 13, fontWeight: "600", color: "#6d28d9", marginTop: 12 },
  showMoreDark: { color: "#c4b5fd" },
})
