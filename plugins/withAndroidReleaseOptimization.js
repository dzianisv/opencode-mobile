// Enables R8 minify + resource shrinking + optimization in Android
// release builds (#330, Play DEX-obfuscation compliance, deadline
// 2027-02-01). Design: docs/android-release-optimization.md.
//
// Why a config plugin AND a committed mirror: build/Play/E2E jobs run
// `npx expo prebuild`, which re-applies app.json + plugins over android/;
// the build-fdroid job (and F-Droid's recipe) does NOT prebuild and
// patches the committed android/ tree. Either side alone silently
// diverges, so this plugin writes exactly what is also committed in
// android/gradle.properties, android/build.gradle,
// android/app/build.gradle and android/app/proguard-rules.pro.

const PROPERTIES = {
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
  // R8 on this app OOM-killed the Gradle daemon at the template default
  // (-Xmx2048m, MaxMetaspaceSize=512m) in the build-fdroid job
  // (run 51386761750); the main build survived but with no headroom.
  "org.gradle.jvmargs": "-Xmx4096m -XX:MaxMetaspaceSize=1024m",
}

// 5.9.0 is the version @sentry/react-native 6.22.0 exports as
// sentryAndroidGradlePluginVersion (7.22.6 is the bundled sentry-android
// SDK, not a Gradle-plugin version). The plugin generates the ProGuard
// UUID, embeds it in the app, and uploads mapping.txt associated with
// that UUID; without it uploaded mappings are orphans and Java/Kotlin
// stacks stay obfuscated.
const SENTRY_GRADLE_PLUGIN_VERSION = "5.9.0"
const SENTRY_CLASSPATH = `classpath("io.sentry:sentry-android-gradle-plugin:${SENTRY_GRADLE_PLUGIN_VERSION}")`

// Markers let the F-Droid strip (build.yml build-fdroid +
// distribution/fdroid-submission/metadata.yml) delete this block with a
// sed range, next to the existing sentry.gradle removal. The fdroid
// flavor ships no Sentry and must carry no per-build ProGuard UUID.
const SENTRY_BLOCK = `// #330 sentry-gradle-plugin start (docs/android-release-optimization.md)
apply plugin: "io.sentry.android.gradle"

sentry {
    autoInstallation { enabled = false }
    includeProguardMapping = true
    autoUploadProguardMapping = shouldSentryAutoUpload()
    tracingInstrumentation { enabled = false }
    uploadNativeSymbols = false
    autoUploadNativeSymbols = false
    includeNativeSources = false
    includeSourceContext = false
    dexguardEnabled = false
    includeDependenciesReport = false
    telemetry = false
}
// #330 sentry-gradle-plugin end
`

// Consumer rules from Expo/RN/Sentry cover most reflection entry points;
// these are the proven keeps already in the committed file. No blanket
// keeps: they would defeat the obfuscation metric this exists to fix.
const KEEP_RULES = `# react-native-reanimated
-keep class com.swmansion.reanimated.** { *; }
-keep class com.facebook.react.turbomodule.** { *; }
# expo-secure-store ships no consumer rules; without this keep,
# SecureStore.getItemAsync throws under R8 and the telemetry-consent
# modal never shows (activation E2E runs 51391890400/51397546513).
# expo-notifications ships this rule in its android/proguard-rules.pro
# but never wires it as consumerProguardFiles. local-authentication
# (biometric gate, same reflection surface, no consumer rules) kept
# with them; all three are design \u00a72 reflection-smoke paths.
-keep class expo.modules.securestore.** { *; }
-keep class expo.modules.notifications.** { *; }
-keep class expo.modules.localauthentication.** { *; }
`

function setProperties(properties) {
  const kept = properties.filter(
    (property) => !(property.type === "property" && property.key in PROPERTIES),
  )
  const added = Object.entries(PROPERTIES).map(([key, value]) => ({
    type: "property",
    key,
    value,
  }))
  return [...kept, ...added]
}

function optimizeProguardFile(contents) {
  if (contents.includes('getDefaultProguardFile("proguard-android-optimize.txt")')) {
    return contents
  }
  if (!contents.includes('getDefaultProguardFile("proguard-android.txt")')) {
    throw new Error(
      "Unsupported app build.gradle template: no proguard-android.txt anchor (#330)",
    )
  }
  return contents.replace(
    'getDefaultProguardFile("proguard-android.txt")',
    'getDefaultProguardFile("proguard-android-optimize.txt")',
  )
}

function addSentryClasspath(contents) {
  if (contents.includes("io.sentry:sentry-android-gradle-plugin")) return contents
  const anchor = "classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')"
  if (!contents.includes(anchor)) {
    throw new Error("Unsupported root build.gradle template: no kotlin classpath anchor (#330)")
  }
  return contents.replace(anchor, `${anchor}\n    ${SENTRY_CLASSPATH} // #330`)
}

function addSentryBlock(contents) {
  if (contents.includes("#330 sentry-gradle-plugin start")) return contents
  const anchor = contents.match(/^apply from: .*sentry\.gradle.*$/m)
  if (!anchor) {
    throw new Error("Unsupported app build.gradle template: no sentry.gradle apply anchor (#330)")
  }
  return contents.replace(anchor[0], `${anchor[0]}\n\n${SENTRY_BLOCK}`)
}

function ensureKeepRules(contents) {
  const missing = KEEP_RULES.split("\n").filter(
    (line) => line.startsWith("-keep") && !contents.includes(line),
  )
  if (missing.length === 0) return contents
  const base = contents.endsWith("\n") || contents === "" ? contents : `${contents}\n`
  return `${base}\n# #330 keep rules (docs/android-release-optimization.md)\n${missing.join("\n")}\n`
}

module.exports = (config) => {
  const {
    withGradleProperties,
    withProjectBuildGradle,
    withAppBuildGradle,
    withDangerousMod,
  } = require("@expo/config-plugins")
  const fs = require("fs")
  const path = require("path")

  config = withGradleProperties(config, (config) => {
    config.modResults = setProperties(config.modResults)
    return config
  })
  config = withProjectBuildGradle(config, (config) => {
    config.modResults.contents = addSentryClasspath(config.modResults.contents)
    return config
  })
  config = withAppBuildGradle(config, (config) => {
    config.modResults.contents = addSentryBlock(
      optimizeProguardFile(config.modResults.contents),
    )
    return config
  })
  config = withDangerousMod(config, [
    "android",
    async (config) => {
      const file = path.join(
        config.modRequest.projectRoot,
        "android",
        "app",
        "proguard-rules.pro",
      )
      const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
      fs.writeFileSync(file, ensureKeepRules(current))
      return config
    },
  ])
  return config
}

module.exports.PROPERTIES = PROPERTIES
module.exports.SENTRY_GRADLE_PLUGIN_VERSION = SENTRY_GRADLE_PLUGIN_VERSION
module.exports.SENTRY_BLOCK = SENTRY_BLOCK
module.exports.setProperties = setProperties
module.exports.optimizeProguardFile = optimizeProguardFile
module.exports.addSentryClasspath = addSentryClasspath
module.exports.addSentryBlock = addSentryBlock
module.exports.ensureKeepRules = ensureKeepRules
