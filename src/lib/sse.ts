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

export class SSEParser {
  private buffer = ""
  private discarding = false

  /**
   * Feed one decoded text chunk. Returns the `data:` payloads (as raw
   * strings) that completed within this chunk plus whether an oversize
   * event was dropped. A partial trailing line is retained and prepended
   * to the next chunk. The `[DONE]` sentinel and empty payloads are
   * filtered out. Lines that are not `data:` frames (comments, `event:`,
   * blanks) are ignored. Callers capped-parse the returned strings.
   *
   * Oversize rule (#331 §5): an incomplete-line buffer past 4 Mi chars, or
   * a completed `data:` line past 4 Mi chars, drops that event and enters
   * discard-until-blank-line mode; recovery at the next event boundary is
   * exact. Dropped events reconcile via the oversize sentinel resync.
   */
  push(chunk: string): SSEPushResult {
    let oversizeDropped = false
    this.buffer += chunk

    // Incomplete-line cap: no newline in sight and the held line is already
    // past the cap — the event can never be delivered, drop it now instead
    // of buffering to the event's full size.
    if (!this.discarding && this.buffer.length > SSE_MAX_BUFFER_CHARS && !this.buffer.includes("\n")) {
      this.buffer = ""
      this.discarding = true
      oversizeDropped = true
      return { payloads: [], oversizeDropped }
    }

    const lines = this.buffer.split("\n")
    // The last element is whatever came after the final newline — possibly an
    // incomplete line. Hold it until the next chunk completes it.
    this.buffer = lines.pop() ?? ""

    const out: string[] = []
    for (const line of lines) {
      if (this.discarding) {
        if (line === "" || line === "\r") this.discarding = false
        continue
      }
      if (line.startsWith("data: ")) {
        const data = line.slice(6)
        if (data.length > SSE_MAX_BUFFER_CHARS) {
          oversizeDropped = true
          this.discarding = true
          continue
        }
        if (data && data !== "[DONE]") out.push(data)
      }
    }

    // The held partial line may itself have crossed the cap within this
    // chunk (complete lines were processed, the tail is one huge line).
    if (!this.discarding && this.buffer.length > SSE_MAX_BUFFER_CHARS) {
      this.buffer = ""
      this.discarding = true
      oversizeDropped = true
    }

    return { payloads: out, oversizeDropped }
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
      do {
        dirty = false
        await Promise.allSettled([deps.resyncBusySessions(), deps.refreshAllPending(), deps.refreshCurrentSession()])
      } while (dirty)
    } finally {
      pending = false
    }
  }
  return () => {
    void run()
  }
}
