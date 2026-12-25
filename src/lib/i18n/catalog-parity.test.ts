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

// Ultra Compact copy (issue #360, AC1/AC11): picker + sequence-row keys in
// all five catalogs, plural suffixes present, a11y order valid per locale,
// and ru/ar composed labels derived from the segment rules (§4.6). The
// plural selection mirrors i18next (Intl.PluralRules suffix + formattedCount
// interpolation, never {{count}}).
const SEQUENCE_COUNT_KEYS = ["steps", "actions", "actionsSoFar", "stepsSoFar", "showMoreSteps", "a11yShowMore"]
const PLURAL_SUFFIXES = ["zero", "one", "two", "few", "many", "other"]

function sequenceRow(catalog: unknown): Record<string, unknown> {
  return (catalog as { chat: { sequenceRow: Record<string, unknown> } }).chat.sequenceRow
}
function pluralText(catalog: unknown, locale: string, key: string, count: number): string {
  const row = sequenceRow(catalog)
  const suffix = new Intl.PluralRules(locale).select(count)
  const template = (row[`${key}_${suffix}`] ?? row[`${key}_other`]) as string
  return template.replace("{{formattedCount}}", new Intl.NumberFormat(locale).format(count))
}
function composedLabel(catalog: unknown, locale: string, steps: number, actions: number, live: boolean): string {
  const row = sequenceRow(catalog)
  const order = row.a11yOrder as string[]
  const segments: Record<string, string> = {
    lead: live ? (row.a11yWorking as string) : "",
    steps: pluralText(catalog, locale, live ? "stepsSoFar" : "steps", steps),
    actions: live ? "" : actions === 0 ? (row.noActions as string) : pluralText(catalog, locale, "actions", actions),
    state: row.a11yCollapsed as string,
  }
  return order.map((segment) => segments[segment]).filter(Boolean).join(row.a11yJoin as string)
}

test("AC1 #360: ultra picker and sequence-row copy present in all five catalogs", () => {
  for (const catalog of [en, ru, zhHans, ja, ar]) {
    const modes = (catalog as { settings: { chat: { display: { modes: Record<string, { label: string }> } } } })
      .settings.chat.display.modes
    assert.ok(modes.ultra.label.length > 0)
    const row = sequenceRow(catalog)
    for (const key of SEQUENCE_COUNT_KEYS) {
      for (const suffix of PLURAL_SUFFIXES) {
        const template = row[`${key}_${suffix}`]
        assert.equal(typeof template, "string", `${key}_${suffix}`)
        assert.ok(!(template as string).includes("{{count}}"), `${key}_${suffix} must not interpolate count`)
      }
    }
    const order = row.a11yOrder as string[]
    assert.deepEqual([...order].sort(), ["actions", "lead", "state", "steps"])
  }
  assert.equal(en.settings.chat.display.modes.ultra.label, "Ultra Compact")
  assert.equal(
    en.settings.chat.display.modes.ultra.description,
    "Your messages and answers; empty steps in one row",
  )
})

test("AC1/AC11 #360: ru/ar plural forms and composed accessibility labels", () => {
  assert.equal(composedLabel(ru, "ru", 2, 1, false), "2 шага, 1 действие, свёрнуто")
  assert.equal(composedLabel(ru, "ru", 5, 5, false), "5 шагов, 5 действий, свёрнуто")
  assert.equal(pluralText(ru, "ru", "showMoreSteps", 1), "Показать ещё шаги (остался ещё 1 шаг)")
  assert.equal(pluralText(ru, "ru", "showMoreSteps", 2), "Показать ещё шаги (осталось ещё 2 шага)")
  assert.equal(pluralText(ru, "ru", "showMoreSteps", 5), "Показать ещё шаги (осталось ещё 5 шагов)")
  const arTwo = new Intl.NumberFormat("ar").format(2)
  assert.equal(composedLabel(ar, "ar", 2, 0, true), `جارٍ العمل، ${arTwo} خطوتان حتى الآن، مطوي`)
  // Arabic visible live copy at 2 steps / 0 actions (§4.3 actionsSoFar).
  assert.equal(pluralText(ar, "ar", "actionsSoFar", 0), `${new Intl.NumberFormat("ar").format(0)} إجراء حتى الآن`)
})
