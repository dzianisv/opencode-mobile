export type AppearancePreference = "system" | "light" | "dark" | "amoled"

export type ThemeMode = "light" | "dark" | "amoled"
export type SystemColorScheme = "light" | "dark" | null | undefined

export interface ThemePalette {
  background: string
  surface: string
  elevated: string
  border: string
  text: string
  secondaryText: string
  mutedText: string
  icon: string
}

const palettes: Record<ThemeMode, ThemePalette> = {
  light: {
    background: "#ffffff",
    surface: "#ffffff",
    elevated: "#f5f5f5",
    border: "#e5e5e5",
    text: "#0a0a0a",
    secondaryText: "#666666",
    mutedText: "#999999",
    icon: "#0a0a0a",
  },
  dark: {
    background: "#111111",
    surface: "#1a1a1a",
    elevated: "#222222",
    border: "#2a2a2a",
    text: "#ffffff",
    secondaryText: "#aaaaaa",
    mutedText: "#888888",
    icon: "#ffffff",
  },
  amoled: {
    background: "#000000",
    surface: "#000000",
    elevated: "#0a0a0a",
    border: "#1a1a1a",
    text: "#ffffff",
    secondaryText: "#aaaaaa",
    mutedText: "#888888",
    icon: "#ffffff",
  },
}

export function normalizeAppearancePreference(value: unknown): AppearancePreference {
  return value === "system" || value === "light" || value === "dark" || value === "amoled"
    ? value
    : "system"
}

export function resolveThemeMode(
  preference: AppearancePreference,
  systemColorScheme: SystemColorScheme,
): ThemeMode {
  const normalized = normalizeAppearancePreference(preference)
  if (normalized !== "system") return normalized
  return systemColorScheme === "dark" ? "dark" : "light"
}

export function getThemePalette(mode: ThemeMode): ThemePalette {
  return palettes[mode]
}
