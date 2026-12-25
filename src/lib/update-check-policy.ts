/**
 * When should the app tell the user a newer build exists? — pure decision logic.
 *
 * WHY THIS EXISTS (AGE-110)
 * -------------------------
 * This app has no update mechanism of its own. It ships through four channels
 * and only ONE of them auto-updates:
 *
 *   Play Store            auto-updates ... but only to whatever is on the
 *                         production track (which lagged eight weeks, see
 *                         .github/workflows/publish-play-store.yml)
 *   self-hosted F-Droid   updates only if the user enabled auto-update AND has
 *                         the repo added
 *   direct APK download   never updates
 *   third-party mirrors   never update (APKCombo currently advertises v0.4.10
 *                         as its newest listing)
 *
 * The measured result on 2026-08-14: 64% of 30d-active users sat on v0.4.10 and
 * 0.2% on the newest build. A device on a direct-APK install has literally no
 * way to learn a newer version exists — so any client-side fix (the AGE-105
 * Sentry noise gate, for one) is capped at the slice of the base that happens to
 * update by luck.
 *
 * DESIGN RULES, so this never becomes an ad
 * -----------------------------------------
 *   1. At most one network check per CHECK_INTERVAL_MS (24h). It is a single
 *      unauthenticated GET; it must not become a per-launch beacon.
 *   2. A dismissal is remembered PER VERSION. Dismiss v0.4.15 and you are never
 *      asked about v0.4.15 again — but v0.4.16 may ask once.
 *   3. Never prompt when the running version is unknown or unparseable, and
 *      never prompt for a version that is not strictly newer. A false "update
 *      available" is worse than silence.
 *
 * INSTALL SOURCE (#276) — where the user is sent depends on who installed the app
 * ------------------------------------------------------------------------------
 * AGE-110 assumed one GitHub APK installs over any install. The #268
 * versionCode split broke that: the F-Droid APK (versionCode 51) sits below
 * every Play build (Play v0.4.24 = 164), so Android refuses it as a
 * downgrade; and Play App Signing may make the Play build carry a different
 * cert than the GitHub APK, so even the main APK may fail over a Play
 * install. A Play-installed user sent to GitHub (#276) gets "The update
 * could not be completed" with no working path.
 *
 *   Play (com.android.vending)  -> Play Store listing. Play owns updates for
 *                                  its installs; the listing is the only path
 *                                  that can install over a Play build.
 *   F-Droid (org.fdroid.fdroid, org.fdroid.basic) -> no prompt at all.
 *                                  F-Droid manages its own updates, and a
 *                                  GitHub APK cannot install over an
 *                                  F-Droid-signed build anyway.
 *   anything else / unknown     -> GitHub releases page, exactly as before.
 *
 * Routing is applied at return time, never at fetch/cache time, so a cached
 * GitHub URL is re-routed per install source on every read. The installer
 * package name comes from the local InstallSource module
 * (modules/install-source, PackageManager.getInstallSourceInfo); when it
 * cannot be determined the install is treated as sideload.
 *
 * CHANNEL COPY (#276, banner wording) — routing fixed WHERE each channel
 * goes, but the copy stayed channel-blind: every install read "Update
 * available / Get it". Discovery is the GitHub releases API, so the app
 * knows a version exists the moment the GitHub release publishes — but Play
 * releases go out in stages, and a Play account outside the current rollout
 * cohort is offered nothing when it taps through (@333hronos, 2026-12-06).
 * "A newer version exists" and "Play will offer it to this account now" are
 * different facts. So the policy also carries the channel (play vs github)
 * through to the UI, derived at return time from the installer package name
 * exactly like the URL — the cache still holds only version + URL. Play copy
 * says the version is rolling out in stages and Play will offer it when the
 * rollout reaches the account; it never promises the update is ready now.
 * GitHub-channel copy is unchanged.
 *
 * Everything here is pure so it runs under `node --test` with no React Native,
 * no network and no clock. The effectful half lives in update-check.ts.
 */

/** One check per day, max. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * Parse a dotted numeric version ("0.4.10", "v0.4.10", "0.4.10-rc.1") into
 * comparable segments. Returns null for anything that is not a numeric-dotted
 * version, which is the signal to stay quiet.
 */
export function parseVersion(raw: string | null | undefined): number[] | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim().replace(/^v/i, "")
  // Drop pre-release / build metadata: 0.4.10-rc.1+abc -> 0.4.10
  const core = trimmed.split(/[-+]/, 1)[0]
  if (!/^\d+(\.\d+)*$/.test(core)) return null
  const parts = core.split(".").map((n) => Number(n))
  if (parts.some((n) => !Number.isFinite(n))) return null
  return parts
}

/**
 * -1 / 0 / 1, comparing segment-by-segment with numeric semantics.
 *
 * The whole point: a string compare puts "0.4.9" AFTER "0.4.10", which would
 * have told the largest stale cohort in the install base that it was already
 * up to date.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da < db ? -1 : 1
  }
  return 0
}

/** Is `latest` strictly newer than `current`? Unparseable input => false. */
export function isNewer(latest: string | null | undefined, current: string | null | undefined): boolean {
  if (!parseVersion(latest) || !parseVersion(current)) return false
  return compareVersions(latest as string, current as string) > 0
}

/** Throttle: has enough time passed since the last completed check? */
export function shouldCheck(input: {
  lastCheckedAt: number | null
  now: number
  intervalMs?: number
}): boolean {
  const interval = input.intervalMs ?? CHECK_INTERVAL_MS
  if (input.lastCheckedAt === null || !Number.isFinite(input.lastCheckedAt)) return true
  // A clock that moved backwards (timezone/NTP correction, or a restored
  // backup) must not lock checks out until the future timestamp passes.
  if (input.lastCheckedAt > input.now) return true
  return input.now - input.lastCheckedAt >= interval
}

/** Storage keys. Values are a timestamp and two version strings — no user data. */
export const LAST_CHECK_KEY = "opencode_update_last_check"
export const DISMISSED_KEY = "opencode_update_dismissed_version"
export const LATEST_KEY = "opencode_update_latest"

/**
 * Which update channel this install belongs to — what the UI may promise.
 * Play installs get staged-rollout copy; GitHub installs keep today's copy.
 * F-Droid has no channel value: it gets no prompt at all.
 */
export type UpdateChannel = "play" | "github"

/** What resolveUpdate hands the UI: version, routed destination, channel. */
export type AvailableUpdate = { version: string; url: string; channel: UpdateChannel }

/**
 * What discovery (the GitHub releases API) and the on-device cache hold:
 * version + GitHub URL only. The channel is never fetched or cached — it is
 * derived from the installer package name at return time, like the URL.
 */
export type FetchedUpdate = { version: string; url: string }

/** The package that installed this app, as reported by the InstallSource module. */
export type InstallerPackageName = string | null | undefined

/** Play Store installer package. */
export const PLAY_INSTALLER_PACKAGE = "com.android.vending"
/** F-Droid installer packages: the official client and F-Droid Basic. */
export const FDROID_INSTALLER_PACKAGES: ReadonlySet<string> = new Set([
  "org.fdroid.fdroid",
  "org.fdroid.basic",
])
/** Play Store listing for this app (package cc.agentlabs.opencode, unchanged). */
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=cc.agentlabs.opencode"

/**
 * Which channel does this install belong to? Returns null when no prompt
 * should be shown at all (F-Droid manages its own updates). The single
 * source of truth for both the destination URL and the copy the UI may use,
 * so the two can never diverge.
 */
export function updateChannel(installerPackageName: InstallerPackageName): UpdateChannel | null {
  if (installerPackageName === PLAY_INSTALLER_PACKAGE) return "play"
  if (installerPackageName && FDROID_INSTALLER_PACKAGES.has(installerPackageName)) return null
  return "github"
}

/**
 * Where should this install be sent for the update? Returns null when no
 * prompt should be shown at all (F-Droid manages its own updates).
 *
 * The https Play URL — not a market:// URI — because both callers open it
 * with Linking.openURL, which is how the app already opens https links.
 */
export function routeUpdateUrl(installerPackageName: InstallerPackageName, githubUrl: string): string | null {
  const channel = updateChannel(installerPackageName)
  if (channel === null) return null
  if (channel === "play") return PLAY_STORE_URL
  return githubUrl
}

/** The two storage calls this needs, injected so the logic stays testable. */
export type UpdateStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
}

/**
 * Decide what to show, doing at most one network call per interval.
 *
 * The last successful lookup is cached so the banner survives between checks:
 * without it a user who dismissed nothing would still only ever see the prompt
 * on the one launch that happened to perform the fetch.
 *
 * Never throws. A failed fetch or an unreadable store degrades to "say nothing"
 * (or to the cached answer), because a broken update check must not be visible
 * to the user in any way.
 */
export async function resolveUpdate(deps: {
  storage: UpdateStorage
  fetchLatest: () => Promise<FetchedUpdate | null>
  currentVersion: string
  now?: number
  force?: boolean
  intervalMs?: number
  /**
   * Settings shows "0.4.10 -> 0.4.14" even after the banner was dismissed:
   * "not now" means stop interrupting me, not lie to me when I go looking.
   */
  ignoreDismissed?: boolean
  /**
   * Installer package name from the InstallSource module, or null/undefined
   * when unknown. Routes the update destination (see routeUpdateUrl);
   * unknown behaves exactly as before (GitHub).
   */
  installerPackageName?: InstallerPackageName
}): Promise<AvailableUpdate | null> {
  const now = deps.now ?? Date.now()
  try {
    const [rawLastCheck, dismissedVersion, rawCached] = await Promise.all([
      deps.storage.getItem(LAST_CHECK_KEY),
      deps.storage.getItem(DISMISSED_KEY),
      deps.storage.getItem(LATEST_KEY),
    ])

    let latest = parseCachedUpdate(rawCached)
    const lastCheckedAt = rawLastCheck === null ? null : Number(rawLastCheck)

    if (deps.force || shouldCheck({ lastCheckedAt, now, intervalMs: deps.intervalMs })) {
      const fetched = await deps.fetchLatest().catch(() => null)
      if (fetched && parseVersion(fetched.version)) {
        latest = fetched
        // Only a SUCCESSFUL lookup resets the clock. A device that is offline
        // for a week should check on its next launch with network, not be told
        // it already checked.
        await deps.storage.setItem(LAST_CHECK_KEY, String(now))
        await deps.storage.setItem(LATEST_KEY, JSON.stringify(fetched))
      }
    }

    if (!latest) return null
    if (
      !shouldPrompt({
        currentVersion: deps.currentVersion,
        latestVersion: latest.version,
        dismissedVersion: deps.ignoreDismissed ? null : dismissedVersion,
      })
    )
      return null
    // Route the destination and the copy channel by install source (#276).
    // F-Droid installs get no prompt at all; Play installs go to the Play
    // listing with staged-rollout copy. Both derive from the installer at
    // return time, so a cached update carries the right channel too.
    const channel = updateChannel(deps.installerPackageName)
    if (channel === null) return null
    const url = routeUpdateUrl(deps.installerPackageName, latest.url)
    if (url === null) return null
    return { version: latest.version, url, channel }
  } catch {
    return null
  }
}

function parseCachedUpdate(raw: string | null): FetchedUpdate | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<FetchedUpdate>
    if (typeof parsed?.version !== "string" || typeof parsed?.url !== "string") return null
    if (!parseVersion(parsed.version)) return null
    return { version: parsed.version, url: parsed.url }
  } catch {
    return null
  }
}

/** Should the update affordance be shown right now? */
export function shouldPrompt(input: {
  currentVersion: string | null | undefined
  latestVersion: string | null | undefined
  dismissedVersion: string | null | undefined
}): boolean {
  if (!isNewer(input.latestVersion, input.currentVersion)) return false
  if (!input.dismissedVersion) return true
  // Dismissal sticks for that version and anything older than it, so a user who
  // said "not now" to v0.4.15 is not re-asked when a mirror briefly reports an
  // older tag.
  return compareVersions(input.latestVersion as string, input.dismissedVersion) > 0
}
