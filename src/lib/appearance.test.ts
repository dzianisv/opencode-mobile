import assert from "node:assert/strict"
import { test } from "node:test"
import { getThemePalette, normalizeAppearancePreference, resolveThemeMode } from "./appearance.ts"

test("system appearance follows the device color scheme", () => {
  assert.equal(resolveThemeMode("system", "light"), "light")
  assert.equal(resolveThemeMode("system", "dark"), "dark")
  assert.equal(resolveThemeMode("system", null), "light")
})

test("explicit appearance choices do not depend on the device scheme", () => {
  assert.equal(resolveThemeMode("light", "dark"), "light")
  assert.equal(resolveThemeMode("dark", "light"), "dark")
  assert.equal(resolveThemeMode("amoled", "light"), "amoled")
})

test("dark and AMOLED backgrounds remain distinct and exact", () => {
  assert.equal(getThemePalette("dark").background, "#111111")
  assert.equal(getThemePalette("amoled").background, "#000000")
})

test("AMOLED uses black surfaces with a subtle border", () => {
  const palette = getThemePalette("amoled")
  assert.equal(palette.surface, "#000000")
  assert.equal(palette.elevated, "#0a0a0a")
  assert.equal(palette.border, "#1a1a1a")
})

test("invalid stored appearance preferences safely fall back to System", () => {
  assert.equal(normalizeAppearancePreference("unknown"), "system")
  assert.equal(normalizeAppearancePreference(null), "system")
  assert.equal(normalizeAppearancePreference(undefined), "system")
  assert.equal(normalizeAppearancePreference("amoled"), "amoled")
})
