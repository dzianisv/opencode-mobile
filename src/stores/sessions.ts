import { create } from "zustand"
import { ApiError, type Session, type Message, type Part, type Event, type MessageWithParts, type Client } from "../lib/sdk"
import { useConnections } from "./connections"
import { useSettings } from "./settings"
import { useCatalog } from "./catalog"
import { addBreadcrumb } from "../lib/sentry"
import { AnalyticsEvent, track } from "../lib/analytics"
import { extractPromptFromParts, type PromptFromParts } from "../lib/prompt-from-parts"
import {
  applyPartDelta,
  mergeIncomingMessage,
  planRefresh,
  planOlder,
  oldestRealId,
  realMessages,
  type FetchedPage,
  type FlightSets,
  type MessageWindowState,
  type OlderDecision,
} from "../lib/message-merge"
import { isColdSessionLoad, isLiveEventForSession } from "../lib/session-load-reconcile"
import { selectChildren } from "../lib/session-children"

// Helper to convert API response to our internal format
function parseMessages(response: MessageWithParts[]): { messages: Message[]; parts: Record<string, Part[]> } {
  const messages: Message[] = []
  const parts: Record<string, Part[]> = {}

  for (const item of response || []) {
    messages.push(item.info)
    parts[item.info.id] = item.parts || []
  }

  return { messages, parts }
}

function pageSize(): number {
  return useSettings.getState().pageSize
}

// Per-fetch in-flight sets (#331, design N1/F1): while a refresh or
// load-older fetch is in flight, handleEvent records every SSE-touched
// message id (and removed id) into each open fetch's sets. The planner
// lets touched ids win over the fetched snapshot wholesale and drops
// removed ids, so live updates are never regressed or resurrected by a
// commit. Each fetch owns its pair — overlapping fetches never share.
interface Flight {
  touched: Set<string>
  removed: Set<string>
}
const openFlights = new Set<Flight>()

function openFlight(): Flight {
  const flight: Flight = { touched: new Set(), removed: new Set() }
  openFlights.add(flight)
  return flight
}

function closeFlight(flight: Flight): void {
  openFlights.delete(flight)
}

function flightSets(flight: Flight): FlightSets {
  return { touched: flight.touched, removed: flight.removed }
}

function windowStateOf(state: SessionsState): MessageWindowState {
  return {
    messages: state.messages,
    parts: state.parts,
    hasMore: state.hasMore,
    olderCursor: state.olderCursor,
  }
}

// Fallback cursor rewrite (F3): a `win:` token is a mode signal only.
// The store derives the window from its current merged loaded real
// count at fetch time; bare server cursors pass through unchanged.
function rewriteCursor(cursor: string | null, realCount: number): string | undefined {
  if (!cursor) return undefined
  return cursor.startsWith("win:") ? `win:${realCount}` : cursor
}

interface SessionsState {
  sessions: Session[]
  currentSession: Session | null
  messages: Message[]
  parts: Record<string, Part[]>
  isLoading: boolean
  // Per-session optimistic sending flag — bridging gap between user tap and SSE busy
  sending: Record<string, boolean>
  loadingMore: boolean
  hasMore: boolean
  // Cursor for the next older page (#331): a bare server cursor, a
  // v1-fallback `win:<n>` mode signal, or null when exhausted/unknown.
  olderCursor: string | null
  error: string | null

  // Subagent children (#187), keyed by parent session id. Loaded on parent
  // detail focus via loadChildren; live-created children are upserted here by
  // the session.created handler in events.ts, only when the parent's key
  // already exists. Never part of the root `sessions` list.
  childrenByParent: Record<string, Session[]>
  childrenLoading: boolean
  childrenError: string | null

  // Actions
  loadSessions: () => Promise<void>
  loadChildren: (parentID: string) => Promise<void>
  selectSession: (sessionID: string, directory?: string) => Promise<void>
  loadOlderMessages: () => Promise<void>
  createSession: (title?: string, directory?: string) => Promise<Session | null>
  deleteSession: (sessionID: string) => Promise<void>
  sendMessage: (
    text: string,
    model?: { providerID: string; modelID: string },
    agent?: string,
    files?: Array<{ uri: string; mime: string; filename?: string; base64?: string }>,
    variant?: string,
  ) => Promise<void>
  abortSession: () => Promise<void>
  refreshMessages: () => Promise<void>

  // Revert (edit sent message) / unrevert (undo the pending revert)
  revertToMessage: (messageID: string) => Promise<RevertResult>
  unrevertSession: () => Promise<void>

  // Event handling
  handleEvent: (event: Event) => void
}

export type RevertResult = ({ ok: true } & PromptFromParts) | { ok: false; reason: "unsupported" | "auth" | "error" }

// Sessions the user aborted since they last went busy. Mirrors events.ts's
// erroredSessions: SessionStatus has no "aborted" variant — an aborted run
// still ends with a busy -> idle transition — so without this mark a
// user-cancelled run would count as response_received in analytics and as a
// success toward the store review prompt. events.ts (which already imports
// this module) clears entries on busy and checks them on busy -> idle.
export const abortedSessions = new Set<string>()

// Monotonic token guarding selectSession against out-of-order resolution: a
// slow fetch for a session the user has already navigated away from must not
// overwrite the messages/currentSession of a newer selection. Each call takes
// the next value and only commits its result if still the latest.
let selectSeq = 0

// Get the right client for a session's directory
function clientFor(directory?: string): Client | null {
  const connState = useConnections.getState()
  if (!directory) return connState.client
  const connDir = connState.activeConnection?.directory
  if (directory !== connDir) return connState.clientForDirectory(directory)
  return connState.client
}

export const useSessions = create<SessionsState>((set, get) => ({
  sessions: [],
  currentSession: null,
  messages: [],
  parts: {},
  isLoading: false,
  sending: {},
  loadingMore: false,
  hasMore: false,
  olderCursor: null,
  error: null,
  childrenByParent: {},
  childrenLoading: false,
  childrenError: null,

  loadSessions: async () => {
    const connState = useConnections.getState()
    // Use a directory-less client so the server returns sessions from ALL projects,
    // not just the one matching the active connection's directory header.
    const client = connState.clientForDirectory(undefined) || connState.client
    if (!client) {
      set({ error: "No active connection" })
      return
    }

    try {
      set({ isLoading: true, error: null })
      // A directory-less list includes sessions across projects. Each row carries
      // its own directory into the session route so subsequent operations stay scoped.
      const sessions = await client.session.list({ roots: true, limit: 50 })
      set({ sessions, isLoading: false })
    } catch (error) {
      set({ error: "Failed to load sessions", isLoading: false })
    }
  },

  // #187: fetch the global session pool (same list() as loadSessions, no
  // params so no roots filter) and keep only this parent's children.
  // Deliberately its own list() call rather than sharing loadSessions' pool
  // — simpler, lower-risk; pool-sharing is a follow-up optimisation. A
  // failure here never touches the root list or the transcript: the section
  // shows its own error + retry.
  loadChildren: async (parentID) => {
    const connState = useConnections.getState()
    const client = connState.clientForDirectory(undefined) || connState.client
    if (!client) {
      set({ childrenError: "No active connection" })
      return
    }

    try {
      set({ childrenLoading: true, childrenError: null })
      const pool = await client.session.list()
      set((state) => ({
        childrenByParent: { ...state.childrenByParent, [parentID]: selectChildren(pool, parentID) },
        childrenLoading: false,
      }))
    } catch (error) {
      set({ childrenError: "Failed to load subagents", childrenLoading: false })
    }
  },

  selectSession: async (sessionID, directory) => {
    // Use directory-specific client if the session belongs to a different project
    const connState = useConnections.getState()
    const client = directory ? connState.clientForDirectory(directory) : connState.client
    if (!client) {
      set({ error: "No active connection" })
      return
    }

    const seq = ++selectSeq
    addBreadcrumb({ category: "session", message: "select", data: { sessionID, hasDirectory: Boolean(directory) } })
    // Re-selecting the session already shown on screen (e.g. #121's
    // useFocusEffect resync firing again on re-entry) is a background
    // refresh, not a cold load: the screen already has this session's
    // messages, and live SSE updates keep flowing to them the whole time.
    // Forcing isLoading back to true here would hide the entire
    // conversation — including anything streaming in live right now —
    // behind a spinner for as long as this redundant fetch takes, and if it
    // stalls (flaky network), the screen looks permanently stuck "loading"
    // until the user backs out and re-enters (issue #150). Only a
    // genuinely new/different session needs the blocking spinner.
    const isColdLoad = isColdSessionLoad(get().currentSession?.id, sessionID)
    try {
      // Reset optimistic sending — SSE sessionStatus is the source of truth
      set((state) => ({
        isLoading: isColdLoad ? true : state.isLoading,
        error: null,
        hasMore: false,
        loadingMore: false,
        olderCursor: null,
        sending: { ...state.sending, [sessionID]: false },
      }))

      const [session, page] = await Promise.all([
        client.session.get(sessionID),
        client.session.messagesPage(sessionID, { limit: pageSize() }),
      ])

      // A newer selectSession started while we were fetching — discard this
      // stale result so it can't clobber the newer selection.
      if (seq !== selectSeq) return

      // Parse the API response format: array of { info, parts }
      const { messages, parts } = parseMessages(page.messages)

      set({
        currentSession: session,
        messages,
        parts,
        isLoading: false,
        hasMore: page.nextCursor !== null,
        olderCursor: page.nextCursor,
      })
    } catch (err) {
      if (seq !== selectSeq) return
      console.error("Failed to load session:", err)
      set({ error: "Failed to load session", isLoading: false })
    }
  },

  loadOlderMessages: async () => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) return
    if (get().loadingMore || !get().hasMore) return

    const sessionID = session.id
    const seq = selectSeq
    const anchor = oldestRealId(get().messages)
    const flight = openFlight()
    try {
      set({ loadingMore: true })

      let cursor = rewriteCursor(get().olderCursor, realMessages(get().messages).length)
      let advances = 0
      for (;;) {
        const page: FetchedPage = await client.session.messagesPage(sessionID, {
          limit: pageSize(),
          cursor,
          anchorID: anchor ?? undefined,
          loadedChatCount: realMessages(get().messages).length,
        })

        const box: { outcome: OlderDecision } = { outcome: { kind: "discard" } }
        set((state) => {
          // Session/seq discard: leave loadingMore to the newer owner
          // (selectSession/createSession resets or a newer load-older).
          if (state.currentSession?.id !== sessionID || seq !== selectSeq) return {}
          box.outcome = planOlder(windowStateOf(state), page, anchor, pageSize(), flightSets(flight), advances)
          if (box.outcome.kind === "commit") {
            return {
              messages: box.outcome.messages,
              parts: box.outcome.parts,
              hasMore: box.outcome.hasMore,
              olderCursor: box.outcome.olderCursor,
              loadingMore: false,
            }
          }
          // Anchor-only discard still owns the flag (F2): clear it so the
          // scroll trigger re-arms. Discard never touches cursor/hasMore.
          if (box.outcome.kind === "discard") return { loadingMore: false }
          return {} // advance: keep loadingMore set, fetch the next page
        })

        if (box.outcome.kind !== "advance") break
        advances++
        cursor = rewriteCursor(box.outcome.cursor, realMessages(get().messages).length)
      }
    } catch (error) {
      console.error("Failed to load older messages:", error)
      // Clear loadingMore iff this fetch still owns it (F2).
      if (get().currentSession?.id === sessionID && seq === selectSeq) {
        set({ loadingMore: false })
      }
    } finally {
      closeFlight(flight)
    }
  },

  createSession: async (title, directory) => {
    const connState = useConnections.getState()
    const client = directory ? (connState.clientForDirectory(directory) ?? connState.client) : connState.client
    if (!client) {
      set({ error: "No active connection" })
      return null
    }

    try {
      const created = await client.session.create({ title, ...(directory ? { directory } : {}) })
      // Don't optimistically add to sessions list — let loadSessions() handle it
      // to avoid duplicate key errors from race conditions
      set({
        currentSession: created,
        messages: [],
        parts: {},
        hasMore: false,
        loadingMore: false,
        olderCursor: null,
      })
      return created
    } catch (error) {
      set({ error: "Failed to create session" })
      return null
    }
  },

  deleteSession: async (sessionID) => {
    const session = get().sessions.find((s) => s.id === sessionID)
    const client = clientFor(session?.directory)
    if (!client) {
      set({ error: "No active connection" })
      return
    }

    try {
      await client.session.delete(sessionID)
      set((state) => ({
        sessions: state.sessions.filter((s) => s.id !== sessionID),
        currentSession: state.currentSession?.id === sessionID ? null : state.currentSession,
        messages: state.currentSession?.id === sessionID ? [] : state.messages,
        parts: state.currentSession?.id === sessionID ? {} : state.parts,
        ...(state.currentSession?.id === sessionID
          ? { hasMore: false, loadingMore: false, olderCursor: null }
          : {}),
      }))
    } catch (error) {
      set({ error: "Failed to delete session" })
    }
  },

  sendMessage: async (text, model, agent, files, variant) => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) {
      set({ error: "No active session" })
      return
    }

    // Drop an agent name that isn't part of this project's catalog (stale
    // selection after switching projects) so the server falls back to its
    // default instead of erroring on an unknown agent.
    const validAgent =
      agent && useCatalog.getState().agents.some((a) => a.name === agent) ? agent : undefined

    try {
      set((state) => ({ sending: { ...state.sending, [session.id]: true }, error: null }))
      track(AnalyticsEvent.MessageSent)

      // Add user message optimistically
      const ts = Date.now()
      const userMessage: Message = {
        id: `temp-${ts}`,
        sessionID: session.id,
        role: "user",
        time: { created: ts },
        model,
        agent: validAgent,
      }
      const optimisticParts: Part[] = []
      if (text) {
        optimisticParts.push({
          id: `temp-part-text-${ts}`,
          messageID: userMessage.id,
          type: "text",
          text,
        })
      }
      if (files) {
        for (let i = 0; i < files.length; i++) {
          const f = files[i]
          optimisticParts.push({
            id: `temp-part-file-${ts}-${i}`,
            messageID: userMessage.id,
            type: "file",
            mime: f.mime,
            url: f.uri,
            filename: f.filename,
          })
        }
      }

      set((state) => ({
        messages: [...state.messages, userMessage],
        parts: { ...state.parts, [userMessage.id]: optimisticParts },
      }))

      // Build prompt parts - images are already converted to JPEG with base64 by toJpeg()
      const promptParts: Array<
        { type: "text"; text: string } | { type: "file"; mime: string; url: string; filename?: string }
      > = []
      if (text) {
        promptParts.push({ type: "text", text })
      }
      if (files) {
        for (const f of files) {
          const url = f.base64 ? `data:${f.mime};base64,${f.base64}` : f.uri
          promptParts.push({ type: "file", mime: f.mime, url, filename: f.filename })
        }
      }

      // Await submission (POST to /prompt_async resolves fast, well before the
      // streamed response) so a failure here can propagate to the caller — SSE
      // events still update messages/parts/status in real-time on success.
      await client.session.prompt(session.id, { parts: promptParts, model, agent: validAgent, variant })
    } catch (err) {
      console.error("[sendMessage] error:", err)
      const stillCurrent = get().currentSession?.id === session.id
      set((state) => ({
        ...(stillCurrent ? { error: String(err) } : {}),
        sending: { ...state.sending, [session.id]: false },
      }))
      if (stillCurrent) get().refreshMessages()
      throw err
    }
  },

  abortSession: async () => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) return

    try {
      await client.session.abort(session.id)
      // Mark only after the abort request succeeded — if it failed, the run
      // continues and any eventual completion is a genuine response.
      abortedSessions.add(session.id)
      set((state) => ({ sending: { ...state.sending, [session.id]: false } }))
    } catch {
      set({ error: "Failed to abort session" })
    }
  },

  refreshMessages: async () => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) return

    const sessionID = session.id
    const seq = selectSeq
    const flight = openFlight()
    try {
      const pages: FetchedPage[] = []
      let cursor: string | undefined = undefined
      for (;;) {
        const page: FetchedPage = await client.session.messagesPage(sessionID, {
          limit: pageSize(),
          cursor,
        })
        pages.push(page)

        // Commit via functional set re-reading current state (B3): the
        // planner sees commit-time messages/parts plus this fetch's
        // touched/removed sets. A fetch-next verdict at commit time
        // (state moved under us) resumes the gap-fill loop instead of
        // committing. Failure anywhere above leaves state untouched.
        let next: { cursor: string; fetchedCount: number } | null = null
        let discarded = false
        set((state) => {
          if (state.currentSession?.id !== sessionID || seq !== selectSeq) {
            discarded = true
            return {}
          }
          const decision = planRefresh(windowStateOf(state), pages, pageSize(), flightSets(flight))
          if (decision.kind === "fetch-next") {
            next = { cursor: decision.cursor, fetchedCount: decision.fetchedCount }
            return {}
          }
          return {
            messages: decision.messages,
            parts: decision.parts,
            hasMore: decision.hasMore,
            olderCursor: decision.olderCursor,
          }
        })
        if (discarded) return
        if (!next) return
        const planned: { cursor: string; fetchedCount: number } = next
        cursor = planned.cursor.startsWith("win:") ? `win:${planned.fetchedCount}` : planned.cursor
      }
    } catch (error) {
      if (get().currentSession?.id === sessionID && seq === selectSeq) {
        set({ error: "Failed to refresh messages" })
      }
    } finally {
      // Closed synchronously with the commit decision (F1): no SSE event
      // can land between planner consumption and set closure.
      closeFlight(flight)
    }
  },

  // Marks messageID (and everything after it) as pending revert, so the
  // user can re-edit and resend it. The server keeps the underlying
  // messages until the next prompt runs cleanup, or unrevertSession() below
  // undoes it — so this only flips session.revert, it doesn't delete
  // anything itself. Returns the reverted message's text/files so the
  // caller can prefill the composer.
  revertToMessage: async (messageID) => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) return { ok: false, reason: "error" }

    try {
      const updated = await client.session.revert(session.id, messageID)
      set((state) => ({
        currentSession: state.currentSession?.id === session.id ? updated : state.currentSession,
      }))
      return { ok: true, ...extractPromptFromParts(get().parts[messageID]) }
    } catch (err) {
      if (err instanceof ApiError) {
        // Older servers (pre session.revert) 404 on this route — degrade
        // gracefully instead of surfacing a generic error.
        if (err.status === 404) return { ok: false, reason: "unsupported" }
        // Expired/invalid credentials — distinct from a generic failure so
        // the caller can point the user at reconnecting rather than "retry".
        if (err.status === 401 || err.status === 403) return { ok: false, reason: "auth" }
      }
      console.error("Failed to revert message:", err)
      set({ error: "Failed to revert message" })
      return { ok: false, reason: "error" }
    }
  },

  unrevertSession: async () => {
    const client = clientFor(get().currentSession?.directory)
    const session = get().currentSession
    if (!client || !session) return

    try {
      const updated = await client.session.unrevert(session.id)
      set((state) => ({
        currentSession: state.currentSession?.id === session.id ? updated : state.currentSession,
      }))
    } catch (err) {
      console.error("Failed to unrevert session:", err)
      set({ error: "Failed to restore reverted messages" })
    }
  },

  handleEvent: (event) => {
    const { currentSession } = get()
    if (!currentSession) return

    const props = (event as any).properties || {}

    switch (event.type) {
      case "message.updated": {
        const message = (props.info || props.message) as Message | undefined
        if (!message || !isLiveEventForSession(message.sessionID, currentSession.id)) return
        for (const flight of openFlights) flight.touched.add(message.id)

        set((state) => ({
          messages: mergeIncomingMessage(state.messages, message),
          // A live update for the session on screen is proof it has content
          // to show — clear any stuck spinner even if the initial (or a
          // redundant re-focus) GET hasn't resolved yet, or never does
          // (issue #150). Only ever clears, never sets it back to true.
          isLoading: false,
        }))
        break
      }

      case "message.part.updated": {
        const part = props.part as Part | undefined
        if (!part) return
        // Only handle parts for current session
        if (part.sessionID && part.sessionID !== currentSession.id) return
        for (const flight of openFlights) flight.touched.add(part.messageID)

        set((state) => {
          const messageParts = state.parts[part.messageID] || []
          const exists = messageParts.some((p) => p.id === part.id)
          return {
            parts: {
              ...state.parts,
              [part.messageID]: exists
                ? messageParts.map((p) => (p.id === part.id ? part : p))
                : [...messageParts, part],
            },
            // See message.updated above — a live part update is just as
            // much proof of life as a message update.
            isLoading: false,
          }
        })
        break
      }

      case "message.part.delta": {
        // Token-by-token streaming: append `delta` to `field` of a part we
        // already hold (see applyPartDelta).
        const { sessionID, messageID, partID, field, delta } = props as {
          sessionID?: string
          messageID?: string
          partID?: string
          field?: string
          delta?: string
        }
        if (!messageID || !partID || !field || typeof delta !== "string") return
        if (sessionID && sessionID !== currentSession.id) return
        // A delta mutates parts in flight (#331, F1): record the message
        // as touched so a bounded fetch committing later cannot regress
        // the streamed text with its older snapshot — same rule as
        // message.part.updated above.
        for (const flight of openFlights) flight.touched.add(messageID)

        set((state) => {
          const messageParts = state.parts[messageID]
          if (!messageParts) return {}
          const next = applyPartDelta(messageParts, partID, field, delta)
          if (next === messageParts) return {}
          return { parts: { ...state.parts, [messageID]: next }, isLoading: false }
        })
        break
      }

      case "message.removed": {
        const messageID = props.messageID as string
        if (!messageID) return
        for (const flight of openFlights) flight.removed.add(messageID)
        set((state) => ({
          messages: state.messages.filter((m) => m.id !== messageID),
          parts: Object.fromEntries(Object.entries(state.parts).filter(([k]) => k !== messageID)),
        }))
        break
      }

      case "session.updated": {
        const session = (props.info || props) as Session | undefined
        if (!session?.id) return

        // A session.updated payload without usage fields must not wipe the
        // cumulative usage merged from session.usage (#343).
        const mergeUsage = (prior: Session | undefined): Session =>
          prior && session.cost === undefined && session.tokens === undefined
            ? { ...session, cost: prior.cost, tokens: prior.tokens }
            : session

        set((state) => ({
          sessions: state.sessions.map((s) => (s.id === session.id ? mergeUsage(s) : s)),
          currentSession:
            state.currentSession?.id === session.id ? mergeUsage(state.currentSession) : state.currentSession,
          isLoading: isLiveEventForSession(session.id, state.currentSession?.id) ? false : state.isLoading,
        }))
        break
      }

      case "session.usage": {
        // Cumulative session usage (v2 session.usage.updated, #343): the
        // server session total the stats UI prefers over summing messages.
        const { sessionID, cost, tokens } = props as {
          sessionID?: string
          cost?: number
          tokens?: Session["tokens"]
        }
        if (!sessionID) return
        const merge = (s: Session): Session => ({
          ...s,
          ...(cost !== undefined ? { cost } : {}),
          ...(tokens ? { tokens } : {}),
        })
        set((state) => ({
          sessions: state.sessions.map((s) => (s.id === sessionID ? merge(s) : s)),
          currentSession: state.currentSession?.id === sessionID ? merge(state.currentSession) : state.currentSession,
        }))
        break
      }
    }
  },
}))
