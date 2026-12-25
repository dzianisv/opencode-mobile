import { useAppTheme } from "../../hooks/useAppTheme"
import { View, Text, StyleSheet, ActivityIndicator } from "react-native"
import { useTranslation } from "react-i18next"
import { useEvents } from "../../stores/events"
import { useSessions } from "../../stores/sessions"
import { boundForDisplay } from "../../lib/text-bounds"

const ACTIVITY_COLOR = "#3B82F6"

interface Props {
  sessionID: string
  isDark: boolean
}

export function StatusIndicator({ sessionID, isDark }: Props) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const status = useEvents((s) => s.sessionStatus[sessionID])
  const text = useEvents((s) => s.statusText[sessionID])
  const optimistic = useSessions((s) => s.sending[sessionID])

  // SSE status is the source of truth. The optimistic `sending` flag only
  // covers the gap between the user tapping send and SSE confirming busy.
  // Once SSE reports idle, the indicator hides regardless of the optimistic flag.
  const sseBusy = status && status.type !== "idle"
  const busy = sseBusy || (optimistic && !status)
  if (!busy) return null

  const label =
    status?.type === "retry" ? t("chat.statusIndicator.retrying", { attempt: status.attempt }) : text || t("chat.statusIndicator.working")

  return (
    <View style={[s.bar, isDark && s.barDark, isAmoled && s.barAmoled]}>
      <ActivityIndicator size="small" color={ACTIVITY_COLOR} />
      {/* Bounded display input (issue #335): SSE status text is
          server-controlled; the bar shows at most two lines of a capped
          string so its measure stays bounded. */}
      <Text style={[s.text, isDark && s.textDark]} numberOfLines={2}>
        {boundForDisplay(label, 500)}
      </Text>
    </View>
  )
}

const s = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: "rgba(59, 130, 246, 0.08)",
    borderTopWidth: 1,
    borderTopColor: "rgba(59, 130, 246, 0.18)",
  },
  barDark: {
    backgroundColor: "rgba(59, 130, 246, 0.12)",
    borderTopColor: "rgba(59, 130, 246, 0.24)",
  },
  barAmoled: {
    backgroundColor: "rgba(59, 130, 246, 0.08)",
    borderTopColor: "#1a1a1a",
  },
  text: { fontSize: 13, color: ACTIVITY_COLOR, fontWeight: "500", flex: 1 },
  textDark: { color: ACTIVITY_COLOR },
})
