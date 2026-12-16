// Guards against locale drift: en.json, ru.json, zh-Hans.json, ja.json and ar.json must expose
// exactly the same set of translation keys, or i18next silently falls back to
// the key path (en) / nothing sensible (missing copy) at runtime. Run with
// plain `node --test` — no i18next/expo-localization imports needed, same
// as locale-resolve.test.ts.
import { test } from "node:test"
import assert from "node:assert/strict"
import en from "./en.json" with { type: "json" }
import ru from "./ru.json" with { type: "json" }
import zhHans from "./zh-Hans.json" with { type: "json" }
import ja from "./ja.json" with { type: "json" }
import ar from "./ar.json" with { type: "json" }

// Flattens a nested translation object into dotted leaf-key paths, e.g.
// { settings: { language: { label: "..." } } } -> ["settings.language.label"]
function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (typeof obj !== "object" || obj === null) return [prefix]
  const keys: string[] = []
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof value === "object" && value !== null) {
      keys.push(...flattenKeys(value, path))
    } else {
      keys.push(path)
    }
  }
  return keys
}

test("en.json, ru.json, zh-Hans.json, ja.json and ar.json expose identical translation keys", () => {
  const enKeys = new Set(flattenKeys(en))
  const ruKeys = new Set(flattenKeys(ru))
  const zhKeys = new Set(flattenKeys(zhHans))
  const jaKeys = new Set(flattenKeys(ja))
  const arKeys = new Set(flattenKeys(ar))

  const missingFromRu = [...enKeys].filter((k) => !ruKeys.has(k)).sort()
  const missingFromEnRu = [...ruKeys].filter((k) => !enKeys.has(k)).sort()
  const missingFromZh = [...enKeys].filter((k) => !zhKeys.has(k)).sort()
  const missingFromEn = [...zhKeys].filter((k) => !enKeys.has(k)).sort()
  const missingFromJa = [...enKeys].filter((k) => !jaKeys.has(k)).sort()
  const missingFromEnJa = [...jaKeys].filter((k) => !enKeys.has(k)).sort()
  const missingFromAr = [...enKeys].filter((k) => !arKeys.has(k)).sort()
  const missingFromEnAr = [...arKeys].filter((k) => !enKeys.has(k)).sort()

  assert.deepEqual(missingFromRu, [], `keys present in en.json but missing from ru.json: ${missingFromRu.join(", ")}`)
  assert.deepEqual(missingFromEnRu, [], `keys present in ru.json but missing from en.json: ${missingFromEnRu.join(", ")}`)
  assert.deepEqual(missingFromZh, [], `keys present in en.json but missing from zh-Hans.json: ${missingFromZh.join(", ")}`)
  assert.deepEqual(missingFromEn, [], `keys present in zh-Hans.json but missing from en.json: ${missingFromEn.join(", ")}`)
  assert.deepEqual(missingFromJa, [], `keys present in en.json but missing from ja.json: ${missingFromJa.join(", ")}`)
  assert.deepEqual(missingFromEnJa, [], `keys present in ja.json but missing from en.json: ${missingFromEnJa.join(", ")}`)
  assert.deepEqual(missingFromAr, [], `keys present in en.json but missing from ar.json: ${missingFromAr.join(", ")}`)
  assert.deepEqual(missingFromEnAr, [], `keys present in ar.json but missing from en.json: ${missingFromEnAr.join(", ")}`)
})

test("no translation value is an empty string", () => {
  for (const [name, catalog] of [["en", en], ["ru", ru], ["zh-Hans", zhHans], ["ja", ja], ["ar", ar]] as const) {
    const keys = flattenKeys(catalog)
    for (const key of keys) {
      const value = key.split(".").reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], catalog)
      assert.notEqual(value, "", `${name}.json: "${key}" is an empty string`)
    }
  }
})
