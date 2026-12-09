import { create } from "zustand"
import * as SecureStore from "expo-secure-store"
import { type Category, defaultPreferences } from "../lib/notifications"
import { clampPageSize, mergeStoredSettings, resolveChatDisplay, type ChatDisplayMode } from "../lib/settings-merge"
import { setAppLocale } from "../lib/i18n/config"
import type { LocalePreference } from "../lib/i18n/locale-resolve"
import { AnalyticsEvent, track } from "../lib/analytics"

const SETTINGS_KEY = "opencode_settings"

interface Settings {
  pageSize: number
  notifications: Record<Category, boolean>
  locale: LocalePreference
  chatDisplayMode: ChatDisplayMode
  chatDisplayHintSeen: boolean
  showMessageTimestamps: boolean
}

// chatDisplayMode "compact" here serves the fresh-install path; the explicit
// load() branch (resolveChatDisplay) overrides it to "full" for upgrading
// installs — one DEFAULTS object cannot produce both defaults (issue #320).
const DEFAULTS: Settings = {
  pageSize: 25,
  notifications: { ...defaultPreferences },
  locale: "system",
  chatDisplayMode: "compact",
  chatDisplayHintSeen: true,
  showMessageTimestamps: false,
}

interface SettingsState extends Settings {
  loaded: boolean
  load: () => Promise<void>
  setPageSize: (size: number) => Promise<void>
  setNotification: (category: Category, enabled: boolean) => Promise<void>
  setLocale: (locale: LocalePreference) => Promise<void>
  setChatDisplayMode: (mode: ChatDisplayMode) => Promise<void>
  dismissChatDisplayHint: () => Promise<void>
  setShowMessageTimestamps: (show: boolean) => Promise<void>
}

function snapshot(get: () => SettingsState): Settings {
  return {
    pageSize: get().pageSize,
    notifications: get().notifications,
    locale: get().locale,
    chatDisplayMode: get().chatDisplayMode,
    chatDisplayHintSeen: get().chatDisplayHintSeen,
    showMessageTimestamps: get().showMessageTimestamps,
  }
}

async function persist(settings: Settings) {
  await SecureStore.setItemAsync(SETTINGS_KEY, JSON.stringify(settings))
}

export const useSettings = create<SettingsState>((set, get) => ({
  ...DEFAULTS,
  loaded: false,

  load: async () => {
    const raw = await SecureStore.getItemAsync(SETTINGS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Settings>
      // Merge stored settings with defaults so new fields/categories get their default
      const merged = mergeStoredSettings(DEFAULTS, parsed)
      // Chat display dual default (issue #320): fresh installs get Compact,
      // upgrading installs keep Full with the one-time hint armed. The
      // resolved values persist immediately so neither the fresh choice nor
      // the armed hint can be lost before it is seen.
      const resolved = resolveChatDisplay(parsed)
      merged.chatDisplayMode = resolved.chatDisplayMode
      merged.chatDisplayHintSeen = resolved.chatDisplayHintSeen
      set({ ...merged, loaded: true })
      setAppLocale(merged.locale)
      if (resolved.persistNow) await persist(merged)
      return
    }
    // No stored settings at all: fresh install -> Compact (DEFAULTS),
    // persisted immediately so the choice is stable and visible in Settings.
    set({ loaded: true })
    await persist(snapshot(get))
  },

  setPageSize: async (size) => {
    const clamped = clampPageSize(size)
    set({ pageSize: clamped })
    await persist({ ...snapshot(get), pageSize: clamped })
  },

  setNotification: async (category, enabled) => {
    const notifications = { ...get().notifications, [category]: enabled }
    set({ notifications })
    await persist({ ...snapshot(get), notifications })
  },

  setLocale: async (locale) => {
    set({ locale })
    setAppLocale(locale) // applies immediately
    await persist({ ...snapshot(get), locale })
  },

  setChatDisplayMode: async (mode) => {
    const from = get().chatDisplayMode
    set({ chatDisplayMode: mode })
    await persist({ ...snapshot(get), chatDisplayMode: mode })
    if (from !== mode) track(AnalyticsEvent.ChatDisplayModeChanged, { from, to: mode })
  },

  dismissChatDisplayHint: async () => {
    if (get().chatDisplayHintSeen) return
    set({ chatDisplayHintSeen: true })
    await persist({ ...snapshot(get), chatDisplayHintSeen: true })
  },

  setShowMessageTimestamps: async (showMessageTimestamps) => {
    set({ showMessageTimestamps })
    await persist({ ...snapshot(get), showMessageTimestamps })
  },
}))
