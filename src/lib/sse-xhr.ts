// XHR progressive-streaming transport for the opencode SSE event stream.
//
// Why XHR and not fetch (#336, Sentry OPENCODE-MOBILE-15): the previous
// transport used Expo's fetch module, whose NativeResponse is a SharedObject
// emitting `didReceiveResponseData` per network chunk. Each emission
// creates a JNI global ref (`make_global` in
// expo-modules-core's emitEventOnWeakJavaScriptObject) held until the JS
// thread drains an unbounded CallInvoker queue, retains the chunk bytes
// in a static Java map until conversion, and has no backpressure from
// the JS reader to the native pump. Under background + repeated
// TRIM_MEMORY_RUNNING_CRITICAL pressure that queue converts a stalled
// JS thread into a process abort (NewGlobalRef -> AddGlobalRef ->
// Runtime::Abort). The app's SSE stream was its only weak-object-path
// exposure, and no upstream fix bounds it on SDK 54.
//
// React Native's XMLHttpRequest (Networking module) delivers progress
// on the JS thread with no SharedObject emission and no per-chunk JNI
// global ref, so this transport removes the exposure entirely while
// keeping the stream (and the background notifications driven by it)
// alive. Semantics mirror the fetch transport it replaces: bounded
// dial, 45s idle watchdog reset by any progress data (heartbeat
// comments included), parent AbortSignal -> abort(), non-2xx ->
// apiErrorFor(status, ...) before any data is yielded, and a
// mid-stream network drop surfaces as a clean stream end.
import { SSE_DIAL_TIMEOUT_MS, SSE_IDLE_TIMEOUT_MS, SSE_MAX_BUFFER_CHARS } from "./sse"
import { apiErrorFor } from "./api-error"

/**
 * Bound on retained `responseText`. XHR keeps the full stream text for
 * the life of the request, so an unbounded stream would grow without
 * limit. At this many chars (counted at a frame boundary, see below)
 * the transport ends the stream cleanly; the events store's existing
 * reconnect loop redials and resyncs, exactly as for a normal stream
 * end.
 *
 * The limit sits just above the SSE parser's 4 Mi-char payload cap
 * (#331 §5) plus 512 Ki of prior stream traffic: the parser — not
 * the transport — must be the binding oversize bound, so any single
 * under-cap event direct-applies without a transport reconnect
 * cutting it mid-frame (the hp4b composition: subscribe frame +
 * heartbeats, then one multi-MiB event; prior traffic before such
 * an event is a subscribe frame plus heartbeats, far under the
 * 512 Ki headroom). Oversize events still drop at the parser's cap
 * crossing and reconcile via the oversize sentinel. ~4.72M chars
 * is ~9MB worst case UTF-16: heartbeat-only traffic (~13 chars
 * per 15s) never reaches it, and busy delta streaming reaches it
 * only after minutes of generation, so the reconnect cost (one
 * redial + resync) stays negligible while retained memory stays
 * bounded.
 */
export const SSE_BUFFER_RECONNECT_LIMIT_CHARS = SSE_MAX_BUFFER_CHARS + 512 * 1024

// Hard cap (soft limit + 512 Ki chars, applied in streamSseText): a
// single frame larger than the soft limit must not hold the stream
// open indefinitely waiting for a frame boundary. Past the hard cap
// the stream ends mid-frame; the partial frame is dropped and the
// post-reconnect resync recovers state — the same loss class as any
// mid-frame disconnect. When the end truncates a line the parser
// still holds, the generators yield the oversize-drop sentinel so
// the drop reconciles even before the reconnect resync runs (#331
// reconciliation amendment). The headroom past the soft limit only
// needs to cover one frame boundary search: any event that can
// direct-apply is under the parser's 4 Mi cap, so it completes
// (and the soft limit ends the stream at its line boundary) well
// before the hard cap. A wider hard cap only lets the native
// response buffer grow further behind a busy JS thread (harness
// hp4 Java/PSS peaks at the previous 2x cap).
export const SSE_BUFFER_HARD_LIMIT_CHARS = SSE_BUFFER_RECONNECT_LIMIT_CHARS + 512 * 1024

/** Minimal structural shape of XMLHttpRequest this transport needs. */
export interface SseXhrLike {
  open: (method: string, url: string) => void
  setRequestHeader: (name: string, value: string) => void
  send: () => void
  abort: () => void
  readonly readyState: number
  readonly status: number
  readonly responseText: string
  onreadystatechange: (() => void) | null
  onprogress: (() => void) | null
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
}

export interface SseTransportOptions {
  url: string
  headers: Record<string, string>
  signal?: AbortSignal
  // Seams for the Node integration harness, which has no platform
  // XMLHttpRequest. Production callers omit them and get the platform
  // XMLHttpRequest and the SSE_* bounds.
  createXhr?: () => SseXhrLike
  dialTimeoutMs?: number
  idleTimeoutMs?: number
  bufferLimitChars?: number
}

function defaultXhr(): SseXhrLike {
  const ctor = (globalThis as { XMLHttpRequest?: new () => SseXhrLike }).XMLHttpRequest
  if (!ctor) throw new Error("XMLHttpRequest is not available in this environment")
  return new ctor()
}

// UTF-16 high surrogate (first half of an astral character). The
// platform decoder delivers whole code units, but a surrogate pair
// can still split across two progress events; holding a trailing
// high surrogate back until the next slice keeps the parser input
// identical to the old TextDecoder({stream: true}) output.
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/**
 * Stream SSE text incrementally: yields each new `responseText` slice
 * as progress arrives, ready for `SSEParser.push()`. Ends cleanly
 * (generator return) on stream close, parent abort, mid-stream
 * network drop, and buffer-limit reconnect; throws on dial timeout,
 * idle timeout, pre-headers network failure, and non-2xx status.
 */
export async function* streamSseText(options: SseTransportOptions): AsyncGenerator<string> {
  const dialMs = options.dialTimeoutMs ?? SSE_DIAL_TIMEOUT_MS
  const idleMs = options.idleTimeoutMs ?? SSE_IDLE_TIMEOUT_MS
  const limit = options.bufferLimitChars ?? SSE_BUFFER_RECONNECT_LIMIT_CHARS
  const hardLimit = limit + 512 * 1024
  const signal = options.signal
  if (signal?.aborted) return

  const xhr = (options.createXhr ?? defaultXhr)()
  const queue: string[] = []
  let offset = 0
  let headersOk = false
  let settled = false
  let failure: Error | null = null
  let parentAborted = false
  // Monotonic clock for all elapsed-time derivations (idle watchdog,
  // dial wait sizing): performance.now() never steps with wall-clock
  // adjustments, so a backward NTP/manual step cannot delay dead-stream
  // detection and a forward step cannot drop a healthy stream. The dial
  // setTimeout itself is duration-based and unchanged.
  let lastProgressAt = performance.now()
  const dialDeadline = lastProgressAt + dialMs
  let dialTimer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | null = null

  const notify = () => {
    const pending = wake
    wake = null
    pending?.()
  }

  const settle = (error: Error | null) => {
    if (settled) return
    settled = true
    failure = error
    notify()
  }

  // Status is only meaningful once headers arrive (readyState >= 2).
  // A non-2xx settles with the same apiErrorFor the fetch transport
  // threw, before any slice is yielded. 204 mirrors the fetch path's
  // null-body throw: an SSE endpoint answering No Content has no
  // stream to read.
  const checkHeaders = (): boolean => {
    if (headersOk || settled) return headersOk
    if (xhr.readyState < 2) return false
    const status = xhr.status
    if (status === 0) {
      settle(new Error("Network request failed"))
      xhr.abort()
      return false
    }
    if (status < 200 || status >= 300 || status === 204) {
      settle(apiErrorFor(status, `Failed to connect to event stream: ${status}`))
      xhr.abort()
      return false
    }
    headersOk = true
    clearTimeout(dialTimer)
    lastProgressAt = performance.now()
    return true
  }

  const takeSlice = (final: boolean) => {
    const text = xhr.responseText
    if (text.length <= offset) return
    // Any growth is progress data (heartbeat bytes included) and
    // resets the idle watchdog, even if the new tail is a held-back
    // surrogate half.
    lastProgressAt = performance.now()
    let end = text.length
    if (!final && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1
    if (end <= offset) return
    const slice = text.slice(offset, end)
    offset = end
    queue.push(slice)
    if (final) return
    // A slice ending in "\n" leaves the parser with no held partial
    // line, so ending the stream here drops nothing. Past the hard
    // limit, end regardless (see the hard-cap note above).
    if (offset >= hardLimit || (offset >= limit && slice.endsWith("\n"))) {
      console.log(`[SSE] buffered ${offset} chars — reconnecting to bound stream memory`)
      settle(null)
      xhr.abort()
      return
    }
    notify()
  }

  xhr.onreadystatechange = () => {
    if (settled) return
    // Deliberately no slice at readyState 4: on a network error RN's
    // XMLHttpRequest overwrites responseText with the error string and
    // dispatches readystatechange(DONE) before error, so slicing here
    // would yield the error text as SSE data (a spurious liveness
    // upstream). On success, load dispatches synchronously right after
    // readystatechange(DONE) and onload's takeSlice(true) takes the
    // identical final slice; on error, onerror settles the clean end
    // with no slice. checkHeaders() still runs at DONE so status-0 /
    // non-2xx responses settle here.
    checkHeaders()
  }
  xhr.onprogress = () => {
    if (settled) return
    if (!checkHeaders()) return
    takeSlice(false)
  }
  xhr.onload = () => {
    if (settled) return
    if (!checkHeaders()) return
    takeSlice(true)
    settle(null)
  }
  xhr.onerror = () => {
    if (settled) return
    // Before headers this is a dial failure (the fetch transport
    // rejected the dial the same way). After headers the stream
    // dropped mid-flight, which the fetch transport surfaced as a
    // clean stream end — do the same.
    settle(headersOk ? null : new Error("Network request failed"))
  }
  xhr.onabort = () => {
    if (settled) return
    settle(null)
  }

  const onParentAbort = () => {
    parentAborted = true
    settle(null)
    xhr.abort()
  }
  signal?.addEventListener("abort", onParentAbort)

  try {
    xhr.open("GET", options.url)
    for (const [name, value] of Object.entries(options.headers)) {
      xhr.setRequestHeader(name, value)
    }
    dialTimer = setTimeout(() => {
      if (settled || headersOk) return
      settle(new Error(`SSE dial timed out after ${dialMs / 1000}s — server not responding`))
      xhr.abort()
    }, dialMs)
    xhr.send()

    while (true) {
      while (queue.length > 0) {
        const slice = queue.shift() as string
        yield slice
        if (parentAborted) return
      }
      if (parentAborted) return
      if (settled) {
        if (failure) throw failure
        return
      }
      const now = performance.now()
      const idleRemaining = idleMs - (now - lastProgressAt)
      if (headersOk && idleRemaining <= 0) {
        console.warn(`[SSE] no data for ${idleMs / 1000}s (server heartbeats every 15s) — dropping dead stream`)
        settle(new Error("Event stream idle — no heartbeat received"))
        xhr.abort()
        continue
      }
      const waitMs = Math.max(headersOk ? idleRemaining : dialDeadline - now, 1)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  } finally {
    clearTimeout(dialTimer)
    signal?.removeEventListener("abort", onParentAbort)
    xhr.onreadystatechange = null
    xhr.onprogress = null
    xhr.onload = null
    xhr.onerror = null
    xhr.onabort = null
    if (!settled) xhr.abort()
  }
}
