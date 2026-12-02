const assert = require("node:assert/strict")
const test = require("node:test")
const { MIN_SDK, KEY, setMinSdk } = require("./withAndroidMinSdk")

test("pins android.minSdkVersion to API 24", () => {
  assert.equal(MIN_SDK, 24)
  assert.deepEqual(setMinSdk([]), [{ type: "property", key: KEY, value: "24" }])
})

test("replaces a higher minimum instead of duplicating it", () => {
  const result = setMinSdk([
    { type: "property", key: "android.useAndroidX", value: "true" },
    { type: "property", key: KEY, value: "33" },
  ])
  assert.deepEqual(result, [
    { type: "property", key: "android.useAndroidX", value: "true" },
    { type: "property", key: KEY, value: "24" },
  ])
})

test("running twice changes nothing", () => {
  const once = setMinSdk([{ type: "comment", value: "# build settings" }])
  assert.deepEqual(setMinSdk(once), once)
})
