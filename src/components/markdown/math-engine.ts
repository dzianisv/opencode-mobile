// MathJax conversion + unified conversion/mount queue (issue #361, design
// docs/latex-math.md). This module's top level is pure: importing it does
// not load MathJax. The engine is lazy-required on first conversion, so
// chats without math never parse/execute it. No React Native imports, so
// the regression harness drives conversion and the queue under node --test.

import { parseMathSvg, type ParsedMathSvg } from "./math-svg"
import { MAX_INITIAL_VIEWS } from "../../lib/text-bounds"

export type MathResult =
  | { ok: true; parsed: ParsedMathSvg; svgChars: number }
  | { ok: false; svgChars: number }

// Per-formula mount overhead on top of parsed SVG nodes (MathView wrapper,
// fallback swap, copy chip on display) — grant cost is nodes + overhead,
// not nodes alone (design review note).
export const MATH_GRANT_OVERHEAD = 8
export function mathGrantCost(result: MathResult): number {
  return result.ok ? result.parsed.nodeCount + MATH_GRANT_OVERHEAD : 1 + MATH_GRANT_OVERHEAD
}

const CACHE_MAX_ENTRIES = 64
const CACHE_MAX_SVG_CHARS = 2 * 1024 * 1024
const MAX_PENDING = 256
const FRAME_CONVERSION_BUDGET_MS = 8

const cache = new Map<string, MathResult>()
let cacheSvgChars = 0

function cacheKey(tex: string, display: boolean): string {
  return `${display ? "d" : "i"}:${tex}`
}

export function peekMathCache(tex: string, display: boolean): MathResult | undefined {
  return cache.get(cacheKey(tex, display))
}

function storeCache(key: string, result: MathResult): void {
  const existing = cache.get(key)
  if (existing) cacheSvgChars -= existing.svgChars
  cache.delete(key)
  cache.set(key, result)
  cacheSvgChars += result.svgChars
  while (cache.size > CACHE_MAX_ENTRIES || cacheSvgChars > CACHE_MAX_SVG_CHARS) {
    const oldest = cache.keys().next().value as string | undefined
    if (oldest === undefined || oldest === key) break
    const evicted = cache.get(oldest)
    if (evicted) cacheSvgChars -= evicted.svgChars
    cache.delete(oldest)
  }
}

interface Engine {
  convert(tex: string, display: boolean): string
}

let engine: Engine | null = null
let engineFailed = false

declare const require: (path: string) => Record<string, unknown>

function loadEngine(): Engine | null {
  if (engine) return engine
  if (engineFailed) return null
  // React Native defines window.navigator without appVersion/userAgent;
  // MathJax's util/context.js calls appVersion.includes(...) at module
  // load and crashes the app on first conversion (emulator proof,
  // PR #364 run 49900273957). Shim the missing strings before requiring.
  const nav = (globalThis as unknown as { navigator?: Record<string, unknown> }).navigator
  if (nav) {
    for (const key of ["appVersion", "userAgent"]) {
      if (typeof nav[key] !== "string") {
        try {
          nav[key] = ""
        } catch {
          try {
            Object.defineProperty(nav, key, { value: "", configurable: true })
          } catch {
            // Non-extensible navigator: the require below will fail into
            // the catch and formulas render as source.
          }
        }
      }
    }
  }
  if (nav && (typeof nav.appVersion !== "string" || typeof nav.userAgent !== "string")) {
    // Shim could not be applied; requiring MathJax would crash at module
    // load. Fail closed to source fallback instead.
    engineFailed = true
    return null
  }
  try {
    // Pinned paths only (design "Metro, module resolution"): base + ams +
    // textmacros + boldsymbol. No html/require/autoload/newcommand/
    // noundefined/color — dangerous commands are undefined-control-
    // sequence merror nodes. (\operatorname is in ams, not a separate
    // package in 4.1.3; \boldsymbol is its own package — #361 follow-up.)
    const { mathjax } = require("@mathjax/src/js/mathjax.js") as {
      mathjax: {
        document: (html: string, opts: unknown) => { convert: (tex: string, opts: unknown) => unknown }
        asyncLoad?: (name: string) => unknown
        asyncIsSynchronous?: boolean
      }
    }
    const { TeX } = require("@mathjax/src/js/input/tex.js") as { TeX: new (opts: unknown) => unknown }
    const { SVG } = require("@mathjax/src/js/output/svg.js") as { SVG: new (opts: unknown) => unknown }
    const { liteAdaptor } = require("@mathjax/src/js/adaptors/liteAdaptor.js") as {
      liteAdaptor: () => { outerHTML: (node: unknown) => string }
    }
    const { RegisterHTMLHandler } = require("@mathjax/src/js/handlers/html.js") as {
      RegisterHTMLHandler: (adaptor: unknown) => void
    }
    require("@mathjax/src/js/input/tex/base/BaseConfiguration.js")
    require("@mathjax/src/js/input/tex/ams/AmsConfiguration.js")
    require("@mathjax/src/js/input/tex/textmacros/TextMacrosConfiguration.js")
    require("@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js")
    // Alphabet variants (\mathbb, \mathcal, \mathscr, \mathfrak, \mathsf,
    // \mathtt) live in the font's dynamic files, loaded on demand via
    // mathjax.asyncLoad; without it conversion throws a retry error and
    // the formula falls back to source (#361 follow-up). Synchronous
    // allowlist only: pinned literal requires (Metro bundles them,
    // execution stays lazy), anything else throws into the fallback.
    const dynamicFonts: Record<string, () => unknown> = {
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/double-struck.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/double-struck.js"),
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/calligraphic.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/calligraphic.js"),
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/script.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/script.js"),
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/fraktur.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/fraktur.js"),
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif.js"),
      "@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace.js": () =>
        require("@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace.js"),
    }
    mathjax.asyncLoad = (name: string) => {
      const load = dynamicFonts[name]
      if (!load) throw new Error(`math dynamic font not allowlisted: ${name}`)
      return load()
    }
    mathjax.asyncIsSynchronous = true
    const adaptor = liteAdaptor()
    RegisterHTMLHandler(adaptor)
    const doc = mathjax.document("", {
      InputJax: new TeX({ packages: ["base", "ams", "textmacros", "boldsymbol"], maxMacros: 100, maxBuffer: 4096 }),
      // linebreaks inline off: otherwise one formula splits into many
      // <svg> segments joined by <mjx-break> (design spike).
      OutputJax: new SVG({ fontCache: "local", linebreaks: { inline: false } }),
    })
    engine = {
      convert: (tex, display) =>
        adaptor.outerHTML(doc.convert(tex, { display, em: 16, ex: 8, containerWidth: 1280 })),
    }
    return engine
  } catch {
    engineFailed = true
    return null
  }
}

// Synchronous conversion (the queue budgets when it runs). Invalid TeX,
// merror output, parser rejection, and conversion throws all become
// { ok: false } — the caller renders the source as mono text.
export function convertMath(tex: string, display: boolean): MathResult {
  const key = cacheKey(tex, display)
  const hit = cache.get(key)
  if (hit) {
    // LRU touch.
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  let result: MathResult = { ok: false, svgChars: 0 }
  const loaded = loadEngine()
  if (loaded) {
    try {
      const html = loaded.convert(tex, display)
      if (!html.includes('data-mml-node="merror"')) {
        const parsed = parseMathSvg(html, display)
        if (parsed) result = { ok: true, parsed, svgChars: html.length }
        else result = { ok: false, svgChars: html.length }
      } else {
        result = { ok: false, svgChars: html.length }
      }
    } catch {
      result = { ok: false, svgChars: 0 }
    }
  }
  storeCache(key, result)
  return result
}

// --- View-budgeted mount queue (design N1) ---
// No MathView mounts its SVG tree synchronously — not on cache hit, not on
// conversion completion. Requests grant FIFO under a per-frame cap of
// MAX_INITIAL_VIEWS (300) granted nodes; a single formula over the cap (up
// to the 600-node parser cap + overhead) grants alone in its frame.
// Conversion is folded in under an 8 ms/frame JS budget; a completion's
// swap still waits for a node-cap grant, so completions never batch swaps
// by time.

type FrameScheduler = (callback: () => void) => void

const defaultScheduler: FrameScheduler = (callback) => {
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => void }).requestAnimationFrame
  if (raf) raf(callback)
  else setTimeout(callback, 16)
}

let scheduler: FrameScheduler = defaultScheduler

// Injectable scheduler so the harness drives frames manually and asserts
// per-frame grants.
export function setMathFrameScheduler(next: FrameScheduler | null): void {
  scheduler = next ?? defaultScheduler
}

interface MountRequest {
  tex: string
  display: boolean
  onGrant: (result: MathResult) => void
  cancelled: boolean
}

const pending: MountRequest[] = []
let frameScheduled = false

function scheduleFrame(): void {
  if (frameScheduled) return
  frameScheduled = true
  scheduler(() => {
    frameScheduled = false
    runFrame()
  })
}

function runFrame(): void {
  const frameStart = performance.now()
  let granted = 0
  let convertedThisFrame = 0
  while (pending.length > 0) {
    const head = pending[0]
    if (head.cancelled) {
      pending.shift()
      continue
    }
    let result = peekMathCache(head.tex, head.display)
    if (!result) {
      // Always convert the head when nothing has granted yet (progress
      // guarantee); after that, the 8 ms budget bounds conversion work.
      if (granted > 0 && performance.now() - frameStart > FRAME_CONVERSION_BUDGET_MS) break
      if (convertedThisFrame > 0 && performance.now() - frameStart > FRAME_CONVERSION_BUDGET_MS) break
      result = convertMath(head.tex, head.display)
      convertedThisFrame++
    }
    const cost = mathGrantCost(result)
    if (granted > 0 && granted + cost > MAX_INITIAL_VIEWS) break
    pending.shift()
    granted += cost
    head.onGrant(result)
    if (granted >= MAX_INITIAL_VIEWS) break
  }
  if (pending.some((request) => !request.cancelled)) scheduleFrame()
}

// Enqueue a typeset mount. Returns a cancel function (unmount drops a
// not-yet-granted request). Pending is capped at 256 FIFO: beyond the cap
// the newest request is not stored (bounded memory, no waiter list) and
// stays source until its next mount/render re-enqueues — the decided
// 256-cap waiter behavior.
export function requestMathMount(tex: string, display: boolean, onGrant: (result: MathResult) => void): () => void {
  if (pending.filter((request) => !request.cancelled).length >= MAX_PENDING) {
    return () => {}
  }
  const request: MountRequest = { tex, display, onGrant, cancelled: false }
  pending.push(request)
  scheduleFrame()
  return () => {
    request.cancelled = true
  }
}

export function pendingMathMounts(): number {
  return pending.filter((request) => !request.cancelled).length
}

// Test-only reset: clears cache + queue so harness cases are independent.
export function resetMathEngineForTests(): void {
  cache.clear()
  cacheSvgChars = 0
  pending.length = 0
  frameScheduled = false
}
