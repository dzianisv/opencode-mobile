import { useColorScheme } from "react-native"
import { getThemePalette, resolveThemeMode } from "../lib/appearance"
import { useSettings } from "../stores/settings"

export function useAppTheme() {
  const preference = useSettings((state) => state.appearance)
  const systemColorScheme = useColorScheme()
  const mode = resolveThemeMode(preference, systemColorScheme)
  const colors = getThemePalette(mode)

  return {
    preference,
    mode,
    colors,
    isDark: mode !== "light",
    isAmoled: mode === "amoled",
    backgroundColor: colors.background,
  }
}
