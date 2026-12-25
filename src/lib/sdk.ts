// SDK client wrapper for React Native — opencode v2 server API.
// We create our own lightweight client that mirrors the opencode SDK patterns
// but works in React Native environment
// Guarded API reads use expo/fetch streaming (bounded capped parse, #331
// §1.6); the SSE stream uses XHR progressive streaming (sse-xhr.ts, #336)
// with the #331 parser cap on top.
//
// v2 notes (see docs/v2-api-map.md): every endpoint lives under /api/, list
// responses are {data, cursor} envelopes, SSE emits typed execution events,
// and location scoping travels as a `location[directory]` query param (the
// legacy x-opencode-directory header still works, so headers.ts is unchanged).
// All v2 -> internal-shape conversion lives in v2-shape.ts so it stays
// unit-testable outside RN.
import { fetch as expoFetch } from "expo/fetch"
import { buildRequestHeaders } from "./headers"
import { SSEParser, SSE_LIVENESS_EVENT_TYPE, SSE_OVERSIZE_DROPPED_EVENT_TYPE } from "./sse"
import { streamSseText } from "./sse-xhr"
import { CappedParseError, parseCappedStream, parseCappedString, type TargetScope } from "./capped-json"
import {
  ERROR_TEXT_SLICE,
  ResponseTooLargeError,
  cappedBodyChunks,
  readTextCapped,
  readTextPrefix,
  setGuardedFetchImpl,
  withGuardedFetch,
} from "./guarded-fetch"
import { enforcePageBudget } from "./message-merge"
import { apiErrorFor, isAuthStatus } from "./api-error"
import { loadSessionList } from "./session-list"
import type { FileRoot } from "./file-roots"
import { createV1Client } from "./sdk-v1"
import { detectServerApi, type ProbeRequest, type ServerApi, type ServerIdentity } from "./api-detect"
import {
  formAnswerFromFields,
  pendingRequestInfo,
  rememberForm,
  rememberPermissionRequest,
  shapeV2Row,
  toAgent,
  toCommand,
  toFileEntries,
  toPermissionRequest,
  toProject,
  toProviderCatalog,
  toQuestionRequest,
  toSession,
  V2EventTranslator,
  type V2AgentInfo,
  type V2CommandInfo,
  type V2FormInfo,
  type V2FsEntry,
  type V2LocationRef,
  type V2Message,
  type V2ModelInfo,
  type V2PermissionRequest,
  type V2ProjectInfo,
  type V2ProviderInfo,
  type V2RawEvent,
  type V2SessionInfo,
} from "./v2-shape"

export { ApiAuthError, isAuthError } from "./api-error"

// Guarded transport (#331 §1.6): every API body rides expo/fetch streaming.
setGuardedFetchImpl(expoFetch as unknown as (url: string, init?: RequestInit) => Promise<Response>)

export interface ClientConfig {
  baseUrl: string
  directory?: string
  auth?: {
    username: string
    password: string
  }
  // Which server API this connection speaks, as recorded by probeServer().
  // Omitted means "v2" (today's behaviour); "v1" routes to the legacy client in
  // sdk-v1.ts, which speaks the pre-1.19 routes (/session, /global/event,
  // /question, /permission) that the v2 server no longer serves.
  api?: ServerApi
}

export interface Session {
  id: string
  slug: string
  projectID: string
  directory: string
  parentID?: string
  title: string
  version: string
  share?: { url: string }
  // Carried from V2SessionInfo so the subagent surface (#187) can show the
  // child agent/model without a per-child fetch. Absent on v1/legacy servers.
  agent?: string
  model?: { providerID: string; modelID: string }
  // Cumulative session usage from the v2 server (session info +
  // session.usage.updated): cost is the server session total the stats UI
  // prefers over summing messages (#343). Absent on v1/legacy servers.
  cost?: number
  tokens?: {
    input: number
    output: number
    reasoning?: number
    cache?: { read: number; write: number }
  }
  time: {
    created: number
    updated: number
    compacting?: number
    archived?: number
    // Present when the server marks the session finished. The server does not
    // populate it on every response (OQ3) — a cold-loaded child without it
    // reads Idle until a live busy -> idle transition is observed.
    idle?: number
  }
  summary?: {
    additions: number
    deletions: number
    files: number
  }
  // Present while a message (and everything after it) is pending revert —
  // v2 keeps the staged boundary until the next prompt commits it or
  // session.unrevert (DELETE revert) discards it.
  revert?: {
    messageID: string
    partID?: string
  }
}

export interface Message {
  id: string
  sessionID: string
  role: "user" | "assistant"
  parentID?: string
  time: {
    created: number
    completed?: number
  }
  // User message fields
  agent?: string
  model?: { providerID: string; modelID: string }
  // Assistant message fields
  modelID?: string
  providerID?: string
  cost?: number
  tokens?: {
    input: number
    output: number
    reasoning?: number
    cache?: { read: number; write: number }
  }
  error?: { message: string }
  finish?: string
}

// API returns messages with parts embedded
export interface MessageWithParts {
  info: Message
  parts: Part[]
  /** Parts dropped by the 256-parts cap / page ladder at shaping (#331). */
  droppedPartCount?: number
}

// Bounded message paging (#331): `limit` counts chat (user/assistant)
// messages and is always required — there is no unbounded fetch. The
// v1 client in sdk-v1.ts implements the same contract.
export interface MessagesPageParams {
  limit: number
  cursor?: string
  // v2 anchor re-derivation inputs (design N4): when a cursor page comes
  // back empty (deleted cursor anchor), paging restarts from the latest
  // page until the page containing `anchorID` (the oldest loaded real
  // message) is found. `loadedChatCount` scales the raw-page cap.
  anchorID?: string
  loadedChatCount?: number
  // v1 fallback load-older only (#331 §4): ids already loaded; fetched
  // copies shape to id+time carriers inside the `win:` branch.
  loadedIDs?: ReadonlySet<string>
}

export interface MessagesPageResult {
  /** Chat messages, oldest-first. May exceed `limit` by less than one
   *  raw page: whole raw pages are returned, never truncated (N4). */
  messages: MessageWithParts[]
  nextCursor: string | null
}

export function clampPageLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 25
  return Math.max(1, Math.min(200, Math.floor(limit)))
}

export interface Part {
  id: string
  sessionID?: string
  messageID: string
  type:
    | "text"
    | "reasoning"
    | "tool"
    | "file"
    | "snapshot"
    | "patch"
    | "step-start"
    | "step-finish"
    | "subtask"
    | "retry"
    | "compaction"
    | "agent"
  // Text / reasoning part
  text?: string
  // Tool part
  tool?: string
  callID?: string
  state?: {
    status: "pending" | "running" | "completed" | "error"
    input?: unknown
    output?: unknown
    title?: string
    error?: { message: string }
    time?: { start?: number; end?: number }
  }
  // Timing
  time?: { start?: number; end?: number }
  // File part
  mime?: string
  url?: string
  filename?: string
  // Byte-bound truncation marker (#331): retained primary string is
  // head+tail concatenated; renderers insert the marker at headChars.
  truncated?: {
    originalBytes: number
    headChars?: number
    stub?: boolean
    inputTruncated?: boolean
    droppedNodes?: number
  }
}

export interface Agent {
  name: string
  description?: string
  mode: "subagent" | "primary" | "all"
  native?: boolean
  hidden?: boolean
  topP?: number
  temperature?: number
  color?: string
  model?: { modelID: string; providerID: string }
  prompt?: string
  options: Record<string, unknown>
  steps?: number
}

export interface Command {
  name: string
  description?: string
  agent?: string
  model?: string
  mcp?: boolean
  template: string
  subtask?: boolean
  hints: string[]
}

export interface Project {
  id: string
  name?: string
  path: {
    cwd: string
    root: string
    absolute: string
  }
}

export interface FileEntry {
  name: string
  path: string
  absolute: string
  type: "file" | "directory"
  ignored: boolean
}

export interface Event {
  type: string
  properties: Record<string, unknown>
}

export interface HealthResponse {
  healthy: boolean
  version: string
}

const REQUEST_TIMEOUT_MS = 30_000
// Message pages can carry 100 MiB parts: transfer + capped parse on a
// slow device legitimately exceeds the general request timeout. The
// time-to-marker bounds are asserted separately (harness A7).
// Message-page bodies can legitimately exceed 100 MB (a single
// capped huge part); the bound is a stall guard for the whole
// page fetch, sized for slow links streaming such bodies.
const PAGE_TIMEOUT_MS = 300_000

// Thrown by request() on a non-2xx, non-auth response. Carries the HTTP status
// so callers can distinguish e.g. 404 (older server, endpoint missing) or 409
// (session busy) from other failures without parsing the message string.
export class ApiError extends Error {
  status: number
  constructor(status: number, body: string) {
    super(`API Error: ${status} - ${body}`)
    this.name = "ApiError"
    this.status = status
  }
}

function createHeaders(config: ClientConfig): HeadersInit {
  return buildRequestHeaders(config)
}

// v2 location-scoped endpoints take the directory as a bracketed query param:
// `location[directory]=/path/to/dir` (verified against a live v2 server).
function locationQuery(directory?: string): string {
  return directory ? `location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ""
}

function appendQuery(path: string, query: string): string {
  if (!query) return path
  return `${path}${path.includes("?") ? "&" : "?"}${query}`
}

// `timeoutMs` lets specific callers (e.g. the onboarding health-check) fail
// faster than the general REQUEST_TIMEOUT_MS used by real session calls.
// Leave it unset to get the default.
async function request<T>(
  config: ClientConfig,
  path: string,
  options: RequestInit = {},
  timeoutMs?: number,
): Promise<T> {
  const url = `${config.baseUrl}${path}`
  const headers = { ...createHeaders(config), ...options.headers }
  // Guarded read (#331 §1.5/§1.6): body-spanning timer, 16 MiB capped
  // success body, 64 KiB error prefix (8 Ki retained in the message).
  return withGuardedFetch(url, { ...options, headers }, timeoutMs ?? REQUEST_TIMEOUT_MS, async (response) => {
    if (!response.ok) {
      const error = (await readTextPrefix(response)).slice(0, ERROR_TEXT_SLICE)
      const message = `API Error: ${response.status} - ${error}`
      throw isAuthStatus(response.status) ? apiErrorFor(response.status, message) : new ApiError(response.status, message)
    }
    // Several v2 endpoints answer 204/empty (model/agent selection, form &
    // permission replies) — parsing "" as JSON would throw.
    const body = await readTextCapped(response)
    if (!body) return undefined as T
    return JSON.parse(body) as T
  })
}

// Capped-parse variant for payloads that can carry hostile bulk strings
// (permission/question lists with multi-MiB metadata blobs, #331 §5):
// the tokenizer windows content strings instead of retaining them whole.
async function requestCapped<T>(config: ClientConfig, path: string, options: RequestInit = {}): Promise<T> {
  const url = `${config.baseUrl}${path}`
  const headers = { ...createHeaders(config), ...options.headers }
  return withGuardedFetch(url, { ...options, headers }, REQUEST_TIMEOUT_MS, async (response) => {
    if (!response.ok) {
      const error = (await readTextPrefix(response)).slice(0, ERROR_TEXT_SLICE)
      const message = `API Error: ${response.status} - ${error}`
      throw isAuthStatus(response.status) ? apiErrorFor(response.status, message) : new ApiError(response.status, message)
    }
    const body = await readTextCapped(response)
    if (!body) return undefined as T
    return parseCappedString(body).value as T
  })
}

function createV2Client(config: ClientConfig) {
  // Normalize once: a trailing slash on baseUrl (e.g. pasted into Advanced
  // mode or the Edit screen) would otherwise survive into every
  // `${config.baseUrl}${path}` concatenation below as a double slash, which
  // every request then fails against (while the diagnostics probe, which
  // reconstructs a clean URL, reports "works now"). A bare URL with no
  // trailing slash is untouched.
  config = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") }
  const translator = new V2EventTranslator()
  const loc = () => locationQuery(config.directory)

  const getSession = async (sessionID: string): Promise<Session> => {
    const body = await request<{ data: V2SessionInfo }>(config, `/api/session/${sessionID}`)
    return toSession(body.data)
  }

  // Bounded chat-page fetch (#331). `limit` counts chat messages:
  // toMessageWithParts drops non-chat markers after paging, so raw
  // pages can yield zero chat messages. This loop follows bounded
  // raw pages (size max(limit, 50), clamped to 200; at most 50 raw
  // pages, scaled up for anchor re-derivation) until `limit` chat
  // messages are collected or the timeline is exhausted. Whole raw
  // pages are returned, never truncated — the cursor encodes the
  // last raw row, so truncating would skip rows forever (N4).
  // First page: order=desc&limit=N. Follow-ups: cursor+limit (v2
  // rejects order+cursor); a 400 on cursor+limit retries cursor-only
  // for older v2 servers. An empty raw page means exhaustion (the
  // server sends `next` on every non-empty page).
  interface RawPageResult {
    rows: MessageWithParts[]
    nextCursor: string | null
    rowCount: number
    bytesRead: number
    anchorFound: boolean
    newest: { time: number; id: string } | null
    oldest: { time: number; id: string } | null
  }

  // One raw page through the capped streaming parser (#331 §1.1): rows
  // shape as they stream (page ladder incremental), pre-anchor rows are
  // counted and discarded in anchor mode, and the envelope cursor is
  // read after the stream completes.
  const fetchRawPage = async (
    sessionID: string,
    path: string,
    opts?: { anchorID?: string; target?: TargetScope },
  ): Promise<RawPageResult> => {
    const url = `${config.baseUrl}${path}`
    const headers = createHeaders(config)
    try {
      return await withGuardedFetch(url, { headers }, PAGE_TIMEOUT_MS, async (response) => {
        if (!response.ok) {
          const error = (await readTextPrefix(response)).slice(0, ERROR_TEXT_SLICE)
          const message = `API Error: ${response.status} - ${error}`
          throw isAuthStatus(response.status) ? apiErrorFor(response.status, message) : new ApiError(response.status, message)
        }
        const rows: MessageWithParts[] = []
        let anchorFound = !opts?.anchorID
        let newest: RawPageResult["newest"] = null
        let oldest: RawPageResult["oldest"] = null
        const result = await parseCappedStream(cappedBodyChunks(response), {
          target: opts?.target,
          onMessageRow: (row, trunc) => {
            const raw = row as V2Message
            const key = { time: raw.time?.created ?? 0, id: raw.id }
            if (!newest || key.time > newest.time || (key.time === newest.time && key.id > newest.id)) newest = key
            if (!oldest || key.time < oldest.time || (key.time === oldest.time && key.id < oldest.id)) oldest = key
            if (!anchorFound) {
              if (raw.id === opts?.anchorID) anchorFound = true
              return
            }
            const isTarget = opts?.target?.messageID === raw.id
            const shaped = shapeV2Row(raw, trunc, {
              targetMessage: isTarget,
              targetPartID: isTarget ? opts?.target?.partID : undefined,
            })
            if (shaped) {
              rows.push(shaped)
              const capped = enforcePageBudget(rows, opts?.target?.messageID)
              rows.splice(0, rows.length, ...capped)
            }
          },
        })
        const cursor = (result.value as { cursor?: { next?: string | null } } | null)?.cursor
        return {
          rows,
          nextCursor: cursor?.next ?? null,
          rowCount: result.rowCount,
          bytesRead: result.bytesRead,
          anchorFound,
          newest,
          oldest,
        }
      })
    } catch (err) {
      if (err instanceof ResponseTooLargeError) throw new Error("response too large")
      if (err instanceof CappedParseError) throw new Error(`Failed to parse messages page: ${err.kind}`)
      throw err
    }
  }

  const fetchMessagesPage = async (sessionID: string, params: MessagesPageParams): Promise<MessagesPageResult> => {
    const limit = clampPageLimit(params.limit)
    const rawSize = Math.min(200, Math.max(limit, 50))
    let cursorOnly = false
    const fetchRaw = async (cursor: string | null, anchorID?: string): Promise<RawPageResult> => {
      if (cursor === null) {
        return fetchRawPage(sessionID, `/api/session/${sessionID}/message?order=desc&limit=${rawSize}`, { anchorID })
      }
      if (!cursorOnly) {
        try {
          return await fetchRawPage(
            sessionID,
            `/api/session/${sessionID}/message?cursor=${encodeURIComponent(cursor)}&limit=${rawSize}`,
            { anchorID },
          )
        } catch (err) {
          if ((err as { status?: number })?.status !== 400) throw err
          cursorOnly = true
        }
      }
      return fetchRawPage(sessionID, `/api/session/${sessionID}/message?cursor=${encodeURIComponent(cursor)}`, { anchorID })
    }

    const collected: MessageWithParts[] = []
    let cursor: string | null = params.cursor ? params.cursor : null
    let nextCursor: string | null = null
    const cap = params.anchorID
      ? Math.max(50, Math.ceil((params.loadedChatCount ?? 0) / rawSize) + 10)
      : 50

    const collectFrom = async (startCursor: string | null, budget: number): Promise<void> => {
      cursor = startCursor
      nextCursor = null
      for (let page = 0; page < budget; page++) {
        const body = await fetchRaw(cursor)
        if (body.rowCount === 0) {
          nextCursor = null
          return
        }
        collected.push(...body.rows)
        const capped = enforcePageBudget(collected)
        collected.splice(0, collected.length, ...capped)
        cursor = body.nextCursor
        nextCursor = cursor
        if (collected.length >= limit) return
        if (!cursor) {
          nextCursor = null
          return
        }
      }
    }

    if (params.cursor && params.anchorID) {
      // Probe the cursor first: a non-empty page means the anchor is
      // alive and normal paging applies. An empty page is ambiguous
      // (genuine exhaustion vs deleted anchor), so re-derive (N4).
      const probe = await fetchRaw(params.cursor)
      if (probe.rowCount > 0) {
        collected.push(...probe.rows)
        cursor = probe.nextCursor
        nextCursor = cursor
        if (collected.length < limit && cursor) {
          await collectFrom(cursor, cap - 1)
        }
        return { messages: collected.slice().reverse(), nextCursor }
      }
      // Re-derive: page from the latest page until the raw page
      // containing the anchor is found (pre-anchor rows discarded
      // during the stream), then continue from its cursor.
      let scanCursor: string | null = null
      let found = false
      for (let page = 0; page < cap; page++) {
        const body = await fetchRaw(scanCursor, params.anchorID)
        if (body.rowCount === 0) break
        scanCursor = body.nextCursor
        if (!body.anchorFound) {
          if (!scanCursor) break
          continue
        }
        found = true
        collected.push(...body.rows)
        nextCursor = scanCursor
        if (collected.length < limit && scanCursor && cap - page - 1 > 0) {
          await collectFrom(scanCursor, cap - page - 1)
        }
        break
      }
      if (!found) {
        // Anchor beyond the cap: treat as exhausted (stated residual;
        // reselect re-derives a fresh chain). Boundedness holds.
        return { messages: [], nextCursor: null }
      }
      return { messages: collected.slice().reverse(), nextCursor }
    }

    await collectFrom(cursor, cap)
    return { messages: collected.slice().reverse(), nextCursor }
  }

  // Load-full page location (#331 §2.4): page from the latest page in
  // target mode until the containing page is found; early exit on the
  // page (time,id) range; 64 MiB cumulative byte budget.
  const pageContaining = async (
    sessionID: string,
    messageID: string,
    opts: { targetTime: number; targetPartID?: string; loadedChatCount?: number; newerCount?: number },
  ): Promise<MessagesPageResult & { found: boolean }> => {
    const rawSize = 50
    const cap = Math.max(50, Math.ceil((opts.loadedChatCount ?? 0) / rawSize) + 10)
    const target: TargetScope = { messageID, partID: opts.targetPartID, headChars: 3 * 1024 * 1024, tailChars: 1024 * 1024 }
    let cursor: string | null = null
    let bytes = 0
    for (let page = 0; page < cap; page++) {
      const path =
        cursor === null
          ? `/api/session/${sessionID}/message?order=desc&limit=${rawSize}`
          : `/api/session/${sessionID}/message?cursor=${encodeURIComponent(cursor)}&limit=${rawSize}`
      const body = await fetchRawPage(sessionID, path, { target })
      bytes += body.bytesRead
      if (body.rowCount === 0) return { messages: [], nextCursor: null, found: false }
      if (body.rows.some((r) => r.info.id === messageID)) {
        return { messages: body.rows.slice().reverse(), nextCursor: body.nextCursor, found: true }
      }
      // The cumulative budget bounds scanning *past* non-containing
      // pages; it must not veto the containing page itself. A target
      // whose page exceeds 64 MiB (the 100 MiB part case, hp5) was
      // read and target-shaped already — returning not-found here
      // made Load full uncommittable for exactly the parts §2.4
      // exists for (validate run 48283277244: scan fetched the
      // 106 MiB page, budget check fired first, stub kept).
      // Retained bytes stay bounded by target-mode shaping
      // (3 MiB head + 1 MiB tail) and the page budget.
      if (bytes > 64 * 1024 * 1024) return { messages: [], nextCursor: null, found: false }
      const cmp = (k: { time: number; id: string } | null) =>
        !k ? 0 : k.time !== opts.targetTime ? k.time - opts.targetTime : k.id < messageID ? -1 : k.id > messageID ? 1 : 0
      // Page entirely older than the target, or target inside the page
      // range but absent (deleted): not found, stop scanning.
      if (cmp(body.newest) < 0) return { messages: [], nextCursor: null, found: false }
      if (cmp(body.oldest) <= 0) return { messages: [], nextCursor: null, found: false }
      cursor = body.nextCursor
      if (!cursor) return { messages: [], nextCursor: null, found: false }
    }
    return { messages: [], nextCursor: null, found: false }
  }

  return {
    global: {
      // GET /api/info reports server identity/readiness — any 2xx means healthy.
      health: async (timeoutMs?: number): Promise<HealthResponse> => {
        const info = await request<{ version?: string }>(config, "/api/info", {}, timeoutMs)
        return { healthy: true, version: info.version ?? "" }
      },
      // SSE event stream - returns async iterator
      // Pass an AbortSignal to cancel the connection
      async *events(signal?: AbortSignal): AsyncGenerator<Event> {
        const url = `${config.baseUrl}/api/event`
        const headers = createHeaders(config)
        // Remove Content-Type for SSE (it's text/event-stream)
        delete (headers as Record<string, string>)["Content-Type"]

        // XHR progressive streaming (sse-xhr.ts, #336) with the #331
        // parser cap on top: bounded dial, idle watchdog, and
        // buffer-limit reconnect live in the transport; this generator
        // frames with the capped parser, translates, and yields. A
        // clean transport end (server close, buffer-limit reconnect,
        // parent abort) returns normally so the events store's
        // reconnect loop redials and resyncs exactly as for a stream
        // end. Oversize drops reconcile via the sentinel below.
        const parser = new SSEParser()
        translator.reset()

        let receivedFirstByte = false
        let pushedSinceYield = 0
        for await (const text of streamSseText({ url, headers: headers as Record<string, string>, signal })) {
          if (!receivedFirstByte) {
            receivedFirstByte = true
            console.log(`[SSE] first byte received (${text.length} chars)`)
          }

          // Yield a liveness-only event when this chunk carried no session
          // event: on a quiet server the only traffic is the subscribe
          // frame (server.connected, dropped by the translator) and
          // heartbeat comments (never parsed as data). Without this the
          // events store never sees evidence the stream is live, so a
          // healthy idle server would read amber forever (Finding 1).
          let yielded = 0
          // Feed the parser in bounded pieces (#331 §5): a single large
          // progress slice must never materialize as one giant parser
          // segment — push in 256 Ki-char pieces so transients stay
          // bounded (the parser is chunk-size invariant).
          const pushed: { payloads: string[]; oversizeDropped: boolean } = { payloads: [], oversizeDropped: false }
          for (let off = 0; off < text.length; off += 256 * 1024) {
            const piece = parser.push(text.slice(off, off + 256 * 1024))
            pushed.payloads.push(...piece.payloads)
            pushed.oversizeDropped = pushed.oversizeDropped || piece.oversizeDropped
          }
          if (pushed.oversizeDropped) {
            yield { type: SSE_OVERSIZE_DROPPED_EVENT_TYPE, properties: {} }
            yielded++
          }
          for (const data of pushed.payloads) {
            try {
              // Capped payload parse (#331 §5): a CappedParseError
              // reconciles via the oversize-drop sentinel + resync
              // instead of vanishing.
              const parsed = parseCappedString(data)
              const raw = parsed.value as V2RawEvent
              for (const translated of translator.translate(raw, parsed.truncations)) {
                yield translated
                yielded++
              }
            } catch (err) {
              if (err instanceof CappedParseError) {
                yield { type: SSE_OVERSIZE_DROPPED_EVENT_TYPE, properties: {} }
                yielded++
              } else {
                console.warn("[SSE] Failed to parse event", {
                  length: data.length,
                  error: err instanceof Error ? err.message : String(err),
                })
              }
            }
          }
          if (yielded === 0) {
            yield { type: SSE_LIVENESS_EVENT_TYPE, properties: {} }
          }
          // Parser-cap drop: end the stream now instead of discard-
          // scanning the rest of the oversize frame. Returning exits
          // the transport generator, whose finally aborts the XHR —
          // native responseText accumulation stops at the cap crossing
          // instead of running ahead behind queued progress events
          // (hp4 native peak). The sentinel above already scheduled
          // the resync; the reconnect loop's stream-end resync is the
          // same reconciliation, and any payloads after the dropped
          // frame in this slice were yielded above.
          if (pushed.oversizeDropped) return
          // Cooperative macrotask yield every 4 Mi chars pushed: bounds
          // JS blocking while an oversize frame streams past, so XHR
          // progress callbacks interleave and slices stay small.
          pushedSinceYield += text.length
          if (pushedSinceYield >= 4 * 1024 * 1024) {
            pushedSinceYield = 0
            await new Promise((resolve) => setTimeout(resolve, 0))
          }
        }
        // Stream-end partial line (#331 reconciliation amendment): an
        // event truncated mid-line by the stream end never reported as
        // oversize; reconcile via the sentinel instead of losing it
        // silently. Suppressed on parent abort — an intentional
        // disconnect must not resync.
        if (!signal?.aborted && parser.hasUnterminatedLine) {
          yield { type: SSE_OVERSIZE_DROPPED_EVENT_TYPE, properties: {} }
        }
        console.log("[SSE] stream ended")
      },
    },

    project: {
      // Bare array on v2 (no envelope).
      list: async (): Promise<Project[]> => {
        const body = await request<V2ProjectInfo[]>(config, "/api/project")
        return (body || []).map(toProject)
      },
      current: async (): Promise<Project> => {
        const info = await request<{ directory: string; project?: { id: string; directory: string; canonical: string } }>(
          config,
          appendQuery("/api/location", loc()),
        )
        return {
          id: info.project?.id ?? "",
          name: info.project?.canonical ?? info.directory,
          path: {
            cwd: info.directory,
            root: info.project?.canonical ?? info.directory,
            absolute: info.directory,
          },
        }
      },
    },

    // Server-side filesystem browsing, scoped to this client's directory
    // (see ClientConfig.directory / location query param). Use
    // clientForDirectory(dir) to get a client rooted at a specific folder,
    // then list(".") to enumerate its immediate children.
    file: {
      list: async (params: { path?: string } = {}): Promise<FileEntry[]> => {
        const query = new URLSearchParams({ path: params.path ?? "." })
        const body = await request<{ location?: V2LocationRef; data: V2FsEntry[] }>(
          config,
          `/api/fs/list?${query.toString()}${loc() ? `&${loc()}` : ""}`,
        )
        return toFileEntries(body.location, body.data || [])
      },
      // v2 has no filesystem-roots endpoint — resolve null so the directory
      // browser falls back to manual path entry (same as pre-roots servers).
      roots: async (): Promise<FileRoot[] | null> => null,
    },

    path: {
      // v2 exposes the resolved location; there is no separate home/state
      // config, so `home` falls back to the server's current directory (used
      // by the directory browser only to expand `~`).
      get: async () => {
        const info = await request<{ directory: string; project?: { id: string; directory: string; canonical: string } }>(
          config,
          appendQuery("/api/location", loc()),
        )
        return {
          home: info.directory,
          state: "",
          config: "",
          worktree: info.project?.canonical ?? info.directory,
          directory: info.directory,
        }
      },
    },

    session: {
      // v2 GET /api/session without a directory filter returns sessions across
      // every project (verified live), so it plays the role of the old global
      // experimental endpoint. Shaping (roots filter, search, sort, limit)
      // still happens client-side in loadSessionList — fetch a generous pool
      // because the server applies `limit` before we can filter.
      list: (params?: { roots?: boolean; limit?: number; search?: string }): Promise<Session[]> =>
        loadSessionList(
          {
            getExperimental: async (): Promise<Session[] | null> => {
              return withGuardedFetch(
                `${config.baseUrl}/api/session?limit=500&order=desc`,
                { headers: createHeaders(config) },
                REQUEST_TIMEOUT_MS,
                async (response) => {
                  // v1 servers lack /api/session — signal fallback to legacy /session.
                  if (response.status === 404) {
                    await readTextPrefix(response)
                    return null
                  }
                  if (!response.ok) {
                    const body = (await readTextPrefix(response)).slice(0, ERROR_TEXT_SLICE)
                    throw apiErrorFor(response.status, `API Error: ${response.status} - ${body}`)
                  }
                  const body = JSON.parse(await readTextCapped(response)) as { data?: V2SessionInfo[] }
                  return (body.data || []).map(toSession)
                },
              )
            },
            // Legacy fallback only runs against v1 servers, whose /session
            // response is already in this app's Session shape — pass through.
            getLegacy: (query) => request<Session[]>(config, `/session${query}`),
          },
          params,
        ),

      get: getSession,

      create: async (params?: { title?: string; directory?: string; location?: { directory: string } }): Promise<Session> => {
        const body: Record<string, unknown> = { ...(params || {}) }
        // v2 creates a session at an explicit location. Older callers (and the
        // directory-scoped clients built via clientForDirectory) rely on the
        // client's configured directory, so default to it when no location is
        // given. `directory` is an app-level shorthand that maps to location.
        if (!body.location) {
          const dir = params?.directory ?? config.directory
          if (dir) body.location = { directory: dir }
        }
        // `directory` is not part of the v2 request schema (additionalProperties
        // is false), so strip it after converting to `location`.
        delete body.directory
        const response = await request<{ data: V2SessionInfo }>(config, "/api/session", {
          method: "POST",
          body: JSON.stringify(body),
        })
        return toSession(response.data)
      },

      delete: (sessionID: string) => request<void>(config, `/api/session/${sessionID}`, { method: "DELETE" }),

      // PATCH only answers 204 on v2 — re-fetch so callers get the updated
      // Session like v1 did.
      update: async (sessionID: string, params: { title?: string; time?: { archived?: number } }): Promise<Session> => {
        await request<void>(config, `/api/session/${sessionID}`, {
          method: "PATCH",
          body: JSON.stringify({ title: params.title }),
        })
        return getSession(sessionID)
      },

      messagesPage: fetchMessagesPage,

      pageContaining,

      // Latest `limit` chat messages, oldest-first. Routes through the
      // chat-counting loop so a marker-only tail can never starve the
      // resync heuristic of the last chat message (B4). No cursor is
      // returned, so keeping only the latest `limit` cannot skip rows.
      messages: async (sessionID: string, params: { limit: number }): Promise<MessageWithParts[]> => {
        const limit = clampPageLimit(params.limit)
        const page = await fetchMessagesPage(sessionID, { limit })
        return page.messages.slice(-limit)
      },

      // Sends a message and returns the response
      // Fire-and-forget async prompt - SSE events drive all real-time updates.
      // v2 model/agent selection is session state, applied before the prompt;
      // a staged revert (from "edit message") is committed automatically by the
      // next prompt (verified live), so no explicit commit call is needed.
      prompt: async (
        sessionID: string,
        params: {
          parts: Array<{ type: "text"; text: string } | { type: "file"; mime: string; url: string; filename?: string }>
          model?: { providerID: string; modelID: string }
          agent?: string
          variant?: string
        },
      ): Promise<void> => {
        if (params.model) {
          await request<void>(config, `/api/session/${sessionID}/model`, {
            method: "POST",
            body: JSON.stringify({
              model: {
                id: params.model.modelID,
                providerID: params.model.providerID,
                ...(params.variant ? { variant: params.variant } : {}),
              },
            }),
          })
        }
        if (params.agent) {
          await request<void>(config, `/api/session/${sessionID}/agent`, {
            method: "POST",
            body: JSON.stringify({ agent: params.agent }),
          })
        }
        const text = params.parts
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n")
        const files = params.parts
          .filter((p): p is { type: "file"; mime: string; url: string; filename?: string } => p.type === "file")
          .map((p) => ({ uri: p.url, ...(p.filename ? { name: p.filename } : {}) }))
        await request(config, `/api/session/${sessionID}/prompt`, {
          method: "POST",
          body: JSON.stringify({ text, files }),
        })
      },

      command: async (
        sessionID: string,
        params: {
          command: string
          arguments: string
          agent?: string
          model?: string
          variant?: string
          parts?: Array<{ type: "file"; mime: string; url: string; filename?: string }>
        },
      ): Promise<void> => {
        await request(config, `/api/session/${sessionID}/command`, {
          method: "POST",
          body: JSON.stringify({
            name: params.command,
            text: params.arguments,
            files: (params.parts || []).map((p) => ({ uri: p.url, ...(p.filename ? { name: p.filename } : {}) })),
          }),
        })
      },

      // v2 replaces abort with interrupt (POST returns {interrupted}).
      abort: async (sessionID: string): Promise<boolean> => {
        const body = await request<{ interrupted?: boolean }>(config, `/api/session/${sessionID}/interrupt`, {
          method: "POST",
        })
        return Boolean(body.interrupted)
      },

      // v2 diff is turn-based (from/to), no messageID scoping needed —
      // callers get the session's structured per-file diffs.
      diff: async (sessionID: string): Promise<unknown[]> => {
        const body = await request<{ data: unknown[] }>(config, `/api/session/${sessionID}/diff`)
        return body.data || []
      },

      // Stages a reversible session boundary at messageID. The underlying
      // messages aren't deleted until the next prompt commits the revert, or
      // unrevert() below discards it. The stage endpoint answers with the
      // boundary itself, so re-fetch the session for its updated `revert`.
      revert: async (sessionID: string, messageID: string): Promise<Session> => {
        await request(config, `/api/session/${sessionID}/revert/stage`, {
          method: "POST",
          body: JSON.stringify({ messageID }),
        })
        return getSession(sessionID)
      },

      unrevert: async (sessionID: string): Promise<Session> => {
        await request<void>(config, `/api/session/${sessionID}/revert`, { method: "DELETE" })
        return getSession(sessionID)
      },
    },

    permission: {
      // v2 permission requests are session-scoped; refreshPending always knows
      // the session it's refreshing, so prefer the session endpoint and only
      // hit the location-global one as a fallback.
      list: async (sessionID?: string) => {
        const path = sessionID ? `/api/session/${sessionID}/permission` : appendQuery("/api/permission/request", loc())
        const body = await requestCapped<{ data: V2PermissionRequest[] }>(config, path)
        const out = (body.data || []).map((p) => {
          rememberPermissionRequest(p)
          return toPermissionRequest(p)
        })
        return out
      },

      reply: async (requestID: string, reply: "once" | "always" | "reject"): Promise<boolean> => {
        const known = pendingRequestInfo(requestID)
        if (!known) throw new Error(`Unknown permission request: ${requestID}`)
        await request<void>(config, `/api/session/${known.sessionID}/permission/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ decision: reply }),
        })
        return true
      },
    },

    question: {
      // v2 calls these "forms"; they map 1:1 onto the app's question prompts.
      list: async (sessionID?: string) => {
        const path = sessionID ? `/api/session/${sessionID}/form` : appendQuery("/api/form", loc())
        const body = await requestCapped<{ data: V2FormInfo[] }>(config, path)
        const out = (body.data || []).map((f) => {
          rememberForm(f)
          return toQuestionRequest(f)
        })
        return out
      },

      reply: async (requestID: string, answers: string[][]): Promise<boolean> => {
        const known = pendingRequestInfo(requestID)
        if (!known) throw new Error(`Unknown question request: ${requestID}`)
        await request<void>(config, `/api/session/${known.sessionID}/form/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ answer: formAnswerFromFields(known.fields, answers) }),
        })
        return true
      },

      reject: async (requestID: string): Promise<boolean> => {
        const known = pendingRequestInfo(requestID)
        if (!known) throw new Error(`Unknown question request: ${requestID}`)
        await request<void>(config, `/api/session/${known.sessionID}/form/${requestID}`, { method: "DELETE" })
        return true
      },
    },

    agent: {
      list: async (): Promise<Agent[]> => {
        const body = await request<{ data: V2AgentInfo[] }>(config, appendQuery("/api/agent", loc()))
        return (body.data || []).map(toAgent)
      },
    },

    command: {
      list: async (): Promise<Command[]> => {
        const body = await request<{ data: V2CommandInfo[] }>(config, appendQuery("/api/command", loc()))
        return (body.data || []).map(toCommand)
      },
    },

    provider: {
      list: async () => {
        // Models are location-scoped; without a configured directory, resolve
        // the server's active location so the model catalog is never empty.
        let location = loc()
        if (!location) {
          try {
            const here = await request<{ directory: string }>(config, "/api/location")
            location = locationQuery(here.directory)
          } catch {
            // leave unscoped — provider list alone still renders something
          }
        }
        const [providers, models, defaultModel] = await Promise.all([
          request<{ data: V2ProviderInfo[] }>(config, appendQuery("/api/provider", location)),
          request<{ data: V2ModelInfo[] }>(config, appendQuery("/api/model", location)),
          request<{ data: V2ModelInfo | null }>(config, appendQuery("/api/model/default", location)),
        ])
        return toProviderCatalog(providers.data || [], models.data || [], defaultModel.data ?? null)
      },
    },

    config: {
      get: () => request<unknown>(config, "/api/config"),
    },
  }
}

export type Client = ReturnType<typeof createV2Client>

// --- v1 / v2 transport dispatch ---------------------------------------------
// `npm install -g opencode-ai` still installs the v1 line (1.18.32 as of
// 2026-09-24), so a server that predates the /api/ rewrite is the common case,
// not an edge case. probeServer() decides which transport a connection uses;
// the answer is stored on the connection (ServerConnection.api) so every client
// built from it — including the per-directory ones from clientForDirectory —
// gets the same one without re-probing.
export function createClient(config: ClientConfig): Client {
  if (config.api === "v1") {
    // Both clients implement the same runtime contract. The cast covers the one
    // place their types differ nominally: v1's /question and /permission lists
    // hand back untyped records, while the v2 mapper produces shaped requests —
    // and events.ts already treats both as records in refreshPending().
    return createV1Client(config) as unknown as Client
  }
  return createV2Client(config)
}

// A probe is a diagnostic, not a session call: it should answer in about a
// second on a LAN and give up before the onboarding flow's own timeout.
const PROBE_TIMEOUT_MS = 8_000

/** Probe a connection and report which server API it speaks (see api-detect.ts). */
export async function probeServer(config: ClientConfig): Promise<ServerIdentity> {
  const normalized: ClientConfig = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") }
  const headers = createHeaders(normalized)
  const probe: ProbeRequest = async (path) => {
    return withGuardedFetch(`${normalized.baseUrl}${path}`, { headers }, PROBE_TIMEOUT_MS, async (response) => {
      const contentType = response.headers.get("content-type") ?? ""
      const body = await readTextPrefix(response).catch(() => "")
      return { status: response.status, contentType, body }
    })
  }
  return detectServerApi(probe)
}