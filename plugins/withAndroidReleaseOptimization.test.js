const assert = require("node:assert/strict")
const test = require("node:test")
const {
  setProperties,
  optimizeProguardFile,
  addSentryClasspath,
  addSentryBlock,
  ensureKeepRules,
} = require("./withAndroidReleaseOptimization")

test("sets minify and shrink-resources properties", () => {
  assert.deepEqual(setProperties([]), [
    { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "true" },
    { type: "property", key: "android.enableShrinkResourcesInReleaseBuilds", value: "true" },
    { type: "property", key: "org.gradle.jvmargs", value: "-Xmx4096m -XX:MaxMetaspaceSize=1024m" },
  ])
})

test("replaces false values instead of duplicating, idempotent", () => {
  const once = setProperties([
    { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "false" },
    { type: "comment", value: "# build settings" },
  ])
  assert.equal(
    once.filter((p) => p.key === "android.enableMinifyInReleaseBuilds").length,
    1,
  )
  assert.deepEqual(setProperties(once), once)
})

test("switches to the optimizing proguard defaults once", () => {
  const input = 'proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"'
  const once = optimizeProguardFile(input)
  assert.match(once, /proguard-android-optimize\.txt/)
  assert.equal(optimizeProguardFile(once), once)
})

test("throws when the proguard anchor is gone", () => {
  assert.throws(() => optimizeProguardFile("android {}"), /proguard-android\.txt anchor/)
})

test("adds the Sentry classpath once, throws without anchor", () => {
  const input = "    classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')\n"
  const once = addSentryClasspath(input)
  assert.match(once, /io\.sentry:sentry-android-gradle-plugin:5\.9\.0/)
  assert.equal(addSentryClasspath(once), once)
  assert.throws(() => addSentryClasspath("buildscript {}"), /kotlin classpath anchor/)
})

test("adds the sentry block after sentry.gradle once, throws without anchor", () => {
  const input = 'apply from: new File("x", "sentry.gradle")\n\nandroid {\n}\n'
  const once = addSentryBlock(input)
  assert.match(once, /apply plugin: "io\.sentry\.android\.gradle"/)
  assert.match(once, /tracingInstrumentation \{ enabled = false \}/)
  assert.match(once, /autoUploadProguardMapping = shouldSentryAutoUpload\(\)/)
  assert.ok(once.indexOf("sentry.gradle") < once.indexOf("io.sentry.android.gradle"))
  assert.equal(addSentryBlock(once), once)
  assert.throws(() => addSentryBlock("android {}"), /sentry\.gradle apply anchor/)
})

test("keep rules appended once, created when file is empty", () => {
  const once = ensureKeepRules("")
  assert.match(once, /-keep class com\.swmansion\.reanimated\.\*\*/)
  assert.match(once, /-keep class expo\.modules\.securestore\.\*\*/)
  assert.equal(ensureKeepRules(once), once)
  const partial = ensureKeepRules("-keep class com.swmansion.reanimated.** { *; }\n")
  assert.match(partial, /turbomodule/)
  assert.equal(partial.match(/reanimated/g).length, 1)
})
