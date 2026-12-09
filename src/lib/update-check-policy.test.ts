import { test } from "node:test"
import assert from "node:assert/strict"
import {
  CHECK_INTERVAL_MS,
  compareVersions,
  isNewer,
  parseVersion,
  routeUpdateUrl,
  updateChannel,
  shouldCheck,
  shouldPrompt,
  resolveUpdate,
  LAST_CHECK_KEY,
  LATEST_KEY,
  DISMISSED_KEY,
} from "./update-check-policy.ts"

test("parseVersion accepts the shapes our releases actually use", () => {
  assert.deepEqual(parseVersion("0.4.10"), [0, 4, 10])
  assert.deepEqual(parseVersion("v0.4.10"), [0, 4, 10])
  assert.deepEqual(parseVersion(" v0.4.14 "), [0, 4, 14])
  assert.deepEqual(parseVersion("0.4.14-rc.1"), [0, 4, 14])
  assert.deepEqual(parseVersion("1.0"), [1, 0])
})

test("parseVersion rejects anything it cannot compare", () => {
  assert.equal(parseVersion("unknown"), null)
  assert.equal(parseVersion(""), null)
  assert.equal(parseVersion(null), null)
  assert.equal(parseVersion(undefined), null)
  assert.equal(parseVersion("nightly"), null)
  assert.equal(parseVersion("0.4.x"), null)
})

test("0.4.9 is older than 0.4.10 — the comparison a string sort gets backwards", () => {
  // Not a hypothetical: v0.4.10 held 64% of the 30d-active base on 2026-08-14.
  // A lexicographic compare would have told that exact cohort it was current.
  assert.equal(compareVersions("0.4.9", "0.4.10"), -1)
  assert.equal(compareVersions("0.4.10", "0.4.9"), 1)
  assert.equal(isNewer("0.4.10", "0.4.9"), true)
  assert.equal(isNewer("0.4.9", "0.4.10"), false)
})

test("compareVersions handles equality and differing segment counts", () => {
  assert.equal(compareVersions("0.4.14", "0.4.14"), 0)
  assert.equal(compareVersions("0.4", "0.4.0"), 0)
  assert.equal(compareVersions("0.5", "0.4.99"), 1)
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1)
})

test("unknown versions never count as newer", () => {
  assert.equal(isNewer("unknown", "0.4.10"), false)
  assert.equal(isNewer("0.4.15", "unknown"), false)
  assert.equal(isNewer(null, "0.4.10"), false)
  assert.equal(isNewer("0.4.15", null), false)
})

test("shouldCheck throttles to one check per interval", () => {
  const now = 1_786_723_000_000
  assert.equal(shouldCheck({ lastCheckedAt: null, now }), true)
  assert.equal(shouldCheck({ lastCheckedAt: now - CHECK_INTERVAL_MS, now }), true)
  assert.equal(shouldCheck({ lastCheckedAt: now - CHECK_INTERVAL_MS + 1, now }), false)
  assert.equal(shouldCheck({ lastCheckedAt: now, now }), false)
})

test("shouldCheck recovers from a clock that moved backwards", () => {
  const now = 1_786_723_000_000
  // Restored backup / NTP correction: a future timestamp must not disable
  // update checks until real time catches up.
  assert.equal(shouldCheck({ lastCheckedAt: now + CHECK_INTERVAL_MS * 30, now }), true)
  assert.equal(shouldCheck({ lastCheckedAt: Number.NaN, now }), true)
})

test("shouldCheck honours a custom interval", () => {
  const now = 1_786_723_000_000
  assert.equal(shouldCheck({ lastCheckedAt: now - 1000, now, intervalMs: 500 }), true)
  assert.equal(shouldCheck({ lastCheckedAt: now - 100, now, intervalMs: 500 }), false)
})

test("prompts only for a strictly newer version", () => {
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.10", latestVersion: "0.4.14", dismissedVersion: null }),
    true,
  )
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.14", latestVersion: "0.4.14", dismissedVersion: null }),
    false,
  )
  // A mirror or a stale CDN reporting an older tag must never trigger a prompt.
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.14", latestVersion: "0.4.10", dismissedVersion: null }),
    false,
  )
})

test("a dismissal sticks for that version but not for the next one", () => {
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.10", latestVersion: "0.4.14", dismissedVersion: "0.4.14" }),
    false,
  )
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.10", latestVersion: "0.4.15", dismissedVersion: "0.4.14" }),
    true,
  )
  // Older-than-dismissed stays dismissed.
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.9", latestVersion: "0.4.12", dismissedVersion: "0.4.14" }),
    false,
  )
})

test("never prompts when the running version is unknown", () => {
  assert.equal(
    shouldPrompt({ currentVersion: "unknown", latestVersion: "0.4.14", dismissedVersion: null }),
    false,
  )
  assert.equal(
    shouldPrompt({ currentVersion: "0.4.10", latestVersion: null, dismissedVersion: null }),
    false,
  )
})

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

const NOW = 1_786_723_000_000

test("resolveUpdate: fetches, caches and reports a newer release", async () => {
  const storage = memoryStorage()
  let calls = 0
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => {
      calls++
      return { version: "0.4.14", url: "https://example.test/v0.4.14" }
    },
  })

  // No installer given: the unknown-install default is the GitHub channel.
  assert.deepEqual(update, { version: "0.4.14", url: "https://example.test/v0.4.14", channel: "github" })
  assert.equal(calls, 1)
  assert.equal(storage.data.get(LAST_CHECK_KEY), String(NOW))
  assert.deepEqual(JSON.parse(storage.data.get(LATEST_KEY) as string), {
    version: "0.4.14",
    url: "https://example.test/v0.4.14",
  })
})

test("resolveUpdate: within the interval it serves the cache without a network call", async () => {
  const storage = memoryStorage({
    [LAST_CHECK_KEY]: String(NOW - 1000),
    [LATEST_KEY]: JSON.stringify({ version: "0.4.14", url: "https://example.test/v0.4.14" }),
  })
  let calls = 0
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => {
      calls++
      return { version: "0.4.15", url: "https://example.test/v0.4.15" }
    },
  })

  assert.equal(calls, 0)
  assert.equal(update?.version, "0.4.14")
})

test("resolveUpdate: a failed fetch is silent and does not consume the interval", async () => {
  const storage = memoryStorage()
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => {
      throw new Error("offline")
    },
  })

  assert.equal(update, null)
  // No timestamp written: the next launch with network must try again.
  assert.equal(storage.data.get(LAST_CHECK_KEY), undefined)
})

test("resolveUpdate: garbage from the network or the cache is ignored", async () => {
  const storage = memoryStorage({ [LATEST_KEY]: "not json" })
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => ({ version: "nightly", url: "https://example.test/nightly" }),
  })

  assert.equal(update, null)
  assert.equal(storage.data.get(LAST_CHECK_KEY), undefined)
})

test("resolveUpdate: a dismissed version stays dismissed even though it is cached", async () => {
  const storage = memoryStorage({
    [LAST_CHECK_KEY]: String(NOW - 1000),
    [LATEST_KEY]: JSON.stringify({ version: "0.4.14", url: "https://example.test/v0.4.14" }),
    [DISMISSED_KEY]: "0.4.14",
  })
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => null,
  })

  assert.equal(update, null)
})

test("resolveUpdate: already on the newest build -> nothing to show", async () => {
  const storage = memoryStorage()
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.14",
    now: NOW,
    fetchLatest: async () => ({ version: "0.4.14", url: "https://example.test/v0.4.14" }),
  })

  assert.equal(update, null)
  // The check still counted — it succeeded, it just had nothing to report.
  assert.equal(storage.data.get(LAST_CHECK_KEY), String(NOW))
})

test("resolveUpdate: a broken store never throws at the caller", async () => {
  const update = await resolveUpdate({
    storage: {
      getItem: async () => {
        throw new Error("keystore locked")
      },
      setItem: async () => undefined,
    },
    currentVersion: "0.4.10",
    now: NOW,
    fetchLatest: async () => ({ version: "0.4.14", url: "https://example.test/v0.4.14" }),
  })

  assert.equal(update, null)
})

test("resolveUpdate: ignoreDismissed still reports a dismissed version (Settings row)", async () => {
  const storage = memoryStorage({
    [LAST_CHECK_KEY]: String(NOW - 1000),
    [LATEST_KEY]: JSON.stringify({ version: "0.4.14", url: "https://example.test/v0.4.14" }),
    [DISMISSED_KEY]: "0.4.14",
  })
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    ignoreDismissed: true,
    fetchLatest: async () => null,
  })

  assert.equal(update?.version, "0.4.14")
})

test("routeUpdateUrl routes by installer (#276)", () => {
  const githubUrl = "https://github.com/dzianisv/opencode-mobile/releases/latest"
  assert.equal(
    routeUpdateUrl("com.android.vending", githubUrl),
    "https://play.google.com/store/apps/details?id=cc.agentlabs.opencode",
  )
  assert.equal(routeUpdateUrl("org.fdroid.fdroid", githubUrl), null)
  // A sideloaded APK (system package installer) and an unknown installer
  // keep the GitHub URL, exactly as before.
  assert.equal(routeUpdateUrl("com.google.android.packageinstaller", githubUrl), githubUrl)
  assert.equal(routeUpdateUrl(null, githubUrl), githubUrl)
  assert.equal(routeUpdateUrl(undefined, githubUrl), githubUrl)
})

test("resolveUpdate: a Play install is sent to the Play Store listing, never GitHub (#276)", async () => {
  const storage = memoryStorage()
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    installerPackageName: "com.android.vending",
    fetchLatest: async () => ({
      version: "0.4.14",
      url: "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14",
    }),
  })

  assert.deepEqual(update, {
    version: "0.4.14",
    url: "https://play.google.com/store/apps/details?id=cc.agentlabs.opencode",
    channel: "play",
  })
  // Routing happens at return time: the cache keeps the fetched GitHub URL,
  // so a later read on a different install source still routes correctly.
  assert.deepEqual(JSON.parse(storage.data.get(LATEST_KEY) as string), {
    version: "0.4.14",
    url: "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14",
  })
})

test("resolveUpdate: an F-Droid install is never prompted (#276)", async () => {
  const storage = memoryStorage()
  const fetchLatest = async () => ({
    version: "0.4.14",
    url: "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14",
  })
  // Banner path.
  assert.equal(
    await resolveUpdate({
      storage,
      currentVersion: "0.4.10",
      now: NOW,
      installerPackageName: "org.fdroid.fdroid",
      fetchLatest,
    }),
    null,
  )
  // Settings row path (ignoreDismissed): still nothing — the row reports up to date.
  assert.equal(
    await resolveUpdate({
      storage,
      currentVersion: "0.4.10",
      now: NOW,
      installerPackageName: "org.fdroid.fdroid",
      ignoreDismissed: true,
      fetchLatest,
    }),
    null,
  )
})

test("resolveUpdate: an F-Droid Basic install is never prompted (#276)", async () => {
  const storage = memoryStorage()
  const update = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    installerPackageName: "org.fdroid.basic",
    fetchLatest: async () => ({
      version: "0.4.14",
      url: "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14",
    }),
  })

  // F-Droid Basic is an F-Droid install: same trap as the main client — a
  // GitHub APK cannot install over an F-Droid-signed build.
  assert.equal(update, null)
})

test("resolveUpdate: sideload and unknown installs still go to GitHub (#276)", async () => {
  const githubUrl = "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14"
  const fetchLatest = async () => ({ version: "0.4.14", url: githubUrl })
  for (const installerPackageName of ["com.google.android.packageinstaller", null, undefined]) {
    const storage = memoryStorage()
    const update = await resolveUpdate({
      storage,
      currentVersion: "0.4.10",
      now: NOW,
      installerPackageName,
      fetchLatest,
    })
    assert.deepEqual(update, { version: "0.4.14", url: githubUrl, channel: "github" })
  }
})

test("updateChannel maps the installer to the copy channel (#276)", () => {
  assert.equal(updateChannel("com.android.vending"), "play")
  // F-Droid gets no channel: it is never prompted, so no copy is chosen.
  assert.equal(updateChannel("org.fdroid.fdroid"), null)
  assert.equal(updateChannel("org.fdroid.basic"), null)
  assert.equal(updateChannel("com.google.android.packageinstaller"), "github")
  assert.equal(updateChannel(null), "github")
  assert.equal(updateChannel(undefined), "github")
})

test("resolveUpdate: a cached update carries the channel derived at return time (#276)", async () => {
  // The cache holds only version + GitHub URL (written by an earlier check);
  // the channel must come from the installer on every read, exactly like the
  // routed URL, so the banner never words a Play install as ready-now.
  const githubUrl = "https://github.com/dzianisv/opencode-mobile/releases/v0.4.14"
  const storage = memoryStorage({
    [LAST_CHECK_KEY]: String(NOW - 1000),
    [LATEST_KEY]: JSON.stringify({ version: "0.4.14", url: githubUrl }),
  })
  let calls = 0
  const fetchLatest = async () => {
    calls++
    return null
  }

  const play = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    installerPackageName: "com.android.vending",
    fetchLatest,
  })
  assert.deepEqual(play, {
    version: "0.4.14",
    url: "https://play.google.com/store/apps/details?id=cc.agentlabs.opencode",
    channel: "play",
  })

  // Same cache, sideload installer: GitHub channel and the cached URL.
  const sideload = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    installerPackageName: "com.google.android.packageinstaller",
    fetchLatest,
  })
  assert.deepEqual(sideload, { version: "0.4.14", url: githubUrl, channel: "github" })

  // Settings path (ignoreDismissed) on the same cache: still the Play channel.
  const settings = await resolveUpdate({
    storage,
    currentVersion: "0.4.10",
    now: NOW,
    installerPackageName: "com.android.vending",
    ignoreDismissed: true,
    fetchLatest,
  })
  assert.equal(settings?.channel, "play")

  assert.equal(calls, 0)
})
