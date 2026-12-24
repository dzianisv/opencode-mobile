// Pure, transport-agnostic Server-Sent Events framing for the opencode event stream.
// Extracted from sdk.ts so the chunk-buffering rules — which are easy to get wrong when
// a single event is split across two network reads — are unit-testable without a socket.

/**
 * Type of the liveness-only event the SDK event generators yield when a chunk
 * arrives carrying no session event (subscribe frame, heartbeat comment).
 * A healthy but idle server never emits a session event, so without this the
 * events store could never observe that the stream is live (#189/#186
 * Finding 1). Carries no payload: the store treats it as proof of bytes on
 * the wire and skips dispatch. Fits the shared `Event {type, properties}`
 * shape, so both the v1 and v2 generators can yield it.
 */
export const SSE_LIVENESS_EVENT_TYPE = "sse.liveness"

/**
 * Type of the sentinel the SDK generators yield when an oversize event was
 * dropped (#331 byte-bound fix, design §5): the parser buffer cap or a
 * payload CappedParseError dropped an event, so the events store must run
 * the full reconnect-resync set to reconcile. Carries no payload.
 */
export const SSE_OVERSIZE_DROPPED_EVENT_TYPE = "sse.oversize-dropped"

/** Parser incomplete-line buffer cap: 4 Mi chars (design §0A row 11). */
export const SSE_MAX_BUFFER_CHARS = 4 * 1024 * 1024

/**
 * Bound on the SSE dial (headers must arrive within this long). The 45s idle
 * watchdog only wraps `reader.read()` AFTER headers arrive, so a black-holed
 * dial would otherwise park the reconnect loop forever — `attemptInFlight`
 * never clears and `reconnectNow()` no-ops (Finding 2). The events store's
 * stale-connecting rescue keys off this same constant, so the two bounds
 * cannot drift apart.
 */
export const SSE_DIAL_TIMEOUT_MS = 15_000

/**
 * A `live` stream with no byte for this long is stale — a half-open socket
 * after a network change, where the 45s idle watchdog has not fired yet.
 * The events store lets `reconnectNow()` rescue a stale-live stream at this
 * bound instead of waiting out the watchdog. Two missed v2 heartbeats
 * (15s interval); well under the 45s watchdog.
 */
export const SSE_STALE_LIVE_MS = 30_000

export interface SSEPushResult {
  payloads: string[]
  /** True when this push dropped an oversize event (once per dropped event). */
  oversizeDropped: boolean
}

/**
 * Idle bound on an established stream: the server emits an SSE comment
 * frame (`: heartbeat`) every 15s, so any bytes on the wire prove the
 * connection is alive. 45s of total silence means the stream is dead —
 * the usual case after Android backgrounds/freezes the app, where the
 * socket goes half-open and reads hang forever instead of reporting a
 * close. The XHR transport (sse-xhr.ts) tracks the last-progress time
 * against this bound and drops the stream so the reconnect loop redials.
 */
export const SSE_IDLE_TIMEOUT_MS = 45_000

export class SSEParser {
  // Current incomplete line, held as segments so a huge chunk never
  // materializes as one giant buffer string: retained line chars stay
  // <= cap + one segment, and oversize lines drop their segments the
  // moment the cap is crossed.
  private lineParts: string[] = []
  private lineLength = 0
  private discarding = false
  // In discard mode: whether the current line is still blank ("" or
  // "\r" only) — a blank line ends the discarded event. The byte-level
  // scan (pushBytes) tracks the same state as length + first-byte-CR.
  private discardLineBlank = true
  private discardLineLen = 0
  private discardLineFirstCR = false

  /**
   * Feed one decoded text chunk. Returns the `data:` payloads (as raw
   * strings) that completed within this chunk plus whether an oversize
   * event was dropped. A partial trailing line is retained and prepended
   * to the next chunk. The `[DONE]` sentinel and empty payloads are
   * filtered out. Lines that are not `data:` frames (comments, `event:`,
   * blanks) are ignored. Callers capped-parse the returned strings.
   *
   * Oversize rule (#331 §5): a `data:` payload past 4 Mi chars (or an
   * incomplete line already past it) drops that event and enters
   * discard-until-blank-line mode; recovery at the next event boundary is
   * exact. Dropped events reconcile via the oversize sentinel resync.
   */
  push(chunk: string): SSEPushResult {
    const out: string[] = []
    let oversizeDropped = false
    let pos = 0

    while (pos < chunk.length) {
      const nl = chunk.indexOf("\n", pos)
      const segEnd = nl === -1 ? chunk.length : nl

      if (this.discarding) {
        if (this.discardLineBlank && segEnd > pos) {
          // Blank only if the whole segment is a lone "\r".
          this.discardLineBlank = segEnd - pos === 1 && chunk[pos] === "\r"
        }
      } else if (segEnd > pos) {
        const seg = chunk.slice(pos, segEnd)
        this.lineParts.push(seg)
        this.lineLength += seg.length
        // Incomplete-line cap ("data: " prefix rides on top of the
        // payload cap): drop now instead of buffering the event's
        // full size.
        if (this.lineLength > SSE_MAX_BUFFER_CHARS + 6) {
          this.lineParts = []
          this.lineLength = 0
          this.discarding = true
          this.discardLineBlank = false
          this.discardLineLen = 2
          this.discardLineFirstCR = false
          oversizeDropped = true
        }
      }

      if (nl === -1) break

      // Line complete.
      if (this.discarding) {
        if (this.discardLineBlank) this.discarding = false
      } else {
        const line = this.lineParts.length === 1 ? this.lineParts[0] : this.lineParts.join("")
        if (line.startsWith("data: ")) {
          const data = line.slice(6)
          if (data.length > SSE_MAX_BUFFER_CHARS) {
            oversizeDropped = true
            this.discarding = true
          } else if (data && data !== "[DONE]") {
            out.push(data)
          }
        }
      }
      this.lineParts = []
      this.lineLength = 0
      this.discardLineBlank = true
      this.discardLineLen = 0
      this.discardLineFirstCR = false
      pos = nl + 1
    }

    return { payloads: out, oversizeDropped }
  }

  /** Whether the parser is discarding an oversize event. */
  get discardingOversize(): boolean {
    return this.discarding
  }

  /**
   * Whether the parser holds an unterminated line with content (a lone
   * trailing CR from a CRLF split across chunks does not count). At
   * stream end this means an event was truncated mid-line — by a
   * mid-frame transport end or a dropped connection — and never
   * reported as oversize, so generators yield the oversize-drop
   * sentinel to reconcile via resync instead of losing it silently
   * (#331 reconciliation amendment). False while discarding: that
   * drop already reported at cap crossing.
   */
  get hasUnterminatedLine(): boolean {
    if (this.discarding || this.lineLength === 0) return false
    if (this.lineLength === 1 && this.lineParts[0] === "\r") return false
    return true
  }

  /**
   * Feed raw transport bytes. While discarding an oversize event, scan
   * bytes for the blank-line boundary WITHOUT decoding (UTF-8 never
   * embeds 0x0A/0x0D inside multibyte sequences, so byte-level line
   * detection is exact) — decoding 50 MiB of discard-bound text is
   * what lets the native stream buffer balloon behind a slow JS
   * consumer. Callers pass bounded slices (256 KiB).
   */
  pushBytes(bytes: Uint8Array, decode: (b: Uint8Array) => string): SSEPushResult {
    if (!this.discarding) return this.push(decode(bytes))
    // indexOf jumps between newlines (native speed). A line is blank
    // iff its bytes are empty or a lone CR; track length (capped at 2)
    // and first-byte-is-CR across slices.
    let pos = 0
    for (;;) {
      const nl = bytes.indexOf(10, pos)
      const segEnd = nl === -1 ? bytes.length : nl
      if (segEnd > pos) {
        if (this.discardLineLen === 0) this.discardLineFirstCR = bytes[pos] === 13
        this.discardLineLen = Math.min(2, this.discardLineLen + (segEnd - pos))
      }
      if (nl === -1) break
      const blank = this.discardLineLen === 0 || (this.discardLineLen === 1 && this.discardLineFirstCR)
      this.discardLineLen = 0
      this.discardLineFirstCR = false
      if (blank) {
        this.discarding = false
        return this.push(decode(bytes.subarray(nl + 1)))
      }
      pos = nl + 1
    }
    return { payloads: [], oversizeDropped: false }
  }
}

/**
 * Coalescing oversize-resync runner (design §5): a drop during a running
 * resync re-runs the set once. Pure and injectable so the sentinel wiring
 * is unit-testable without the RN stores.
 */
export function createOversizeResync(deps: {
  resyncBusySessions: () => Promise<unknown>
  refreshAllPending: () => Promise<unknown>
  refreshCurrentSession: () => Promise<unknown>
}): () => void {
  let pending = false
  let dirty = false
  const run = async (): Promise<void> => {
    if (pending) {
      dirty = true
      return
    }
    pending = true
    try {
      // A failed reconcile (transport wedge while huge bodies stream)
      // must not lose the resync: retry the set a bounded number of
      // times before giving up until the next drop.
      for (let attempt = 0; ; attempt++) {
        dirty = false
        const results = await Promise.allSettled([
          deps.resyncBusySessions(),
          deps.refreshAllPending(),
          deps.refreshCurrentSession(),
        ])
        const failed = results.some((r) => r.status === "rejected")
        if (!failed && !dirty) break
        if (attempt >= 3 && !dirty) break
        if (failed && attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    } finally {
      pending = false
    }
  }
  return () => {
    void run()
  }
}
