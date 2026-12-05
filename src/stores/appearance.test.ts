import assert from "node:assert/strict"
import { test } from "node:test"
import { useAppearance } from "./appearance.ts"

test("appearance preference store updates independently of native settings storage", () => {
  const original = useAppearance.getState().preference

  try {
    useAppearance.getState().setPreference("amoled")
    assert.equal(useAppearance.getState().preference, "amoled")

    useAppearance.getState().setPreference("dark")
    assert.equal(useAppearance.getState().preference, "dark")

    useAppearance.getState().setPreference("system")
    assert.equal(useAppearance.getState().preference, "system")
  } finally {
    useAppearance.getState().setPreference(original)
  }
})
