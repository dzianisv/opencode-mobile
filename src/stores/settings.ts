import { create } from "zustand"
import type { AppearancePreference } from "../lib/appearance"
import { Appearance } from "react-native"
import * as SecureStore from "expo-secure-store"
import { type Category, defaultPreferences } from "../lib/notifications"
import { clampPageSize, mergeStoredSettings } from "../lib/settings-merge"
import { setAppLocale } from "../lib/i18n/config"
import type { LocalePreference } from "../lib/i18n/locale-resolve"
import { useAppearance } from "./appearance"

const SETTINGS_KEY = "opencode_settings"

interface Settings {
  appearance: AppearancePreference
  pageSize: number
  notifications: Record<Category, boolean>
  locale: LocalePreference
}

const DEFAULTS: Settings = {
  appearance: "system",
  pageSize: 25,
  notifications: { ...defaultPreferences },
  locale: "system",
}

interface SettingsState extends Settings {
  loaded: boolean
  load: () => Promise<void>
  setAppearance: (appearance: AppearancePreference) => Promise<void>
  setPageSize: (size: number) => Promise<void>
  setNotification: (category: Category, enabled: boolean) => Promise<void>
  setLocale: (locale: LocalePreference) => Promise<void>
}

function applyColorScheme(appearance: AppearancePreference) {
  Appearance.setColorScheme(appearance === "system" ? null : appearance === "light" ? "light" : "dark")
}

function snapshot(get: () => SettingsState): Settings {
  return { appearance: get().appearance, pageSize: get().pageSize, notifications: get().notifications, locale: get().locale }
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
      set({ ...merged, loaded: true })
      useAppearance.getState().setPreference(merged.appearance)
      applyColorScheme(merged.appearance)
      setAppLocale(merged.locale)
      return
    }
    useAppearance.getState().setPreference("system")
    applyColorScheme("system")
    set({ loaded: true })
  },

  setAppearance: async (appearance) => {
    const previous = get().appearance
    set({ appearance })
    useAppearance.getState().setPreference(appearance)
    applyColorScheme(appearance)
    try {
      await persist(snapshot(get))
    } catch (error) {
      set({ appearance: previous })
      useAppearance.getState().setPreference(previous)
      applyColorScheme(previous)
      throw error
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
}))
