import { useAppTheme } from "../../hooks/useAppTheme"
import { View, Text, TouchableOpacity, StyleSheet } from "react-native"
import { useTranslation } from "react-i18next"
import type { Part } from "../../lib/sdk"
import { formatSize } from "../../lib/part-caps"

// Stub / placeholder row (#331 §2.5): preview is rendered by the caller;
// this row carries the "not loaded" note, the Load action, and a
// couldn't-load note after a failed hydration. Shared by MessageBubble
// (direct rendering) and ActivityGroup (grouped rendering, #320) so a
// stub part keeps its hydration affordance in every display mode.
export function StubRow({
  part,
  isDark,
  onLoad,
  couldntLoad,
}: {
  part: Part
  isDark: boolean
  onLoad?: (partID: string) => void
  couldntLoad?: boolean
}) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const trunc = part.truncated
  if (!trunc) return null
  const label =
    part.type === "file"
      ? t("session.imageTooLarge", { size: formatSize(trunc.originalBytes) })
      : t("session.partStub", { size: formatSize(trunc.originalBytes) })
  return (
    <View testID={`part-stub-${part.id}`} style={[s.stubRow, isDark && s.stubRowDark, isAmoled && s.stubRowAmoled]}>
      <Text style={[s.stubText, isDark && s.stubTextDark]}>
        {part.type === "file" && part.filename ? `${part.filename} — ${label}` : label}
      </Text>
      {onLoad && (
        <TouchableOpacity onPress={() => onLoad(part.id)} hitSlop={8} testID={`part-load-${part.id}`}>
          <Text style={s.loadText}>{t("session.loadPart")}</Text>
        </TouchableOpacity>
      )}
      {couldntLoad && (
        <Text testID={`part-couldnt-load-${part.id}`} style={[s.stubText, isDark && s.stubTextDark]}>
          {t("session.couldntLoadPart")}
        </Text>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  stubRow: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#d4d4d4",
    backgroundColor: "#fafafa",
  },
  stubRowDark: { borderColor: "#404040", backgroundColor: "#1a1a1a" },
  stubRowAmoled: { borderColor: "#1a1a1a", backgroundColor: "#0a0a0a" },
  stubText: { fontSize: 13, color: "#525252" },
  stubTextDark: { color: "#d4d4d4" },
  loadText: { color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingTop: 6 },
})
