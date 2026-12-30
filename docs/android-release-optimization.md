# Android release optimization (R8) — design for #330

Status: Stage 2 design PASS (PR #374 comment 8000772106, head 570952a); implementation in PR #374.
Issue: #330 (Play compliance, working deadline 2027-02-01).
Audit of record: #330 comment 7778301852 (2026-12-16, main `5bb69b7`).
Current-state re-verified 2026-12-23 at main `9925966` (v0.4.36): every
file/line claim below was read at that SHA.

## Problem

Play flags DEX obfuscation at 1% (v0.4.25/v0.4.27). From 2027-02-15 Play's
technical-quality rule requires ≥25% each of DEX shrinking, optimization and
obfuscation for apps whose DEX exceeds 10 MB; ours is ~24.2 MB uncompressed
(audit measurement, v0.4.33: classes.dex 9.67 MB + classes2 9.47 MB +
classes3 5.09 MB). 16 KB page-size alignment already passes (audit: all 44
64-bit `.so` in v0.4.25 and v0.4.33 have PT_LOAD align `0x4000`; the named
`libopencode_webview_host.so` does not exist in this app) — that half needs
only a regression guard, not a rebuild.

Root cause (verified at `9925966`): R8 never runs in release.

- `android/app/build.gradle` reads `android.enableMinifyInReleaseBuilds`
  (default `false`) and `android.enableShrinkResourcesInReleaseBuilds`
  (default `false`); neither property exists in `android/gradle.properties`.
- The release build type uses `getDefaultProguardFile("proguard-android.txt")`,
  the non-optimizing default (contains `-dontoptimize`), so minify alone
  would still leave optimization ≈ 0.
- `android/app/proguard-rules.pro` has two keep rules (reanimated,
  turbomodule) that currently apply to nothing.

## Goal / acceptance

1. Release builds (Play AAB, GitHub APK, F-Droid APK) run R8 with
   minify + shrink-resources + optimize on.
2. CI proves it on every PR: mapping file exists and is non-trivial, DEX
   total shrank materially vs the ~24.2 MB baseline, every 64-bit `.so`
   is 16 KB aligned. A silent revert (prebuild regeneration, property
   dropped, dependency shipping an unaligned `.so`) fails CI.
3. The R8 build runs: PR `build` job green (assembleRelease) **and**
   activation E2E green on the PR branch (dispatched — see §Proof).
4. Sentry receives the ProGuard mapping for releases, verified, so
   Java/Kotlin stacks deobfuscate.
5. Package `cc.agentlabs.opencode` unchanged everywhere. No release tag
   from this task; shipping is the next regular release + staged rollout,
   then Play Console bundle-explorer percentages recorded on #330 before
   it closes (verification-gated; PR uses "Related to #330", never a
   closing keyword).

Non-goals: native-code changes, dependency upgrades, Hermes/JS changes,
Play Console notice attribution (residual on #330), shrinking below any
specific size beyond the guard threshold.

## Design

### 1. Config plugin + committed mirror (both directions bite)

Build/Play/activation jobs run `npx expo prebuild`
(`build.yml` "Expo prebuild", `publish-play-store.yml`,
`activation-e2e.yml`) without `--clean`, which re-applies `app.json` +
config plugins over the committed `android/` tree. A committed-only edit
that a plugin does not also make is therefore not guaranteed to survive
prebuild (and a plugin-only edit never reaches the no-prebuild path
below); neither direction may be relied on alone. Conversely the
`build-fdroid` job deliberately does **not** run prebuild — it patches the
committed `android/` tree, mirroring the F-Droid recipe — so a plugin-only
change leaves the F-Droid flavor unoptimized and divergent. This is exactly
how minSdk is mirrored today (#323). Therefore both:

- New `plugins/withAndroidReleaseOptimization.js`, modeled on
  `plugins/withAndroidMinSdk.js`, registered in `app.json` `expo.plugins`:
  - `withGradleProperties`: set `android.enableMinifyInReleaseBuilds=true`,
    `android.enableShrinkResourcesInReleaseBuilds=true`, and
    `org.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1024m` (R8
    OOM-killed the Gradle daemon at the template default in
    build-fdroid, run 51386761750) (replace, never duplicate; idempotent).
  - `withAppBuildGradle`: rewrite
    `getDefaultProguardFile("proguard-android.txt")` →
    `getDefaultProguardFile("proguard-android-optimize.txt")`. Fail loudly
    (throw) if neither string is present, so an Expo template change
    cannot silently drop optimization.
  - `withDangerousMod` (android): ensure the keep rules of §2 exist in
    `android/app/proguard-rules.pro` (append-if-absent per rule block,
    idempotent; create the file with the rules if prebuild left none,
    never throw on absence), because prebuild may rewrite that file.
  - Sentry Android Gradle plugin wiring (§4): `withProjectBuildGradle`
    adds the pinned `io.sentry:sentry-android-gradle-plugin` classpath;
    `withAppBuildGradle` applies `io.sentry.android.gradle` after the
    existing `sentry.gradle` line and adds the `sentry {}` block of §4.
    Both anchors throw if missing (same loud-failure rule as the
    proguard anchor).
  - Pure helper functions exported for tests, same shape as
    `withAndroidMinSdk` (`setMinSdk` pattern).
- New `plugins/withAndroidReleaseOptimization.test.js` (`npm test` already
  runs `plugins/*.test.js`): properties set/replaced/idempotent; gradle
  rewrite applied once, already-optimized input unchanged, missing anchor
  throws; keep-rule append idempotent.
- Committed mirror: both properties added to `android/gradle.properties`
  (with a comment naming the plugin, mirroring the minSdk comment);
  `android/app/build.gradle` committed copy switched to
  `proguard-android-optimize.txt` and carrying the §4 Sentry plugin
  apply + `sentry {}` block; `android/build.gradle` committed copy
  carrying the Sentry plugin classpath; `android/app/proguard-rules.pro`
  committed copy carries the §2 rules. The F-Droid strip (§5) removes
  the Sentry wiring from the committed tree, exactly as it already
  removes the `sentry.gradle` line.

### 2. Keep rules: consumer rules first, proven keeps only

Expo SDK 54 / RN 0.81 / Sentry / reanimated ship consumer ProGuard rules;
R8 full mode is the AGP default for this toolchain. Blanket keeps
(`-keep class **`) are banned — they would defeat the obfuscation metric
this task exists to fix. Rules added only for proven reflection entry
points, each with a one-line why-comment:

- Keep existing: `com.swmansion.reanimated.**`, `com.facebook.react.turbomodule.**`.
- Candidates to verify against the actual dependency set at implementation
  time (package.json at `9925966`: expo-notifications, expo-secure-store,
  expo-local-authentication, expo-image-picker, expo-speech-recognition,
  expo-store-review, @sentry/react-native ~6.22, react-native-worklets,
  gesture-handler, screens, svg, async-storage, posthog-react-native):
  check each library's shipped consumer rules in `node_modules` first;
  add a keep only where (a) no consumer rule covers a reflection/JNI entry
  point the app actually uses, or (b) the R8 build / E2E / smoke proves a
  break. Every added rule is justified in the PR by (a) or (b) evidence.
- Resource shrinking risk: resources looked up by name at runtime
  (notification icon/sounds from `app.json`, splash, adaptive icon) —
  manifest-referenced resources are kept by AAPT/R8 automatically; any
  `getIdentifier`-style lookup found by grep gets a `res/raw/keep.xml`
  entry or a documented no-op.

### 3. CI guards

New `scripts/check-release-optimization.py` (python3 stdlib only, same
spirit as the existing RECORD_AUDIO APK assertion in `build.yml`):

- Input: APK or AAB path (+ optional mapping.txt path).
- ELF alignment: for every `lib/arm64-v8a/*.so` and `lib/x86_64/*.so`
  (AAB: `base/lib/...`), parse ELF program headers; fail if any PT_LOAD
  `p_align < 0x4000`. For APKs also fail if a stored (uncompressed)
  64-bit `.so` zip entry's data offset is not 16 KB aligned. Print
  per-library result. Zero 64-bit libraries found = fail (guard must
  not pass vacuously).
- DEX size: sum uncompressed `classes*.dex` sizes (APK root; AAB:
  `base/dex/`); zero DEX entries = fail. Fail if total
  > 18 MB (≈75% of the 24.2 MB baseline — Play wants ≥25% shrinking;
  if R8 legitimately lands above this, the fix is investigation recorded
  on #330, not silently raising the threshold in the same PR).
  Print the total either way.
- Mapping: when a mapping path is given, fail if missing or < 100 KB
  (a real R8 run on 24 MB of DEX produces a multi-MB mapping; a stub
  means R8 did not run). Print size + renamed-class count.
- Exit non-zero with `::error::`-style lines naming the failing check.

Wiring:

- `build.yml` `build` job: after "Build APK", run the script on
  `app-release.apk` + `android/app/build/outputs/mapping/release/mapping.txt`.
  Upload `mapping.txt` as a workflow artifact (needed for Sentry proof and
  for deobfuscating any crash from that exact build).
- `build.yml` `build-fdroid` job: same guard on `app-release-fdroid.apk`
  (proves the committed mirror works without prebuild).
- `publish-play-store.yml`: after `bundleRelease`, run the script on the
  AAB (the artifact Play actually measures) + mapping; a guard failure
  stops the publish before upload.
- `activation-e2e.yml`: widen PR/push path filters to include
  `plugins/**`, `android/**`, `app.json` so release-path changes always
  get the emulator proof (today its filter would skip this very PR).
  This is a workflow change, so Stage 5.6 post-merge audit applies.

### 4. Sentry mapping upload — UUID association is the whole point

Sentry matches a ProGuard mapping to crash events by a UUID embedded in
the app (`io.sentry.proguard-uuid` meta-data / `sentry-debug-meta.properties`);
uploading `mapping.txt` without that UUID creates an orphan file and
stacks stay obfuscated while looking "uploaded" (Stage 2 review FAIL,
PR #374 comment 8000465947). Verified at `9925966`: no
`io.sentry.android.gradle`, no proguard UUID, no Sentry classpath —
`sentry.gradle` (applied in `android/app/build.gradle`) only creates the
JS bundle/source-map upload task, per `publish-play-store.yml`'s own
comments. So this task adds the official association mechanism, the
Sentry Android Gradle plugin, wired by our config plugin + committed
mirror (§1):

- Pin `io.sentry:sentry-android-gradle-plugin:5.9.0` — the version
  `@sentry/react-native` 6.22.0's Expo plugin exports as
  `sentryAndroidGradlePluginVersion` (verified in the 6.22.0 package;
  NOT 7.22.6, which is the bundled `sentry-android` SDK version and not
  a published Gradle-plugin version). The Expo plugin's
  `experimental_android.enableAndroidGradlePlugin` route is explicitly
  NOT used: its generated block also enables native-symbol upload
  (`uploadNativeSymbols`/`autoUploadNativeSymbols`/`includeNativeSources`),
  duplicating `publish-play-store.yml`'s existing manual debug-files
  upload. Our config plugin writes the exact block below instead.
- Complete `sentry {}` block in `android/app/build.gradle`, after the
  `sentry.gradle` apply line — every default-on feature of plugin 5.9.0
  is decided explicitly, because the defaults would otherwise silently
  add tracing bytecode instrumentation (OkHttp/FileIO/SQLite/Compose
  ASM transform) and a dependencies report to the release build
  (Stage 2 re-review FAIL, PR #374 comment 8000649257). This task
  changes mapping association only:

  ```groovy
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
  ```

  - `autoInstallation { enabled = false }` — mandatory with React
    Native; the RN SDK manages its own `sentry-android` dependency, and
    auto-install would add a second, possibly incompatible copy.
  - `includeProguardMapping = true` generates the UUID (derived from
    the mapping content hash in 5.9.0) and embeds
    `sentry-debug-meta.properties` (`io.sentry.ProguardUuids`) in assets.
  - `autoUploadProguardMapping = shouldSentryAutoUpload()` — the helper
    6.22.0's `sentry.gradle` defines as `project.ext.shouldSentryAutoUpload`
    at apply time, so `SENTRY_DISABLE_AUTO_UPLOAD=true` (fork PRs / no
    token, already wired in `build.yml`) makes the upload a dry-run
    instead of failing the build, while token-present release builds
    upload and fail if the upload fails. The plugin hooks the upload as
    a finalizer of both assemble and bundle tasks.
  - Everything else off, per the block: no bytecode instrumentation, no
    native-symbol upload (the existing manual publish step owns that),
    no source context, no dependencies report, no telemetry.
- Every distributed R8 artifact is a separate build — the Play AAB
  (`publish-play-store.yml` `bundleRelease`) and the GitHub APK
  (`build.yml` `assembleRelease`, incl. tag builds) — but the UUID is
  mapping-content-derived, so identical mapping content yields the
  identical UUID and Sentry dedupes the re-upload (the existing file
  keeps its position; verified 2026-12-29, #330). The Gradle plugin
  uploads each build's mapping during that build, so both are covered
  by construction; no separate sentry-cli upload step is added (a
  manual upload without `--uuid` is exactly the orphan failure above).
  The activation-E2E APK is not distributed and its workflow sets
  `SENTRY_DISABLE_AUTO_UPLOAD=true`, so its upload is a
  dry-run — no coverage claimed for it.
- Verification (not assumption): after `bundleRelease` in
  `publish-play-store.yml` and after `assembleRelease` in `build.yml`,
  `scripts/verify-sentry-proguard.py` extracts the UUID from the built
  artifact's `sentry-debug-meta.properties` and queries the Sentry
  dsyms API filtered by `debug_id=<uuid>` for a proguard file with that
  exact debug id; print the matched id. The filter is load-bearing:
  the unfiltered list is paginated newest-first, and because a deduped
  re-upload keeps its old position, native-symbol uploads push the
  proguard file off page 1 and unfiltered verification fails on an
  associated mapping (2026-12-29, #330). Token absent ⇒ verification
  skipped with a warning naming the UUID that was *not* uploaded. API
  cannot confirm ⇒ reported unverified on #330, never claimed. First
  R8 release: matched UUID recorded on #330.
- F-Droid: the per-build UUID would break reproducible-build comparison,
  so the F-Droid strip (§5) removes the Sentry Gradle plugin wiring
  (classpath, apply, `sentry {}` block) in both `build-fdroid` and
  `distribution/fdroid-submission/metadata.yml`, alongside the existing
  `sentry.gradle` removal. The fdroid flavor ships no Sentry, so it
  needs no UUID; both sides of the comparison strip identically.

### 5. F-Droid reproducibility

`build-fdroid` runs only on `v*` tags and mirrors the F-Droid recipe
(JDK 21 toolchain bump in the recipe vs CI JDK 17; Sentry/Firebase
stripped, so a different keep-rule surface). The strip in both
`build-fdroid` and `distribution/fdroid-submission/metadata.yml` is
extended to remove the §4 Sentry Gradle plugin wiring (classpath,
apply, `sentry {}` block) next to the existing `sentry.gradle` removal,
and the fdroid guard asserts no proguard UUID is present in the fdroid
APK. R8 output must be
reproducible across that delta or the F-Droid from-source comparison
breaks. Proof: dispatch `build.yml` on the PR branch — note the
`build-fdroid` job is tag-gated (`if: startsWith(github.ref,
'refs/tags/v')`), so a branch dispatch does **not** run it. Options, in
order of preference, decided at implementation with evidence:
(a) temporarily widen the job condition to also run on
`workflow_dispatch` (kept permanently — a manual fdroid proof route is
useful and harmless), then dispatch on the PR branch; (b) if R8 output
proves non-deterministic across the JDK delta, scope minify to the
Play/CI path only, record why on #330, and file the F-Droid divergence
as a residual on #330 (not a new issue).

## Proof before merge (all recorded on #330 + PR)

1. `npm test` green locally (plugin tests included); test-count delta
   recorded. No new test files beyond the plugin test mirroring the
   existing minSdk plugin test pattern.
2. PR CI `build` green: assembleRelease with R8, §3 guard output
   (DEX total, mapping size, ELF results) quoted in the PR.
3. Activation E2E green on the PR branch (path-filter widening makes it
   trigger; if it does not, `workflow_dispatch` it — mandatory either way).
4. F-Droid flavor proof per §5.
5. Reflection smoke beyond activation E2E: notifications, secure-store,
   local-authentication paths are not exercised by activation E2E.
   Either emulator/manual smoke of those three on the R8 APK, or
   keep-rule evidence per §2 for each, recorded explicitly. Silence on
   these three = not proven. Sentry UUID verification (§4) output from
   the PR `build` job quoted in the PR (matched debug id, or the
   token-absent warning if that is what CI produced).
6. Independent Stage 4 review PASS naming the head SHA; merge only on
   CI green + PASS. Stage 5.5 docs sync (this doc's status line +
   `docs/playstore.md` release section) and Stage 5.6 audit (workflow
   files touched) after merge.

## Adversarial / failure matrix (release-path lane)

| # | Case | Expected |
|---|------|----------|
| 1 | Prebuild regenerates `android/` (build/Play/E2E jobs) | Plugin re-applies properties, optimize file, keep rules; guard passes |
| 2 | No prebuild (build-fdroid, F-Droid recipe) | Committed mirror carries all three; guard passes on fdroid APK |
| 3 | Expo template renames the proguard anchor | Plugin throws at prebuild; CI red, not silently unoptimized |
| 4 | Property set to `false` by a future edit in one place only | Other path still optimized; guard catches the broken path's artifact (mapping/DEX) |
| 5 | Future dependency ships unaligned 64-bit `.so` | ELF guard fails build + publish |
| 6 | R8 runs but DEX barely shrinks (blanket keeps creep in) | DEX guard fails > 18 MB |
| 7 | Mapping missing/stub (R8 skipped) | Mapping guard fails |
| 8 | Sentry token absent (fork PR) | `shouldSentryAutoUpload()` false: upload skipped with warning; build still green; UUID named as not uploaded; no false "uploaded" claim |
| 9 | Sentry upload fails with token present | Gradle build fails before Play upload / APK publish |
| 9a | Mapping uploaded without UUID association (orphan) | Impossible by construction: Gradle plugin generates UUID + uploads; verification asserts API debug id == UUID extracted from the built artifact |
| 9b | GitHub tag APK is a separate R8 build from Play AAB | Mapping uploaded during `build.yml` assembleRelease (identical mapping ⇒ identical UUID, deduped); verified the same way, filtered by `debug_id` |
| 9c | Per-build UUID leaks into F-Droid flavor | Strip removes Sentry plugin wiring in build-fdroid + metadata.yml; fdroid APK contains no proguard UUID (asserted in §5 proof) |
| 10 | Reflection break only in release (notifications/secure-store/biometrics) | §2 keep evidence or smoke catches pre-merge; staged rollout + Sentry watch post-merge |
| 11 | Resource shrunk that is looked up by name | keep.xml or documented grep evidence; E2E/smoke |
| 12 | Package name drift | `cc.agentlabs.opencode` asserted unchanged in review (app.json + build.gradle diff contains no package change) |
| 13 | Guard passes vacuously (no .so / no dex found) | Script fails on empty sets |
| 14 | AAB layout differs from APK (`base/lib/...`) | Script handles both; publish guard runs on real AAB in CI |
| 15 | F-Droid R8 non-determinism across JDK 17/21 | §5 fallback: scope + residual recorded, not a silent break |

## Rollout / close-out

Merge ≠ close. Next regular release ships it (no tag from this task),
staged rollout, Sentry watch for new obfuscated/unmapped crashes, then
Play Console App bundle explorer: shrinking/optimization/obfuscation
each ≥25% (or DEX < 10 MB) + 16 KB page-size field, recorded on #330;
only then close. Residuals stay on #330's checklist: Play Console
notice attribution, first-R8-release percentages, Sentry mapping
verification on the real release.
