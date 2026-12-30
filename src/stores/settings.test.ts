import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import Module from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const here = path.dirname(fileURLToPath(import.meta.url))

// Integration tests for src/stores/settings.ts startup hydration, persistence,
// malformed storage fallback, and concurrent setAppearance / load ordering.
// Uses ts.transpileModule + Module._load stubs (same pattern as
// markdown-math.regression.test.ts) so the real settings store runs under `node --test`.

interface MockEnv {
  storedValue: string | null
  readError: Error | null
  writeError: Error | null
  holdWrite: boolean
  colorSchemes: Array<string | null>
  writes: Array<{ key: string; value: string }>
}

function loadSettingsHarness(initial: Partial<MockEnv> & { holdRead?: boolean } = {}) {
  const env: MockEnv = {
    storedValue: null,
    readError: null,
    writeError: null,
    holdWrite: false,
    colorSchemes: [],
    writes: [],
    ...initial,
  }

  let releaseRead: (() => void) | null = null
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve
  })
  const writeResolvers: Array<() => void> = []

  const mockRN = {
    Appearance: {
      setColorScheme: (scheme: string | null) => {
        env.colorSchemes.push(scheme)
      },
      getColorScheme: () => "light",
    },
    Platform: { OS: "ios" },
    AppState: { addEventListener: () => ({ remove: () => {} }) },
  }

  const mockSecureStore = {
    getItemAsync: async () => {
      if (initial.holdRead) await readGate
      if (env.readError) throw env.readError
      return env.storedValue
    },
    setItemAsync: async (key: string, value: string) => {
      if (env.holdWrite) {
        await new Promise<void>((resolve) => writeResolvers.push(resolve))
      }
      if (env.writeError) throw env.writeError
      env.storedValue = value
      env.writes.push({ key, value })
    },
  }

  const mockLocalization = {
    getLocales: () => [{ languageTag: "en-US" }],
  }

  class MockPostHog {
    capture() {}
    optOut() {}
    optIn() {}
    async shutdown() {}
  }

  const tsCache = new Map<string, unknown>()
  function loadTsModule(resolved: string): unknown {
    const cached = tsCache.get(resolved)
    if (cached !== undefined) return cached
    const { outputText } = ts.transpileModule(readFileSync(resolved, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
        resolveJsonModule: true,
      },
      fileName: resolved,
    })
    const m = new Module(resolved)
    m.filename = resolved
    m.paths = Module._nodeModulePaths(path.dirname(resolved))
    tsCache.set(resolved, m.exports)
    m._compile(outputText, resolved)
    tsCache.set(resolved, m.exports)
    return m.exports
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const origLoad = modAny._load

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "react-native") return mockRN
    if (request === "expo-secure-store") return mockSecureStore
    if (request === "expo-localization") return mockLocalization
    if (request === "expo-notifications") return { setNotificationHandler: () => {} }
    if (request === "expo-device") return { isDevice: false }
    if (request === "posthog-react-native") return { __esModule: true, default: MockPostHog }
    if (
      parent &&
      typeof parent === "object" &&
      "filename" in parent &&
      typeof (parent as { filename?: string }).filename === "string" &&
      (request.startsWith("./") || request.startsWith("../"))
    ) {
      const parentDir = path.dirname((parent as { filename: string }).filename)
      if (request.endsWith(".json")) {
        return JSON.parse(readFileSync(path.resolve(parentDir, request), "utf8"))
      }
      if (!/\.[a-z]+$/i.test(request)) {
        const tsCandidate = path.resolve(parentDir, `${request}.ts`)
        try {
          return loadTsModule(tsCandidate)
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err
        }
      }
    }
    return origLoad.call(this, request, parent, isMain)
  }

  try {
    const settingsMod = loadTsModule(path.resolve(here, "settings.ts")) as {
      useSettings: typeof import("./settings.ts").useSettings
    }
    const appearanceMod = loadTsModule(path.resolve(here, "appearance.ts")) as {
      useAppearance: typeof import("./appearance.ts").useAppearance
    }
    return {
      env,
      useSettings: settingsMod.useSettings,
      useAppearance: appearanceMod.useAppearance,
      releaseRead: () => releaseRead?.(),
      releaseNextWrite: () => writeResolvers.shift()?.(),
      cleanup: () => {
        modAny._load = origLoad
      },
    }
  } catch (err) {
    modAny._load = origLoad
    throw err
  }
}

test("fresh install defaults appearance to system and persists initial settings", async () => {
  const h = loadSettingsHarness({ storedValue: null })
  try {
    assert.equal(h.useSettings.getState().loaded, false)
    await h.useSettings.getState().load()

    assert.equal(h.useSettings.getState().loaded, true)
    assert.equal(h.useSettings.getState().appearance, "system")
    assert.equal(h.useAppearance.getState().preference, "system")
    assert.equal(h.env.colorSchemes.at(-1), null)
    assert.equal(h.env.writes.length, 1)
    assert.equal(JSON.parse(h.env.writes[0].value).appearance, "system")
  } finally {
    h.cleanup()
  }
})

test("malformed JSON in SecureStore falls back safely to system and rewrites valid defaults", async () => {
  const h = loadSettingsHarness({ storedValue: "{not-json" })
  try {
    await h.useSettings.getState().load()
    assert.equal(h.useSettings.getState().loaded, true)
    assert.equal(h.useSettings.getState().appearance, "system")
    assert.equal(h.useAppearance.getState().preference, "system")
    assert.equal(h.env.colorSchemes.at(-1), null)
    assert.equal(h.env.writes.length, 1)
  } finally {
    h.cleanup()
  }
})

test("invalid stored appearance value falls back to system while preserving valid settings", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "neon-pink", pageSize: 50, chatDisplayMode: "full" }),
  })
  try {
    await h.useSettings.getState().load()
    assert.equal(h.useSettings.getState().appearance, "system")
    assert.equal(h.useSettings.getState().pageSize, 50)
    assert.equal(h.useAppearance.getState().preference, "system")
    assert.equal(h.env.colorSchemes.at(-1), null)
  } finally {
    h.cleanup()
  }
})

test("SecureStore read failure during load does not crash and marks settings loaded with system default", async () => {
  const h = loadSettingsHarness({ readError: new Error("keychain locked") })
  try {
    await h.useSettings.getState().load()
    assert.equal(h.useSettings.getState().loaded, true)
    assert.equal(h.useSettings.getState().appearance, "system")
    assert.equal(h.useAppearance.getState().preference, "system")
  } finally {
    h.cleanup()
  }
})

test("setAppearance persists AMOLED, syncs useAppearance + Appearance.setColorScheme, and survives reload", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "light", chatDisplayMode: "compact" }),
  })
  try {
    await h.useSettings.getState().load()
    assert.equal(h.useSettings.getState().appearance, "light")
    assert.equal(h.env.colorSchemes.at(-1), "light")

    await h.useSettings.getState().setAppearance("amoled")
    assert.equal(h.useSettings.getState().appearance, "amoled")
    assert.equal(h.useAppearance.getState().preference, "amoled")
    assert.equal(h.env.colorSchemes.at(-1), "dark")
    assert.equal(JSON.parse(h.env.storedValue!).appearance, "amoled")

    await h.useSettings.getState().load()
    assert.equal(h.useSettings.getState().appearance, "amoled")
    assert.equal(h.useAppearance.getState().preference, "amoled")
  } finally {
    h.cleanup()
  }
})

test("SecureStore write failure in setAppearance rolls back in-memory state and color scheme, and rejects", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "dark", chatDisplayMode: "compact" }),
  })
  try {
    await h.useSettings.getState().load()
    h.env.writeError = new Error("disk full")

    await assert.rejects(() => h.useSettings.getState().setAppearance("amoled"), /disk full/)
    assert.equal(h.useSettings.getState().appearance, "dark")
    assert.equal(h.useAppearance.getState().preference, "dark")
    assert.equal(h.env.colorSchemes.at(-1), "dark")
  } finally {
    h.cleanup()
  }
})

test("in-flight load() does not overwrite a newer user setAppearance() selection", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "light", chatDisplayMode: "compact" }),
    holdRead: true,
  })
  try {
    const loadPromise = h.useSettings.getState().load()
    await h.useSettings.getState().setAppearance("amoled")
    h.releaseRead()
    await loadPromise

    assert.equal(h.useSettings.getState().loaded, true)
    assert.equal(h.useSettings.getState().appearance, "amoled")
    assert.equal(h.useAppearance.getState().preference, "amoled")
    assert.equal(h.env.colorSchemes.at(-1), "dark")
  } finally {
    h.cleanup()
  }
})

test("earlier failing setAppearance() does not roll back a newer selection", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "light", chatDisplayMode: "compact" }),
  })
  try {
    await h.useSettings.getState().load()
    h.env.holdWrite = true
    h.env.writeError = new Error("first write failed")
    const first = h.useSettings.getState().setAppearance("dark")

    h.env.holdWrite = false
    h.env.writeError = null
    await h.useSettings.getState().setAppearance("amoled")

    h.env.writeError = new Error("first write failed")
    h.releaseNextWrite()
    await assert.rejects(() => first, /first write failed/)

    assert.equal(h.useSettings.getState().appearance, "amoled")
    assert.equal(h.useAppearance.getState().preference, "amoled")
    assert.equal(h.env.colorSchemes.at(-1), "dark")
  } finally {
    h.cleanup()
  }
})

test("invalid runtime appearance input to setAppearance normalizes safely to system", async () => {
  const h = loadSettingsHarness({
    storedValue: JSON.stringify({ appearance: "amoled", chatDisplayMode: "compact" }),
  })
  try {
    await h.useSettings.getState().load()
    await h.useSettings.getState().setAppearance("invalid" as never)
    assert.equal(h.useSettings.getState().appearance, "system")
    assert.equal(h.useAppearance.getState().preference, "system")
    assert.equal(h.env.colorSchemes.at(-1), null)
  } finally {
    h.cleanup()
  }
})
