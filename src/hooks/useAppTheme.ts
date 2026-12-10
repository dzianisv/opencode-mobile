import { useColorScheme } from "react-native"
import { getThemePalette, resolveThemeMode } from "../lib/appearance"
import { useAppearance } from "../stores/appearance"

export function useAppTheme() {
  const preference = useAppearance((state) => state.preference)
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
