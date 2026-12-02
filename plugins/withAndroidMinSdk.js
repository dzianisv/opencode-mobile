// Pins the Android minimum SDK so older devices stay supported (#323).
//
// Android 11 (API 30) and Android 12 (API 31) must keep working: the app has no
// dependency that needs anything newer, and Expo SDK 54 defaults to API 24
// already. The default moves with Expo upgrades, so set it explicitly.
//
// `android.minSdkVersion` in Gradle properties is what Expo maps into the
// `expoLibs` version catalog that `expo-root-project` reads for
// `ext.minSdkVersion` (expo-modules-autolinking
// `ExpoAutolinkingSettingsExtension`). This is the same knob
// `expo-build-properties` writes, without adding a dependency.
const MIN_SDK = 24
const KEY = "android.minSdkVersion"

function setMinSdk(properties) {
  const kept = properties.filter((property) => !(property.type === "property" && property.key === KEY))
  return [...kept, { type: "property", key: KEY, value: String(MIN_SDK) }]
}

module.exports = (config) => {
  const { withGradleProperties } = require("@expo/config-plugins")
  return withGradleProperties(config, (config) => {
    config.modResults = setMinSdk(config.modResults)
    return config
  })
}

module.exports.MIN_SDK = MIN_SDK
module.exports.KEY = KEY
module.exports.setMinSdk = setMinSdk
