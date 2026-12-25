import { normalizeAppearancePreference, type AppearancePreference } from "../lib/appearance"
import { Appearance } from "react-native"
import { create } from "zustand"
import * as SecureStore from "expo-secure-store"
import { type Category, defaultPreferences } from "../lib/notifications"
import { clampPageSize, mergeStoredSettings, resolveChatDisplay, type ChatDisplayMode } from "../lib/settings-merge"
import { setAppLocale } from "../lib/i18n/config"
import type { LocalePreference } from "../lib/i18n/locale-resolve"
import { useAppearance } from "./appearance"
import { AnalyticsEvent, track } from "../lib/analytics"

const SETTINGS_KEY = "opencode_settings"

interface Settings {
  appearance: AppearancePreference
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
  appearance: "system",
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
  setAppearance: (appearance: AppearancePreference) => Promise<void>
  setPageSize: (size: number) => Promise<void>
  setNotification: (category: Category, enabled: boolean) => Promise<void>
  setLocale: (locale: LocalePreference) => Promise<void>
  setChatDisplayMode: (mode: ChatDisplayMode) => Promise<void>
  dismissChatDisplayHint: () => Promise<void>
  setShowMessageTimestamps: (show: boolean) => Promise<void>
}

function applyColorScheme(appearance: AppearancePreference) {
  Appearance.setColorScheme?.(appearance === "system" ? null : appearance === "light" ? "light" : "dark")
}

// Monotonic counter guarding async SecureStore reads/writes so an in-flight
// load() or failing earlier write cannot clobber a newer user selection.
let appearanceMutationSeq = 0

function snapshot(get: () => SettingsState): Settings {
  return {
    appearance: get().appearance,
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
    const loadAppearanceSeq = appearanceMutationSeq
    let raw: string | null
    try {
      raw = await SecureStore.getItemAsync(SETTINGS_KEY)
    } catch (error) {
      console.warn("Unable to read persisted settings; using defaults.", error)
      if (appearanceMutationSeq === loadAppearanceSeq) {
        useAppearance.getState().setPreference("system")
        applyColorScheme("system")
        set({ ...DEFAULTS, loaded: true })
      } else {
        set({ ...DEFAULTS, appearance: get().appearance, loaded: true })
      }
      return
    }
    if (raw) {
      let parsed: Partial<Settings>
      try {
        const value: unknown = JSON.parse(raw)
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new TypeError("Stored settings must be a JSON object.")
        }
        parsed = value as Partial<Settings>
      } catch (error) {
        console.warn("Unable to parse persisted settings; using defaults.", error)
        if (appearanceMutationSeq === loadAppearanceSeq) {
          useAppearance.getState().setPreference("system")
          applyColorScheme("system")
          set({ ...DEFAULTS, loaded: true })
        } else {
          set({ ...DEFAULTS, appearance: get().appearance, loaded: true })
        }
        try {
          await persist(snapshot(get))
        } catch (persistError) {
          console.warn("Unable to replace invalid persisted settings.", persistError)
        }
        return
      }
      // Merge stored settings with defaults so new fields/categories get their default
      const merged = mergeStoredSettings(DEFAULTS, parsed)
      merged.appearance =
        appearanceMutationSeq === loadAppearanceSeq
          ? normalizeAppearancePreference(parsed.appearance)
          : get().appearance
      // Chat display dual default (issue #320): fresh installs get Compact,
      // upgrading installs keep Full with the one-time hint armed. The
      // resolved values persist immediately so neither the fresh choice nor
      // the armed hint can be lost before it is seen.
      const resolved = resolveChatDisplay(parsed)
      merged.chatDisplayMode = resolved.chatDisplayMode
      merged.chatDisplayHintSeen = resolved.chatDisplayHintSeen
      set({ ...merged, loaded: true })
      if (appearanceMutationSeq === loadAppearanceSeq) {
        useAppearance.getState().setPreference(merged.appearance)
        applyColorScheme(merged.appearance)
      }
      setAppLocale(merged.locale)
      if (resolved.persistNow) {
        try {
          await persist(merged)
        } catch (persistError) {
          console.warn("Unable to persist migrated settings.", persistError)
        }
      }
      return
    }
    // No stored settings at all: fresh install -> Compact (DEFAULTS),
    // persisted immediately so the choice is stable and visible in Settings.
    if (appearanceMutationSeq === loadAppearanceSeq) {
      useAppearance.getState().setPreference("system")
      applyColorScheme("system")
    }
    set({ loaded: true })
    try {
      await persist(snapshot(get))
    } catch (error) {
      console.warn("Unable to persist initial settings; the app will continue with defaults.", error)
    }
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

  setAppearance: async (rawAppearance) => {
    const appearance = normalizeAppearancePreference(rawAppearance)
    const previous = get().appearance
    const seq = ++appearanceMutationSeq
    set({ appearance })
    useAppearance.getState().setPreference(appearance)
    applyColorScheme(appearance)
    try {
      await persist(snapshot(get))
    } catch (error) {
      if (appearanceMutationSeq === seq) {
        set({ appearance: previous })
        useAppearance.getState().setPreference(previous)
        applyColorScheme(previous)
      }
      throw error
    }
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
