# Appearance themes

Settings > Appearance offers four modes, persisted in SecureStore
(`appearance` field of the `opencode_settings` JSON in `src/stores/settings.ts`):

- **System** — follows the OS color scheme.
- **Light** — light surfaces (`#ffffff` background).
- **Dark** — `#111111` background, raised dark surfaces.
- **AMOLED** — true `#000000` background, `#0a0a0a` elevated surfaces,
  `#1a1a1a` separators.

One resolver (`src/lib/appearance.ts`) maps preference + OS scheme to the
palette; screens read it via `useAppTheme()` (`src/hooks/useAppTheme.ts`).
Invalid stored values fall back to System. Startup waits for settings
hydration before first render so a saved preference never flashes the
device theme. `Appearance.setColorScheme` keeps native/un-migrated
surfaces aligned (`system` stays `null`).
