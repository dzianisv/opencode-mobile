// Legacy SDK client wrapper for React Native — opencode v1 server API (<= 1.18.x).
// Restored from the pre-v2 client (origin/main) so the app still works against a
// v1 server, which is what `npm install -g opencode-ai` installs today (1.18.32).
//
// Kept as its own module rather than a set of fallbacks inside sdk.ts: the two
// APIs differ in routing prefix, list envelopes, SSE payload names and the
// question/permission endpoints, so mixing them in one request path is where the
// silent failures come from. sdk.ts probes a connection (api-detect.ts) and hands
// it this client; the internal shapes this file returns are the same ones
// v2-shape.ts converts v2 responses into, so stores and screens are unchanged.
//
// expo/fetch provides WinterCG-compliant fetch with ReadableStream support for SSE
import { fetch as expoFetch } from "expo/fetch"
import { buildRequestHeaders } from "./headers"
import { SSEParser, SSE_DIAL_TIMEOUT_MS, SSE_LIVENESS_EVENT_TYPE } from "./sse"
import { apiErrorFor } from "./api-error"
import { loadSessionList } from "./session-list"
import type { FileRoot } from "./file-roots"

export { ApiAuthError, isAuthError } from "./api-error"

export interface ClientConfig {
  baseUrl: string
  directory?: string
  auth?: {
    username: string
    password: string
  }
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
  time: {
    created: number
    updated: number
    compacting?: number
    archived?: number
  }
  summary?: {
    additions: number
    deletions: number
    files: number
  }
  // Present while a message (and everything after it) is pending revert —
  // the server keeps the underlying messages until the next prompt/summarize
  // call runs cleanup (or the revert is undone via session.unrevert).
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
}

// Bounded message paging (#331) — same contract as sdk.ts (v2). `limit`
// counts chat messages and is always required; v1 never receives
// limit=0 (upstream reads 0 as "all"). `anchorID`/`loadedChatCount`
// are v2 re-derivation inputs and are ignored here: the v1 position
// cursor is deletion-safe (design B1/N4).
export interface MessagesPageParams {
  limit: number
  cursor?: string
  anchorID?: string
  loadedChatCount?: number
}

export interface MessagesPageResult {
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

// Minimal shape of a stream reader we need for the idle watchdog (expo/fetch
// returns its own ReadableStream reader type; structural typing avoids fighting
// with it). Mirrors src/lib/sdk.ts — the v1/v2 clients are deliberately kept
// as separate modules, so the wrapper is duplicated rather than shared.
// The v1 server's heartbeat interval is unknown, but any stream silent for
// 45s is dead either way: without this the read parks forever on a half-open
// socket (#186), exactly the failure the v2 wrapper already guards.
const SSE_IDLE_TIMEOUT_MS = 45_000

type ReaderLike = {
  read: () => Promise<{ done?: boolean; value?: Uint8Array }>
  cancel?: () => Promise<void>
}

async function readWithIdleTimeout(reader: ReaderLike, ms: number): Promise<{ done?: boolean; value?: Uint8Array } | "idle"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  // Swallow the read rejection: if the fetch is aborted while this race is
  // settling, the losing read promise must not become an unhandled rejection.
  const read = reader.read().catch(() => ({ done: true, value: undefined }))
  try {
    return await Promise.race([read, new Promise<"idle">((resolve) => { timer = setTimeout(() => resolve("idle"), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

// Thrown by request() on a non-2xx response. Carries the HTTP status so
// callers can distinguish e.g. 404 (older server, endpoint missing) from
// other failures without parsing the message string.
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
  const response = await fetchWithTimeout(
    url,
    {
      ...options,
      headers,
    },
    timeoutMs,
  )

  if (!response.ok) {
    const error = await response.text()
    throw apiErrorFor(response.status, `API Error: ${response.status} - ${error}`)
  }

  return response.json()
}

// Header-aware variant of request(): message paging reads the
// X-Next-Cursor response header, which request() discards.
async function requestWithHeaders<T>(
  config: ClientConfig,
  path: string,
  options: RequestInit = {},
): Promise<{ data: T; headers: Headers }> {
  const url = `${config.baseUrl}${path}`
  const headers = { ...createHeaders(config), ...options.headers }
  const response = await fetchWithTimeout(url, { ...options, headers })
  if (!response.ok) {
    const error = await response.text()
    throw apiErrorFor(response.status, `API Error: ${response.status} - ${error}`)
  }
  return { data: (await response.json()) as T, headers: response.headers }
}

// Next-page cursor from response headers: X-Next-Cursor first, then a
// Link header's rel="next" before= parameter (both are served by
// opencode >= 1.2.27).
function nextCursorFromHeaders(headers: Headers): string | null {
  const direct = headers.get("x-next-cursor")
  if (direct) return direct
  const link = headers.get("link")
  if (link) {
    const match = link.match(/<[^>]*[?&]before=([^&>]+)[^>]*>;\s*rel="next"/)
    if (match) return decodeURIComponent(match[1])
  }
  return null
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const parentSignal = options.signal
  if (parentSignal?.aborted) throw new Error("Request aborted")

  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onParentAbort = () => controller.abort()
  parentSignal?.addEventListener("abort", onParentAbort)

  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (error) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
    parentSignal?.removeEventListener("abort", onParentAbort)
  }
}

export function createV1Client(config: ClientConfig) {
  // Normalize once: a trailing slash on baseUrl (e.g. pasted into Advanced
  // mode or the Edit screen) would otherwise survive into every
  // `${config.baseUrl}${path}` concatenation below as a double slash, which
  // every request then fails against (while the diagnostics probe, which
  // reconstructs a clean URL, reports "works now"). A bare URL with no
  // trailing slash is untouched.
  config = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") }
  return {
    global: {
      // `timeoutMs` overrides the default REQUEST_TIMEOUT_MS — used by the
      // onboarding connection test to fail fast on a bad/unreachable IP
      // instead of hanging for the full 30s (issue: first-run bounce).
      health: (timeoutMs?: number) => request<HealthResponse>(config, "/global/health", {}, timeoutMs),
      // SSE event stream - returns async iterator
      // Pass an AbortSignal to cancel the connection
      async *events(signal?: AbortSignal): AsyncGenerator<Event> {
        const url = `${config.baseUrl}/global/event`
        const headers = createHeaders(config)
        // Remove Content-Type for SSE (it's text/event-stream)
        delete (headers as Record<string, string>)["Content-Type"]

        // Bound the dial — same shape as the v2 client (see sdk.ts): the
        // 45s idle watchdog only wraps reader.read() AFTER headers arrive,
        // so a black-holed dial would park the reconnect loop forever
        // (Finding 2).
        const dialController = new AbortController()
        const dialTimer = setTimeout(() => dialController.abort(), SSE_DIAL_TIMEOUT_MS)
        const onParentAbort = () => dialController.abort()
        signal?.addEventListener("abort", onParentAbort)
        let response: Response
        try {
          // Must use expo/fetch for ReadableStream support on native
          response = await expoFetch(url, { headers, signal: dialController.signal })
        } catch (err) {
          if (dialController.signal.aborted && !signal?.aborted) {
            throw new Error(`SSE dial timed out after ${SSE_DIAL_TIMEOUT_MS / 1000}s — server not responding`)
          }
          throw err
        } finally {
          clearTimeout(dialTimer)
          signal?.removeEventListener("abort", onParentAbort)
        }
        if (!response.ok || !response.body) {
          throw apiErrorFor(response.status, `Failed to connect to event stream: ${response.status}`)
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SSEParser()

        let receivedFirstByte = false
        try {
          while (true) {
            const chunk = await readWithIdleTimeout(reader as ReaderLike, SSE_IDLE_TIMEOUT_MS)
            if (chunk === "idle") {
              console.warn(`[SSE] no data for ${SSE_IDLE_TIMEOUT_MS / 1000}s — dropping dead stream`)
              void reader.cancel?.().catch(() => {})
              throw new Error("Event stream idle — no heartbeat received")
            }
            const { done, value } = chunk
            if (done) {
              console.log("[SSE] stream ended")
              break
            }

            if (!receivedFirstByte) {
              receivedFirstByte = true
              console.log(`[SSE] first byte received (${value?.byteLength ?? 0} bytes)`)
            }

            // Liveness-only yield for heartbeat-only chunks — same shape as
            // v2 (see sdk.ts): the v1 subscribe frame is a `: connected`
            // comment and heartbeats are comments, so a quiet v1 server
            // would otherwise never yield anything either (Finding 1).
            let yielded = 0
            for (const data of parser.push(decoder.decode(value, { stream: true }))) {
              try {
                yield JSON.parse(data)
                yielded++
              } catch (err) {
                console.warn("[SSE] Failed to parse event", {
                  length: data.length,
                  error: err instanceof Error ? err.message : String(err),
                })
              }
            }
            if (yielded === 0) {
              yield { type: SSE_LIVENESS_EVENT_TYPE, properties: {} }
            }
          }
        } finally {
          reader.releaseLock()
        }
      },
    },

    project: {
      list: () => request<Project[]>(config, "/project"),
      current: () => request<Project>(config, "/project/current"),
    },

    // Server-side filesystem browsing, scoped to this client's directory
    // (see ClientConfig.directory / x-opencode-directory header). Use
    // clientForDirectory(dir) to get a client rooted at a specific folder,
    // then list("." ) to enumerate its immediate children.
    file: {
      list: (params: { path?: string } = {}) => {
        const query = new URLSearchParams({ path: params.path ?? "." })
        return request<FileEntry[]>(config, `/file?${query.toString()}`)
      },
      // Enumerate the server's filesystem roots (mounted drives, home dir)
      // to seed the directory browser's pinned top-level entries. Resolves
      // to null on servers that don't yet expose GET /file/roots (older
      // opencode builds) so callers fall back to manual path entry instead
      // of crashing; other errors propagate like any other request.
      roots: async (): Promise<FileRoot[] | null> => {
        try {
          return await request<FileRoot[]>(config, "/file/roots")
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) return null
          throw err
        }
      },
    },

    path: {
      get: () =>
        request<{ home: string; state: string; config: string; worktree: string; directory: string }>(config, "/path"),
    },

    session: {
      // Prefer the GLOBAL experimental endpoint (all sessions across every
      // directory) so the Recent Sessions list works without the user first
      // picking a folder — a directory-less GET /session is directory-scoped
      // and returns [] on servers whose active dir has no sessions. Shaping
      // (roots filter, search, sort-by-updated, limit) happens client-side in
      // loadSessionList; we fetch /experimental/session with no query params
      // because the server applies `limit` before we can filter to roots.
      // Falls back to the legacy /session path only on 404 (older servers).
      list: (params?: { roots?: boolean; limit?: number; search?: string }): Promise<Session[]> =>
        loadSessionList(
          {
            getExperimental: async (): Promise<Session[] | null> => {
              const response = await fetchWithTimeout(`${config.baseUrl}/experimental/session`, {
                headers: createHeaders(config),
              })
              // Older servers lack this route — signal fallback to legacy /session.
              if (response.status === 404) return null
              if (!response.ok) {
                const body = await response.text()
                throw apiErrorFor(response.status, `API Error: ${response.status} - ${body}`)
              }
              return response.json()
            },
            getLegacy: (query) => request<Session[]>(config, `/session${query}`),
          },
          params,
        ),

      get: (sessionID: string) => request<Session>(config, `/session/${sessionID}`),

      create: (params?: { title?: string; directory?: string }) => {
        const body: Record<string, unknown> = { ...(params || {}) }
        delete body.directory
        return request<Session>(config, "/session", {
          method: "POST",
          body: JSON.stringify(body),
        })
      },

      delete: (sessionID: string) => request<void>(config, `/session/${sessionID}`, { method: "DELETE" }),

      update: (sessionID: string, params: { title?: string; time?: { archived?: number } }) =>
        request<Session>(config, `/session/${sessionID}`, {
          method: "PATCH",
          body: JSON.stringify(params),
        }),

      // Bounded chat-page fetch (#331). Primary path (opencode >=
      // 1.2.27): position cursor via ?limit=&before= plus the
      // X-Next-Cursor response header; exhaustion is exact server-side
      // (limit+1 probe), so a missing header means no older page.
      // Fallback (pre-cursor servers, limit only): a full page with no
      // cursor header switches to window mode — the store rewrites the
      // `win:<n>` token from its merged loaded count on every fetch
      // (F3), this client fetches limit = window + pageSize and returns
      // `win:<fetchedWindow>` as a mode signal only. The fallback window
      // fetch is exempt from the 1-200 page clamp (N3); it is bounded
      // by scroll depth, never by total history on open/refresh/resync.
      messagesPage: async (sessionID: string, params: MessagesPageParams): Promise<MessagesPageResult> => {
        const limit = clampPageLimit(params.limit)
        const cursor = params.cursor ? params.cursor : undefined

        if (cursor?.startsWith("win:")) {
          const window = Number.parseInt(cursor.slice(4), 10)
          const fetchLimit = (Number.isFinite(window) && window > 0 ? window : 0) + limit
          const data = await request<MessageWithParts[]>(config, `/session/${sessionID}/message?limit=${fetchLimit}`)
          const messages = data || []
          const full = messages.length >= fetchLimit
          return { messages, nextCursor: full ? `win:${messages.length}` : null }
        }

        const query = new URLSearchParams()
        query.set("limit", String(limit))
        // `before` requires `limit` upstream — always sent together.
        if (cursor) query.set("before", cursor)
        const { data, headers } = await requestWithHeaders<MessageWithParts[]>(
          config,
          `/session/${sessionID}/message?${query.toString()}`,
        )
        const messages = data || []
        const serverCursor = nextCursorFromHeaders(headers)
        if (serverCursor) return { messages, nextCursor: serverCursor }
        if (cursor) {
          // Cursor mode was already established by a previous page's
          // header; no header now means the timeline is exhausted.
          return { messages, nextCursor: null }
        }
        if (messages.length >= limit) {
          // Full page, no cursor header, no cursor sent: pre-cursor
          // server. This response is the first fallback window.
          return { messages, nextCursor: `win:${messages.length}` }
        }
        return { messages, nextCursor: null }
      },

      // Latest `limit` chat messages, oldest-first (v1 latest-N is
      // oldest-first server-side). Bounded: limit is required and
      // clamped to 1-200, so 0 ("all" upstream) is never sent.
      messages: (sessionID: string, params: { limit: number }) => {
        const limit = clampPageLimit(params.limit)
        return request<MessageWithParts[]>(config, `/session/${sessionID}/message?limit=${limit}`)
      },

      // Sends a message and returns the response
      // Fire-and-forget async prompt - SSE events drive all real-time updates
      prompt: async (
        sessionID: string,
        params: {
          parts: Array<{ type: "text"; text: string } | { type: "file"; mime: string; url: string; filename?: string }>
          model?: { providerID: string; modelID: string }
          agent?: string
          variant?: string
        },
      ): Promise<void> => {
        const url = `${config.baseUrl}/session/${sessionID}/prompt_async`
        const headers = createHeaders(config)
        const body = JSON.stringify(params)
        const response = await fetchWithTimeout(url, {
          method: "POST",
          headers,
          body,
        })

        if (!response.ok) {
          const error = await response.text()
          throw new Error(`Failed to send message: ${response.status} - ${error}`)
        }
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
        const url = `${config.baseUrl}/session/${sessionID}/command`
        const headers = createHeaders(config)

        const response = await fetchWithTimeout(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...params, sessionID }),
        })

        if (!response.ok) {
          const error = await response.text()
          throw new Error(`Failed to run command: ${response.status} - ${error}`)
        }
      },

      abort: (sessionID: string) => request<boolean>(config, `/session/${sessionID}/abort`, { method: "POST" }),

      diff: (sessionID: string, messageID?: string) => {
        const qs = messageID ? `?messageID=${messageID}` : ""
        return request<unknown[]>(config, `/session/${sessionID}/diff${qs}`)
      },

      // Marks messageID (and everything after it) as pending revert. The
      // underlying messages aren't deleted until the next prompt runs
      // cleanup, or the revert is undone with unrevert() below.
      revert: (sessionID: string, messageID: string, partID?: string) =>
        request<Session>(config, `/session/${sessionID}/revert`, {
          method: "POST",
          body: JSON.stringify(partID ? { messageID, partID } : { messageID }),
        }),

      unrevert: (sessionID: string) =>
        request<Session>(config, `/session/${sessionID}/unrevert`, {
          method: "POST",
        }),
    },

    permission: {
      list: () =>
        request<Array<{ id: string; sessionID: string; tool: string; input: unknown }>>(config, "/permission"),

      reply: (requestID: string, reply: "once" | "always" | "reject") =>
        request<boolean>(config, `/permission/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ reply }),
        }),
    },

    question: {
      list: () => request<Array<{ id: string; sessionID: string; questions: unknown[] }>>(config, "/question"),

      reply: (requestID: string, answers: string[][]) =>
        request<boolean>(config, `/question/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ answers }),
        }),

      reject: (requestID: string) =>
        request<boolean>(config, `/question/${requestID}/reject`, {
          method: "POST",
        }),
    },

    agent: {
      list: () => request<Agent[]>(config, "/agent"),
    },

    command: {
      list: () => request<Command[]>(config, "/command"),
    },

    provider: {
      list: () =>
        request<{
          all: Array<{
            id: string
            name: string
            models: Record<
              string,
              {
                id: string
                name: string
                attachment: boolean
                reasoning: boolean
                tool_call: boolean
                cost?: { input: number; output: number }
                limit: { context: number; output: number }
                status?: "alpha" | "beta" | "deprecated" | "active"
                variants?: Record<string, { reasoningEffort?: string }>
              }
            >
          }>
          default: Record<string, string>
          connected: string[]
        }>(config, "/provider"),
    },

    config: {
      get: () => request<unknown>(config, "/config"),
    },
  }
}

export type V1Client = ReturnType<typeof createV1Client>
