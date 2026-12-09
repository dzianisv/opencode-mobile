import assert from "node:assert/strict"
import { test } from "node:test"
import { formatMessageTimestamp } from "./message-timestamp.ts"
import { resolveLocale } from "./i18n/locale-resolve.ts"

test("formats message timestamps with date and time in the requested locale", () => {
  const timestamp = Date.UTC(2026, 10, 8, 20, 5)
  const expected = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(timestamp),
  )

  assert.equal(formatMessageTimestamp(timestamp, "en-US"), expected)
  assert.notEqual(formatMessageTimestamp(timestamp, "ru"), formatMessageTimestamp(timestamp, "zh-Hans"))
})

// The session screen formats timestamps with the resolved app locale
// (resolveLocale(preference, deviceTags)), so under the "system" preference
// timestamps must match the UI catalog locale, not the raw device locale.
test("system preference formats timestamps in the resolved app locale", () => {
  const timestamp = Date.UTC(2026, 10, 8, 20, 5)

  // Unsupported device tag: UI falls back to English, timestamps must too —
  // not French (the device default Intl would pick for undefined).
  const unsupported = formatMessageTimestamp(timestamp, resolveLocale("system", ["fr-FR"]))
  assert.equal(unsupported, formatMessageTimestamp(timestamp, "en"))
  assert.notEqual(unsupported, formatMessageTimestamp(timestamp, "fr-FR"))

  // Regional variant of a supported language: UI renders zh-Hans,
  // timestamps must format as zh-Hans, not the raw zh-TW device tag.
  assert.equal(resolveLocale("system", ["zh-TW"]), "zh-Hans")
  const regional = formatMessageTimestamp(timestamp, resolveLocale("system", ["zh-TW"]))
  assert.equal(regional, formatMessageTimestamp(timestamp, "zh-Hans"))
  assert.notEqual(regional, formatMessageTimestamp(timestamp, "en"))

  // Regional English: UI renders the en catalog, timestamps use en
  // formatting rather than the en-GB device variant.
  const british = formatMessageTimestamp(timestamp, resolveLocale("system", ["en-GB"]))
  assert.equal(british, formatMessageTimestamp(timestamp, "en"))
  assert.notEqual(british, formatMessageTimestamp(timestamp, "en-GB"))
})

test("does not render missing or invalid message timestamps", () => {
  assert.equal(formatMessageTimestamp(0), undefined)
  assert.equal(formatMessageTimestamp(Number.NaN), undefined)
  assert.equal(formatMessageTimestamp(Number.POSITIVE_INFINITY), undefined)
})
