# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# R8 keep rules (#330, docs/android-release-optimization.md).
# Consumer rules shipped by Expo/RN/Sentry cover their reflection entry
# points; only proven keeps live here. No blanket keeps.
# react-native-reanimated
-keep class com.swmansion.reanimated.** { *; }
-keep class com.facebook.react.turbomodule.** { *; }

# Add any project specific keep options here:

# Expo modules: R8 full mode removed
# expo.modules.core.ModuleRegistryProvider (mapping file) and
# SecureStore.getItemAsync throws under R8, so the telemetry-consent
# modal never shows (activation E2E 51391890400/51397546513/
# 51403806347; per-module keeps did not fix it).
# Design: docs/android-release-optimization.md
-keep class expo.modules.** { *; }
