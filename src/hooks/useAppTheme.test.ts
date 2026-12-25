import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import Module from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const here = path.dirname(fileURLToPath(import.meta.url))

// Tests for src/hooks/useAppTheme.ts verifying that System, Light, Dark, and
// AMOLED resolve the exact palettes and booleans across device color schemes.

function loadUseAppThemeHarness(initialScheme: "light" | "dark" | null = "light") {
  let scheme: "light" | "dark" | null = initialScheme
  const mockRN = {
    useColorScheme: () => scheme,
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
    if (
      parent &&
      typeof parent === "object" &&
      "filename" in parent &&
      typeof (parent as { filename?: string }).filename === "string" &&
      (request.startsWith("./") || request.startsWith("../")) &&
      !/\.[a-z]+$/i.test(request)
    ) {
      const parentDir = path.dirname((parent as { filename: string }).filename)
      const tsCandidate = path.resolve(parentDir, `${request}.ts`)
      try {
        return loadTsModule(tsCandidate)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err
      }
    }
    return origLoad.call(this, request, parent, isMain)
  }

  try {
    const hookMod = loadTsModule(path.resolve(here, "useAppTheme.ts")) as {
      useAppTheme: typeof import("./useAppTheme.ts").useAppTheme
    }
    const appearanceMod = loadTsModule(path.resolve(here, "../stores/appearance.ts")) as {
      useAppearance: typeof import("../stores/appearance.ts").useAppearance
    }
    // Stub zustand hook selector subscription by reading store state directly
    // when called outside React render.
    const origUseAppearance = appearanceMod.useAppearance
    return {
      useAppTheme: () => {
        const origSelector = origUseAppearance as unknown as (fn: (s: ReturnType<typeof origUseAppearance.getState>) => unknown) => unknown
        const prev = origSelector
        void prev
        return hookMod.useAppTheme()
      },
      useAppearance: origUseAppearance,
      setSystemScheme: (next: "light" | "dark" | null) => {
        scheme = next
      },
      cleanup: () => {
        modAny._load = origLoad
      },
    }
  } catch (err) {
    modAny._load = origLoad
    throw err
  }
}

test("useAppTheme resolves all 4 modes accurately with zustand mocked selector", () => {
  const React = {
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useCallback: (fn: unknown) => fn,
    useDebugValue: () => {},
  }
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const origLoad = modAny._load
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "react") return React
    return origLoad.call(this, request, parent, isMain)
  }

  const h = loadUseAppThemeHarness("light")
  try {
    // System + light
    h.useAppearance.getState().setPreference("system")
    h.setSystemScheme("light")
    let t = h.useAppTheme()
    assert.equal(t.mode, "light")
    assert.equal(t.isDark, false)
    assert.equal(t.isAmoled, false)
    assert.equal(t.backgroundColor, "#ffffff")

    // System + dark
    h.setSystemScheme("dark")
    t = h.useAppTheme()
    assert.equal(t.mode, "dark")
    assert.equal(t.isDark, true)
    assert.equal(t.isAmoled, false)
    assert.equal(t.backgroundColor, "#111111")

    // Explicit Light ignores dark OS
    h.useAppearance.getState().setPreference("light")
    h.setSystemScheme("dark")
    t = h.useAppTheme()
    assert.equal(t.mode, "light")
    assert.equal(t.isDark, false)
    assert.equal(t.backgroundColor, "#ffffff")

    // Explicit Dark ignores light OS
    h.useAppearance.getState().setPreference("dark")
    h.setSystemScheme("light")
    t = h.useAppTheme()
    assert.equal(t.mode, "dark")
    assert.equal(t.isDark, true)
    assert.equal(t.isAmoled, false)
    assert.equal(t.backgroundColor, "#111111")

    // Explicit AMOLED uses true black #000000
    h.useAppearance.getState().setPreference("amoled")
    h.setSystemScheme("light")
    t = h.useAppTheme()
    assert.equal(t.mode, "amoled")
    assert.equal(t.isDark, true)
    assert.equal(t.isAmoled, true)
    assert.equal(t.backgroundColor, "#000000")
    assert.equal(t.colors.elevated, "#0a0a0a")
    assert.equal(t.colors.border, "#1a1a1a")
  } finally {
    h.cleanup()
    modAny._load = origLoad
  }
})
