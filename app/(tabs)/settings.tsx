import { useAppTheme } from "../../src/hooks/useAppTheme"
import { useCallback, useEffect, useState } from "react"
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Switch,
  StyleSheet,
  Linking,
  Alert,
  Modal,
  Pressable,
} from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { useAuth } from "../../src/stores/auth"
import { useSettings } from "../../src/stores/settings"
import {
  categories,
  categoryMeta,
  setup as setupNotifications,
  granted as notificationsGranted,
} from "../../src/lib/notifications"
import type { Category } from "../../src/lib/notifications"
import { hasTelemetryConsent, setTelemetryConsent } from "../../src/lib/telemetry"
import { PRIVACY_POLICY_URL, REPOSITORY_URL, COMPANY_URL } from "../../src/lib/links"
import { CURRENT_VERSION, checkForUpdate, type AvailableUpdate } from "../../src/lib/update-check"
import type { LocalePreference } from "../../src/lib/i18n/locale-resolve"
import type { ChatDisplayMode } from "../../src/lib/settings-merge"

// Increasing density order (issue #360): Ultra Compact is the fourth option.
const CHAT_DISPLAY_MODES: ChatDisplayMode[] = ["full", "compact", "messages", "ultra"]

function SettingRow({
  icon,
  label,
  description,
  isDark,
  right,
  onPress,
  testID,
  accessibilityState,
}: {
  icon: keyof typeof Ionicons.glyphMap
  label: string
  description?: string
  isDark: boolean
  right?: React.ReactNode
  onPress?: () => void
  testID?: string
  accessibilityState?: { selected?: boolean }
}) {
  const { isAmoled } = useAppTheme()
  const content = (
    <View style={[styles.settingRow, isDark && styles.settingRowDark, isAmoled && styles.settingRowAmoled]}>
      <View style={[styles.settingIcon, isDark && styles.settingIconDark, isAmoled && styles.settingIconAmoled]}>
        <Ionicons name={icon} size={22} color={isDark ? "#ffffff" : "#0a0a0a"} />
      </View>
      <View style={styles.settingContent}>
        <Text style={[styles.settingLabel, isDark && styles.textDark]}>{label}</Text>
        {description && <Text style={[styles.settingDescription, isDark && styles.metaDark]}>{description}</Text>}
      </View>
      {right}
    </View>
  )

  if (onPress) {
    return (
      <TouchableOpacity
        onPress={onPress}
        testID={testID}
        accessibilityRole={accessibilityState ? "radio" : "button"}
        accessibilityLabel={description ? `${label}, ${description}` : label}
        accessibilityState={accessibilityState}
      >
        {content}
      </TouchableOpacity>
    )
  }

  return content
}

function SettingSection({ title, children, isDark }: { title: string; children: React.ReactNode; isDark: boolean }) {
  const { isAmoled } = useAppTheme()
  return (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, isDark && styles.sectionTitleDark]}>{title}</Text>
      <View style={[styles.sectionContent, isDark && styles.sectionContentDark, isAmoled && styles.sectionContentAmoled]}>{children}</View>
    </View>
  )
}

export default function SettingsScreen() {
  const { isDark, isAmoled } = useAppTheme()
  const { t } = useTranslation()

  const { settings, hasBiometrics, updateSettings, lock } = useAuth()
  const {
    notifications,
    setNotification,
    locale,
    setLocale,
    appearance,
    setAppearance,
    chatDisplayMode,
    setChatDisplayMode,
    showMessageTimestamps,
    setShowMessageTimestamps,
  } = useSettings()
  const selectedAppearance = appearance
  const handleAppearancePress = useCallback(
    async (value: "system" | "light" | "dark" | "amoled") => {
      try {
        await setAppearance(value)
      } catch {
        Alert.alert(t("settings.alerts.appearanceNotSavedTitle"), t("settings.alerts.appearanceNotSavedMessage"))
      }
    },
    [setAppearance, t],
  )
  const [chatDisplayPickerOpen, setChatDisplayPickerOpen] = useState(false)
  const [osGranted, setOsGranted] = useState<boolean | null>(null)
  const [telemetryUpdating, setTelemetryUpdating] = useState(false)

  // Settings is where a user goes to ask "what am I running?". Answer it, and if
  // a newer build exists say so here too — the banner on the sessions list is
  // dismissible, this row is not (AGE-110). Uses the same 24h-throttled check,
  // so opening Settings repeatedly costs no extra requests.
  const [updateAvailable, setUpdateAvailable] = useState<AvailableUpdate | null>(null)
  useEffect(() => {
    let cancelled = false
    checkForUpdate({ ignoreDismissed: true })
      .then((result) => {
        if (!cancelled) setUpdateAvailable(result)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // Telemetry consent: hasTelemetryConsent() returns null (unknown), true, or false.
  // We initialise local state from in-memory value; updates call setTelemetryConsent().
  const [crashReporting, setCrashReporting] = useState<boolean>(hasTelemetryConsent() ?? false)

  const handleCrashReportingToggle = useCallback(
    async (value: boolean) => {
      setTelemetryUpdating(true)
      try {
        await setTelemetryConsent(value)
        setCrashReporting(value)
      } catch {
        setCrashReporting(hasTelemetryConsent() ?? false)
        Alert.alert(t("settings.alerts.privacyNotSavedTitle"), t("settings.alerts.privacyNotSavedMessage"))
      } finally {
        setTelemetryUpdating(false)
      }
    },
    [t],
  )

  // Check OS permission state on first toggle attempt
  const handleToggle = useCallback(
    async (category: Category, enabled: boolean) => {
      if (enabled) {
        const ok = await setupNotifications()
        setOsGranted(ok)
        if (!ok) {
          Alert.alert(t("settings.alerts.notificationsDisabledTitle"), t("settings.alerts.notificationsDisabledMessage"))
          return
        }
      }
      setNotification(category, enabled)
    },
    [setNotification, t],
  )

  // Lazy-check OS permission for status display
  if (osGranted === null) {
    notificationsGranted()
      .then(setOsGranted)
      .catch(() => setOsGranted(false))
  }

  const localeLabels: Record<LocalePreference, string> = {
    system: t("settings.language.system"),
    en: t("settings.language.en"),
    "zh-Hans": t("settings.language.zhHans"),
    ru: t("settings.language.ru"),
    ja: t("settings.language.ja"),
    ar: t("settings.language.ar"),
  }

  const handleLanguagePress = useCallback(() => {
    Alert.alert(t("settings.language.title"), undefined, [
      { text: localeLabels.system, onPress: () => setLocale("system") },
      { text: localeLabels.en, onPress: () => setLocale("en") },
      { text: localeLabels["zh-Hans"], onPress: () => setLocale("zh-Hans") },
      { text: localeLabels.ru, onPress: () => setLocale("ru") },
      { text: localeLabels.ja, onPress: () => setLocale("ja") },
      { text: localeLabels.ar, onPress: () => setLocale("ar") },
      { text: t("common.cancel"), style: "cancel" },
    ])
  }, [t, setLocale, localeLabels])

  const chatDisplayLabels: Record<ChatDisplayMode, { label: string; description: string }> = {
    full: {
      label: t("settings.chat.display.modes.full.label"),
      description: t("settings.chat.display.modes.full.description"),
    },
    compact: {
      label: t("settings.chat.display.modes.compact.label"),
      description: t("settings.chat.display.modes.compact.description"),
    },
    messages: {
      label: t("settings.chat.display.modes.messages.label"),
      description: t("settings.chat.display.modes.messages.description"),
    },
    ultra: {
      label: t("settings.chat.display.modes.ultra.label"),
      description: t("settings.chat.display.modes.ultra.description"),
    },
  }

  return (
    <ScrollView style={[styles.container, isDark && styles.containerDark, isAmoled && styles.containerAmoled]} contentContainerStyle={styles.content}>
      <SettingSection title={t("settings.sections.appearance")} isDark={isDark}>
        {([
          { value: "system", label: t("settings.appearance.system"), description: t("settings.appearance.systemDescription") },
          { value: "light", label: t("settings.appearance.light"), description: t("settings.appearance.lightDescription") },
          { value: "dark", label: t("settings.appearance.dark"), description: t("settings.appearance.darkDescription") },
          { value: "amoled", label: t("settings.appearance.amoled"), description: t("settings.appearance.amoledDescription") },
        ] as const).map((option) => (
          <SettingRow
            key={option.value}
            icon={option.value === "system" ? "phone-portrait-outline" : option.value === "light" ? "sunny-outline" : option.value === "dark" ? "moon-outline" : "contrast-outline"}
            label={option.label}
            description={option.description}
            isDark={isDark}
            testID={`appearance-option-${option.value}`}
            accessibilityState={{ selected: selectedAppearance === option.value }}
            onPress={() => void handleAppearancePress(option.value)}
            right={
              selectedAppearance === option.value
                ? <Ionicons name="checkmark-circle" size={22} color={isDark ? "#ffffff" : "#0a0a0a"} />
                : <View style={{ width: 22 }} />
            }
          />
        ))}
      </SettingSection>

      <SettingSection title={t("settings.sections.chat")} isDark={isDark}>
        <SettingRow
          icon="chatbubbles"
          label={t("settings.chat.display.label")}
          description={t("settings.chat.display.description")}
          isDark={isDark}
          onPress={() => setChatDisplayPickerOpen(true)}
          right={
            <View style={styles.valueWithChevron}>
              <Text style={[styles.valueText, isDark && styles.metaDark]} testID="chat-display-value">
                {chatDisplayLabels[chatDisplayMode].label}
              </Text>
              <Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />
            </View>
          }
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.security")} isDark={isDark}>
        <SettingRow
          icon="finger-print"
          label={t("settings.security.biometricOpen.label")}
          description={
            hasBiometrics
              ? t("settings.security.biometricOpen.descriptionEnabled")
              : t("settings.security.biometricOpen.descriptionUnavailable")
          }
          isDark={isDark}
          right={
            <Switch
              value={settings.requireBiometric}
              onValueChange={(value) => updateSettings({ requireBiometric: value })}
              disabled={!hasBiometrics}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
        <SettingRow
          icon="lock-closed"
          label={t("settings.security.biometricSend.label")}
          description={t("settings.security.biometricSend.description")}
          isDark={isDark}
          right={
            <Switch
              value={settings.requireBiometricForMessages}
              onValueChange={(value) => updateSettings({ requireBiometricForMessages: value })}
              disabled={!hasBiometrics || !settings.requireBiometric}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
        {settings.requireBiometric && (
          <SettingRow
            icon="exit"
            label={t("settings.security.lockNow.label")}
            description={t("settings.security.lockNow.description")}
            isDark={isDark}
            onPress={lock}
            right={<Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />}
          />
        )}
      </SettingSection>

      <SettingSection title={t("settings.sections.notifications")} isDark={isDark}>
        {categories.map((category) => {
          const meta = categoryMeta[category]
          return (
            <SettingRow
              key={category}
              icon={meta.icon as keyof typeof Ionicons.glyphMap}
              label={t(meta.labelKey)}
              description={t(meta.descriptionKey)}
              isDark={isDark}
              right={
                <Switch
                  value={notifications[category]}
                  onValueChange={(value) => handleToggle(category, value)}
                  trackColor={{ false: "#767577", true: "#22c55e" }}
                />
              }
            />
          )
        })}
        {osGranted === false && (
          <View style={[styles.settingRow, isDark && styles.settingRowDark, isAmoled && styles.settingRowAmoled]}>
            <Text style={[styles.settingDescription, { color: "#ef4444", paddingLeft: 48 }]}>
              {t("settings.notifications.disabledNotice")}
            </Text>
          </View>
        )}
      </SettingSection>

      <SettingSection title={t("settings.sections.display")} isDark={isDark}>
        <SettingRow
          icon="time-outline"
          label={t("settings.display.messageTimestamps.label")}
          description={t("settings.display.messageTimestamps.description")}
          isDark={isDark}
          right={
            <Switch
              value={showMessageTimestamps}
              onValueChange={setShowMessageTimestamps}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.privacy")} isDark={isDark}>
        <SettingRow
          icon="shield-checkmark"
          label={t("settings.privacy.crashReporting.label")}
          description={t("settings.privacy.crashReporting.description")}
          isDark={isDark}
          right={
            <Switch
              value={crashReporting}
              onValueChange={handleCrashReportingToggle}
              disabled={telemetryUpdating}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
        <SettingRow
          icon="document-text"
          label={t("settings.privacy.privacyPolicy.label")}
          description={t("settings.privacy.privacyPolicy.description")}
          isDark={isDark}
          onPress={() => Linking.openURL(PRIVACY_POLICY_URL)}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.about")} isDark={isDark}>
        <SettingRow
          icon="language"
          label={t("settings.language.label")}
          description={localeLabels[locale]}
          isDark={isDark}
          onPress={handleLanguagePress}
          right={<Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
        <SettingRow
          icon="information-circle"
          label={t("settings.about.version")}
          // Was hard-coded "1.0.0" — wrong for every build ever shipped, and the
          // one place a user could have checked what they are running while 64%
          // of the base sat on a four-week-old build (AGE-110).
          description={
            updateAvailable
              ? updateAvailable.channel === "play"
                ? // Play rolls out in stages: the arrow alone would promise
                  // the update is ready now (#276).
                  `${CURRENT_VERSION} → ${updateAvailable.version} · ${t("update.playRollingOut")}`
                : `${CURRENT_VERSION} → ${updateAvailable.version}`
              : `${CURRENT_VERSION} · ${t("update.upToDate")}`
          }
          isDark={isDark}
          onPress={updateAvailable ? () => Linking.openURL(updateAvailable.url) : undefined}
          right={
            updateAvailable ? (
              <Ionicons name="arrow-up-circle" size={20} color={isDark ? "#7dd3fc" : "#0369a1"} />
            ) : undefined
          }
        />
        <SettingRow
          icon="logo-github"
          label={t("settings.about.github.label")}
          description={t("settings.about.github.description")}
          isDark={isDark}
          onPress={() => Linking.openURL(REPOSITORY_URL)}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
        <SettingRow
          icon="business"
          label={t("settings.about.company.label")}
          description={t("settings.about.company.description")}
          isDark={isDark}
          onPress={() => Linking.openURL(COMPANY_URL)}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
        <SettingRow
          icon="document-text"
          label={t("settings.about.docs.label")}
          description={t("settings.about.docs.description")}
          isDark={isDark}
          onPress={() => Linking.openURL("https://opencode.ai/docs")}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
      </SettingSection>

      <View style={styles.footer}>
        <Text style={[styles.footerText, isDark && styles.metaDark]}>{t("settings.footer.appName")}</Text>
        <Text style={[styles.footerText, isDark && styles.metaDark]}>{t("settings.footer.tagline")}</Text>
      </View>

      {/* Chat display picker sheet (issue #320, S12): tapping an option
          applies it immediately and dismisses the sheet. */}
      <Modal
        visible={chatDisplayPickerOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setChatDisplayPickerOpen(false)}
      >
        <Pressable style={styles.pickerBackdrop} onPress={() => setChatDisplayPickerOpen(false)}>
          <Pressable style={[styles.pickerSheet, isDark && styles.pickerSheetDark, isAmoled && styles.pickerSheetAmoled]} onPress={() => undefined}>
            <Text style={[styles.pickerTitle, isDark && styles.textDark]}>{t("settings.chat.display.label")}</Text>
            {CHAT_DISPLAY_MODES.map((mode) => {
              const selected = mode === chatDisplayMode
              return (
                <TouchableOpacity
                  key={mode}
                  style={[
                    styles.pickerOption,
                    selected && styles.pickerOptionSelected,
                    selected && isDark && styles.pickerOptionSelectedDark,
                    selected && isAmoled && styles.pickerOptionSelectedAmoled,
                  ]}
                  onPress={() => {
                    void setChatDisplayMode(mode)
                    setChatDisplayPickerOpen(false)
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  testID={`chat-display-option-${mode}`}
                >
                  <View style={styles.pickerOptionText}>
                    <Text style={[styles.pickerOptionLabel, isDark && styles.textDark]}>
                      {chatDisplayLabels[mode].label}
                    </Text>
                    <Text style={[styles.pickerOptionDescription, isDark && styles.metaDark]}>
                      {chatDisplayLabels[mode].description}
                    </Text>
                  </View>
                  {selected && <Ionicons name="checkmark" size={20} color="#8b5cf6" />}
                </TouchableOpacity>
              )
            })}
            <Text style={[styles.pickerFooter, isDark && styles.metaDark]}>{t("settings.chat.display.footer")}</Text>
          </Pressable>
        </Pressable>
      </Modal>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#f5f5f5",
  },
  containerDark: {
    backgroundColor: "#111111",
  },
  containerAmoled: { backgroundColor: "#000000" },
  content: {
    paddingBottom: 32,
  },
  section: {
    marginTop: 24,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    color: "#666666",
    marginLeft: 16,
    marginBottom: 8,
    textTransform: "uppercase",
  },
  sectionTitleDark: {
    color: "#888888",
  },
  sectionContent: {
    backgroundColor: "#ffffff",
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: "#e5e5e5",
  },
  sectionContentDark: {
    backgroundColor: "#1a1a1a",
    borderColor: "#2a2a2a",
  },
  sectionContentAmoled: { backgroundColor: "#000000", borderColor: "#1a1a1a" },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  settingRowDark: {
    borderBottomColor: "#2a2a2a",
  },
  settingRowAmoled: { borderBottomColor: "#1a1a1a" },
  settingIcon: {
    width: 36,
    height: 36,
    borderRadius: 8,
    backgroundColor: "#f5f5f5",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 12,
  },
  settingIconDark: {
    backgroundColor: "#2a2a2a",
  },
  settingIconAmoled: { backgroundColor: "#0a0a0a" },
  settingContent: {
    flex: 1,
  },
  settingLabel: {
    fontSize: 16,
    color: "#0a0a0a",
  },
  textDark: {
    color: "#ffffff",
  },
  settingDescription: {
    fontSize: 13,
    color: "#666666",
    marginTop: 2,
  },
  metaDark: {
    color: "#888888",
  },
  valueWithChevron: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  valueText: {
    fontSize: 15,
    color: "#666666",
  },
  pickerBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "flex-end",
  },
  pickerSheet: {
    backgroundColor: "#ffffff",
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    padding: 16,
    paddingBottom: 32,
  },
  pickerSheetDark: {
    backgroundColor: "#1a1a1a",
  },
  pickerSheetAmoled: {
    backgroundColor: "#0a0a0a",
    borderTopWidth: 1,
    borderTopColor: "#1a1a1a",
  },
  pickerTitle: {
    fontSize: 17,
    fontWeight: "600",
    color: "#0a0a0a",
    marginBottom: 12,
  },
  pickerOption: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "transparent",
  },
  pickerOptionSelected: {
    borderColor: "#8b5cf6",
    backgroundColor: "#f5f3ff",
  },
  pickerOptionSelectedDark: {
    backgroundColor: "#1a1a2e",
  },
  pickerOptionSelectedAmoled: {
    backgroundColor: "#121020",
  },
  pickerOptionText: {
    flex: 1,
  },
  pickerOptionLabel: {
    fontSize: 16,
    color: "#0a0a0a",
  },
  pickerOptionDescription: {
    fontSize: 13,
    color: "#666666",
    marginTop: 2,
  },
  pickerFooter: {
    fontSize: 13,
    color: "#666666",
    marginTop: 12,
    textAlign: "center",
  },
  footer: {
    alignItems: "center",
    padding: 32,
  },
  footerText: {
    fontSize: 13,
    color: "#999999",
    textAlign: "center",
  },
})
