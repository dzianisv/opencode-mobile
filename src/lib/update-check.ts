/**
 * In-app update discovery (AGE-110) — the device half.
 *
 * Runtime wiring only: AsyncStorage, the GitHub releases API, the running app
 * version. All decisions live in update-check-policy.ts so they are testable
 * under `node --test`; see that file for why this exists at all.
 *
 * WHY GITHUB RELEASES AND NOT `expo-updates`
 * ------------------------------------------
 * expo-updates ships JS over the air, which cannot replace a native binary and
 * would not have fixed the cohort this targets (they need a new APK). The
 * GitHub releases API is the one source that is correct for every non-Play
 * channel at once: the direct APK, the self-hosted F-Droid repo and the
 * third-party mirrors are all downstream of a GitHub release.
 *
 * WHY ANDROID ONLY
 * ----------------
 * iOS installs come from TestFlight/App Store, which already handle updates and
 * where pointing a user at a GitHub download is nonsense (and against review
 * guidelines).
 *
 * PRIVACY
 * -------
 * One unauthenticated GET per 24h to api.github.com, no query params, no ids,
 * no analytics. GitHub sees an IP that already downloaded the APK from GitHub.
 * The only thing stored on device is a timestamp and two version strings.
 */

import { Platform } from "react-native"
import AsyncStorage from "@react-native-async-storage/async-storage"
import appJson from "../../app.json"
import {
  DISMISSED_KEY,
  resolveUpdate,
  type AvailableUpdate,
  type FetchedUpdate,
  type UpdateStorage,
} from "./update-check-policy"

export type { AvailableUpdate, UpdateChannel } from "./update-check-policy"

/** Same source Sentry uses for `release`, so the two always agree. */
export const CURRENT_VERSION = (appJson as { expo?: { version?: string } }).expo?.version ?? "unknown"

const RELEASES_API = "https://api.github.com/repos/dzianisv/opencode-mobile/releases/latest"
const RELEASES_PAGE = "https://github.com/dzianisv/opencode-mobile/releases/latest"
const TIMEOUT_MS = 8000

const storage: UpdateStorage = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
}

async function fetchLatestRelease(): Promise<FetchedUpdate | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(RELEASES_API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const body = (await response.json()) as { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean }
    if (body?.draft || body?.prerelease) return null
    const tag = typeof body?.tag_name === "string" ? body.tag_name.replace(/^v/i, "") : null
    if (!tag) return null
    return { version: tag, url: typeof body?.html_url === "string" ? body.html_url : RELEASES_PAGE }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The package that installed this app, via the local InstallSource module
 * (modules/install-source). Loaded lazily and only on Android: the module is
 * Android-only, and importing it on iOS would throw at load time. Null when
 * undetermined — the policy then treats the install as sideload.
 */
async function readInstallerPackageName(): Promise<string | null> {
  try {
    const { getInstallerPackageName } = await import("../../modules/install-source")
    return await getInstallerPackageName()
  } catch {
    return null
  }
}

/**
 * Returns the update the user should be told about, or null for "stay quiet".
 * Safe to call on every foreground: the 24h throttle lives in the policy.
 * The destination URL is routed by install source in the policy (Play installs
 * go to the Play listing, F-Droid installs get no prompt, sideload goes to
 * GitHub), and the result carries the channel so the UI can word the prompt
 * per channel — Play copy says the version is rolling out in stages instead
 * of promising it is ready now (#276). The banner and the Settings row both
 * read from here, so there is still exactly one choke point.
 */
export async function checkForUpdate(options?: {
  force?: boolean
  /** Settings passes true: a dismissal silences the banner, not the About row. */
  ignoreDismissed?: boolean
}): Promise<AvailableUpdate | null> {
  if (Platform.OS !== "android") return null
  const installerPackageName = await readInstallerPackageName()
  return resolveUpdate({
    storage,
    fetchLatest: fetchLatestRelease,
    currentVersion: CURRENT_VERSION,
    force: options?.force,
    ignoreDismissed: options?.ignoreDismissed,
    installerPackageName,
  })
}

/** "Not now" — remembered for this version only, never re-asked for it. */
export async function dismissUpdate(version: string): Promise<void> {
  try {
    await AsyncStorage.setItem(DISMISSED_KEY, version)
  } catch {
    // A dismissal we could not persist costs one extra banner, nothing more.
  }
}
