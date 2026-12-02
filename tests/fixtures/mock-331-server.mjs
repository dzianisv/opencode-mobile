// Stage 6 validation backend for #331 (bounded message fetch, Sentry
// OPENCODE-MOBILE-5). Validation-only fixture on the validate/331 branch;
// app code under test is main b1e250f unchanged.
//
// Seeds one session with 3,000 messages whose serialized JSON history is
// >150 MiB: every assistant message carries a collapsed bash tool part
// with a ~118 KB output (the large-tool-output shape behind the Sentry
// bodies), every user message is a short marker. Tool cards render
// collapsed in the app, so the seed stresses the network/JSON/store
// path (the OOM site) without pathological text layout.
//
// Protocol surface mirrors tests/fixtures/mock-opencode-server.ts:
// v1 REST + SSE (the app detects v1: /api/info is not JSON, /global/health
// is), v1 cursor paging (?limit=&before= + X-Next-Cursor, position cursor
// on (time.created, id), limit+1 exhaustion), plus the v2 message route
// (order/cursor/limit envelope with idle marker rows) for direct probes.
// A message GET without limit is a hard 400 here: the pre-fix fetch-all
// call shape fails loudly instead of silently returning 177 MB.
//
// Every message request is logged with query params, response byte size,
// message count and first/last ids (GET /__331/requests) so the runner
// can assert per-request bounds from evidence, not from the UI alone.
//
// SSE resync choreography: the first v1 SSE connect carries a
// session.status busy frame in its first write (the emulator harness
// delivers the first chunk reliably; later chunks stall — issue #90
// mode B). Control endpoints append a completed turn without an idle
// broadcast (missed idle), re-arm busy-on-connect, and drop SSE streams
// so the app's reconnect resync (messages limit=2 + refresh) is forced
// and observable in the request log.
//
// Usage: node tests/fixtures/mock-331-server.mjs --port 4103
import http from "node:http"
import { randomUUID } from "node:crypto"

const portArg = process.argv.indexOf("--port")
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 4103)
const DEFAULT_DIRECTORY = "/mock/project"
const SESSION_ID = "seed-331"
const SESSION_TITLE = "331 Long History Session"
const SEED_COUNT = 3000
const TOOL_OUTPUT_CHARS = 118000
const PAGE_SIZE = 25

const pad = (i) => String(i).padStart(4, "0")

// One shared filler body (line-broken so an expanded tool card stays a
// bounded 80-line text); each output is a unique header + filler slice.
const FILLER_LINE = "s331 filler line for bounded-fetch validation 0123456789 abcdefghij\n"
const FILLER = FILLER_LINE.repeat(Math.ceil(TOOL_OUTPUT_CHARS / FILLER_LINE.length) + 2)
function toolOutput(i) {
  const header = `S331-${pad(i)} tool output begin\n`
  return header + FILLER.slice(0, TOOL_OUTPUT_CHARS - header.length)
}

const sessions = new Map()
const messagesBySession = new Map()
const sseClients = new Set()
const sseV2Clients = new Set()
const requestLog = []
let seq = 0
let sendBusyOnConnect = true
let replyCounter = 0

function log(entry) {
  seq += 1
  const row = { seq, ts: new Date().toISOString(), ...entry }
  requestLog.push(row)
  console.log(`[331] #${seq} ${JSON.stringify(row)}`)
  return row
}

const seedSession = {
  id: SESSION_ID,
  slug: SESSION_ID,
  projectID: "mock-project",
  directory: DEFAULT_DIRECTORY,
  title: SESSION_TITLE,
  version: "0.0.0-mock331",
  time: { created: Date.now() - 3_600_000, updated: Date.now() - 60_000 },
}
sessions.set(SESSION_ID, seedSession)

{
  const base = Date.now() - 3_500_000
  const messages = []
  for (let i = 0; i < SEED_COUNT; i++) {
    const created = base + i * 1000
    if (i % 2 === 0) {
      messages.push({
        info: { id: `s331-msg-${pad(i)}`, sessionID: SESSION_ID, role: "user", time: { created, completed: created } },
        parts: [{ id: `s331-part-${pad(i)}`, sessionID: SESSION_ID, messageID: `s331-msg-${pad(i)}`, type: "text", text: `S331-${pad(i)} user marker` }],
      })
    } else {
      messages.push({
        info: {
          id: `s331-msg-${pad(i)}`,
          sessionID: SESSION_ID,
          role: "assistant",
          time: { created, completed: created + 4000 },
          modelID: "mock-model",
          providerID: "mock",
          cost: 0.001,
        },
        parts: [
          { id: `s331-part-${pad(i)}`, sessionID: SESSION_ID, messageID: `s331-msg-${pad(i)}`, type: "text", text: `S331-${pad(i)} assistant marker` },
          {
            id: `s331-tool-${pad(i)}`,
            sessionID: SESSION_ID,
            messageID: `s331-msg-${pad(i)}`,
            type: "tool",
            tool: "bash",
            callID: `s331-call-${pad(i)}`,
            state: {
              status: "completed",
              title: `331 bulk tool ${pad(i)}`,
              input: { command: `seed-331 ${i}` },
              output: toolOutput(i),
            },
          },
        ],
      })
    }
  }
  messagesBySession.set(SESSION_ID, messages)
}

function historyJsonBytes(messages) {
  let total = 2 + Math.max(0, messages.length - 1)
  for (const m of messages) total += Buffer.byteLength(JSON.stringify(m))
  return total
}
const seedMessages = messagesBySession.get(SESSION_ID)
const stats = {
  sessionID: SESSION_ID,
  seedMessages: SEED_COUNT,
  toolOutputChars: TOOL_OUTPUT_CHARS,
  pageSize: PAGE_SIZE,
  totalHistoryBytes: historyJsonBytes(seedMessages),
}
stats.totalHistoryMiB = Math.round((stats.totalHistoryBytes / 1048576) * 10) / 10
console.log(`[331] seeded ${SEED_COUNT} messages, history JSON ${stats.totalHistoryBytes} bytes (${stats.totalHistoryMiB} MiB)`)

function requestDirectory(req) {
  return req.headers["x-opencode-directory"] || DEFAULT_DIRECTORY
}

function json(res, status, body, headers, logEntry) {
  const data = JSON.stringify(body)
  const bytes = Buffer.byteLength(data)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": bytes, ...(headers || {}) })
  res.end(data)
  if (logEntry) log({ ...logEntry, status, responseBytes: bytes })
  return bytes
}

// Position cursor on (time.created, id), strictly-older — same semantics
// as the merged mock / upstream opencode >= 1.2.27.
const keyOf = (m) => [m.info.time.created, m.info.id]
const keyLess = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const encodeCursor = (key) => Buffer.from(JSON.stringify(key), "utf8").toString("base64url")
function decodeCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
    if (Array.isArray(parsed) && typeof parsed[0] === "number" && typeof parsed[1] === "string") return [parsed[0], parsed[1]]
  } catch {}
  return null
}
const sortedMessages = (sid) =>
  (messagesBySession.get(sid) || []).slice().sort((a, b) => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    return keyLess(ka, kb) ? -1 : keyLess(kb, ka) ? 1 : 0
  })

function v2Timeline(sid) {
  const rows = []
  for (const m of sortedMessages(sid)) {
    const text = m.parts.filter((p) => p.type === "text").map((p) => p.text || "").join("\n")
    if (m.info.role === "user") {
      rows.push({ id: m.info.id, sessionID: sid, type: "user", time: { created: m.info.time.created }, text })
    } else {
      const content = []
      if (text) content.push({ type: "text", text })
      for (const p of m.parts.filter((x) => x.type === "tool")) {
        content.push({
          type: "tool",
          id: p.callID,
          name: p.tool,
          state: {
            status: "completed",
            input: p.state?.input,
            content: [{ type: "text", text: p.state?.output || "" }],
            metadata: { title: p.state?.title },
          },
        })
      }
      rows.push({
        id: m.info.id,
        sessionID: sid,
        type: "assistant",
        time: { created: m.info.time.created, completed: m.info.time.completed },
        content,
        cost: m.info.cost,
      })
    }
    if (sid === SESSION_ID) rows.push({ id: `s331-marker-${m.info.id}`, sessionID: sid, type: "idle", time: { created: m.info.time.created } })
  }
  return rows
}

function broadcast(type, properties) {
  const line = `data: ${JSON.stringify({ type, properties })}\n\n`
  for (const res of sseClients) {
    try {
      res.write(line)
    } catch {
      sseClients.delete(res)
    }
  }
}
function broadcastV2(type, data) {
  const line = `data: ${JSON.stringify({ type, data })}\n\n`
  for (const res of sseV2Clients) {
    try {
      res.write(line)
    } catch {
      sseV2Clients.delete(res)
    }
  }
}

const busyFrame = `data: ${JSON.stringify({ type: "session.status", properties: { sessionID: SESSION_ID, status: { type: "busy" } } })}\n\n`

function openSse(req, res, clients, firstFrame, label) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
  const withBusy = label === "v1" && sendBusyOnConnect
  if (withBusy) sendBusyOnConnect = false
  // Single first write: comment + optional busy frame + heartbeat comment.
  // The emulator harness delivers the first chunk; later chunks may stall.
  res.write(firstFrame + (withBusy ? busyFrame : "") + ": ping\n\n")
  clients.add(res)
  log({ kind: "sse-connect", label, busySent: withBusy, clients: clients.size })
  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n")
    } catch {
      clearInterval(heartbeat)
    }
  }, 2000)
  req.on("close", () => {
    clearInterval(heartbeat)
    clients.delete(res)
    log({ kind: "sse-disconnect", label, clients: clients.size })
  })
}

function dropSse() {
  const v1 = sseClients.size
  const v2 = sseV2Clients.size
  for (const res of [...sseClients, ...sseV2Clients]) {
    try {
      res.end()
    } catch {}
  }
  sseClients.clear()
  sseV2Clients.clear()
  log({ kind: "sse-drop", v1Clients: v1, v2Clients: v2 })
}

function appendTurn(sid, userText, replyText, broadcastIdle) {
  const list = messagesBySession.get(sid)
  if (!list) return null
  const now = Date.now()
  const uid = `live-user-${randomUUID().slice(0, 8)}`
  const user = {
    info: { id: uid, sessionID: sid, role: "user", time: { created: now, completed: now } },
    parts: [{ id: `${uid}-p`, sessionID: sid, messageID: uid, type: "text", text: userText }],
  }
  list.push(user)
  broadcast("message.updated", { info: user.info })
  broadcast("message.part.updated", { part: user.parts[0] })
  const aid = `live-asst-${randomUUID().slice(0, 8)}`
  const assistant = {
    info: { id: aid, sessionID: sid, role: "assistant", time: { created: now + 1, completed: now + 2 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [{ id: `${aid}-p`, sessionID: sid, messageID: aid, type: "text", text: replyText }],
  }
  list.push(assistant)
  broadcast("message.updated", { info: assistant.info })
  broadcast("message.part.updated", { part: assistant.parts[0] })
  if (broadcastIdle) {
    broadcast("session.status", { sessionID: sid, status: { type: "idle" } })
    broadcastV2("session.execution.succeeded", { sessionID: sid })
  }
  const session = sessions.get(sid)
  if (session) session.time.updated = now + 2
  return { user, assistant }
}

function scheduleReply(sid) {
  replyCounter += 1
  const n = replyCounter
  broadcast("session.status", { sessionID: sid, status: { type: "busy" } })
  broadcastV2("session.execution.started", { sessionID: sid })
  setTimeout(() => {
    const list = messagesBySession.get(sid)
    if (!list) return
    const now = Date.now()
    const aid = `live-asst-${n}`
    const assistant = {
      info: { id: aid, sessionID: sid, role: "assistant", time: { created: now, completed: now }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
      parts: [{ id: `${aid}-p`, sessionID: sid, messageID: aid, type: "text", text: `331 reply ${n} bounded refresh proof` }],
    }
    list.push(assistant)
    broadcast("message.updated", { info: assistant.info })
    broadcast("message.part.updated", { part: assistant.parts[0] })
    broadcast("session.status", { sessionID: sid, status: { type: "idle" } })
    broadcastV2("session.execution.succeeded", { sessionID: sid })
    log({ kind: "turn-completed", sessionID: sid, reply: n, assistantID: aid })
  }, 1500)
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${port}`)
  const path = url.pathname
  const method = req.method || "GET"
  const query = Object.fromEntries(url.searchParams.entries())

  if (method === "GET" && path === "/__331/stats") return json(res, 200, stats)
  if (method === "GET" && path === "/__331/requests") return json(res, 200, { stats, requests: requestLog })
  if (method === "POST" && path === "/__331/arm-busy-drop") {
    const turn = appendTurn(SESSION_ID, "331 resync probe", "331 resync reply bounded resync proof", false)
    sendBusyOnConnect = true
    log({ kind: "control", action: "arm-busy-drop", userID: turn?.user.info.id, assistantID: turn?.assistant.info.id })
    dropSse()
    return json(res, 200, { ok: true, seq })
  }
  if (method === "POST" && path === "/__331/drop-sse") {
    log({ kind: "control", action: "drop-sse" })
    dropSse()
    return json(res, 200, { ok: true, seq })
  }

  if (method === "GET" && path === "/api/info") {
    res.writeHead(404, { "Content-Type": "text/plain" })
    return res.end("not a v2 server")
  }
  if (method === "GET" && path === "/global/health") return json(res, 200, { healthy: true, version: "0.0.0-mock331" })
  if (method === "GET" && path === "/project/current")
    return json(res, 200, { id: "mock-project", name: "mock-project", path: { cwd: DEFAULT_DIRECTORY, root: DEFAULT_DIRECTORY, absolute: DEFAULT_DIRECTORY } })
  if (method === "GET" && path === "/project")
    return json(res, 200, [{ id: "mock-project", name: "mock-project", path: { cwd: DEFAULT_DIRECTORY, root: DEFAULT_DIRECTORY, absolute: DEFAULT_DIRECTORY } }])
  if (method === "GET" && path === "/path")
    return json(res, 200, { home: "/mock/home", state: "/mock/home/.local/state/opencode", config: "/mock/home/.config/opencode", worktree: DEFAULT_DIRECTORY, directory: DEFAULT_DIRECTORY })
  if (method === "GET" && path === "/agent") return json(res, 200, [{ name: "build", mode: "primary", options: {} }])
  if (method === "GET" && path === "/command") return json(res, 200, [])
  if (method === "GET" && path === "/provider")
    return json(res, 200, {
      all: [
        {
          id: "mock",
          name: "Mock Provider",
          models: {
            "mock-model": {
              id: "mock-model",
              name: "Mock Model",
              attachment: false,
              reasoning: false,
              tool_call: true,
              limit: { context: 8000, output: 2000 },
              status: "active",
              variants: { low: { reasoningEffort: "low" }, medium: { reasoningEffort: "medium" }, high: { reasoningEffort: "high" } },
            },
          },
        },
      ],
      default: { mock: "mock-model" },
      connected: ["mock"],
    })
  if (method === "GET" && path === "/file") return json(res, 200, [])
  if (method === "GET" && (path === "/permission" || path === "/question")) return json(res, 200, [])

  if (method === "GET" && path === "/global/event") return openSse(req, res, sseClients, ": connected\n\n", "v1")
  if (method === "GET" && path === "/api/event")
    return openSse(req, res, sseV2Clients, `data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`, "v2")

  if (method === "POST" && path === "/session") {
    const id = randomUUID()
    const now = Date.now()
    const session = { id, slug: id.slice(0, 8), projectID: "mock-project", directory: requestDirectory(req), title: "Mock Session", version: "0.0.0-mock331", time: { created: now, updated: now } }
    sessions.set(id, session)
    messagesBySession.set(id, [])
    return json(res, 200, session)
  }
  if (method === "GET" && path === "/experimental/session") return json(res, 200, Array.from(sessions.values()))
  if (method === "GET" && path === "/session") {
    if (url.searchParams.get("roots") === "true") return json(res, 200, Array.from(sessions.values()))
    const dir = requestDirectory(req)
    return json(res, 200, Array.from(sessions.values()).filter((s) => s.directory === dir))
  }

  const sessionGet = path.match(/^\/session\/([^/]+)$/)
  if (method === "GET" && sessionGet) {
    const session = sessions.get(sessionGet[1])
    if (!session || session.directory !== requestDirectory(req)) return json(res, 404, { error: `unknown session ${sessionGet[1]}` })
    return json(res, 200, session)
  }

  const v1Message = path.match(/^\/session\/([^/]+)\/message$/)
  if (method === "GET" && v1Message) {
    const sid = v1Message[1]
    const session = sessions.get(sid)
    if (!session || session.directory !== requestDirectory(req)) return json(res, 404, { error: `unknown session ${sid}` })
    const limitParam = url.searchParams.get("limit")
    const beforeParam = url.searchParams.get("before")
    if (limitParam === null) {
      return json(res, 400, { error: "331 validation server: limit is required (unbounded fetch rejected)" }, undefined, {
        kind: "message",
        method,
        path,
        query,
        sessionID: sid,
        violation: "NO_LIMIT",
      })
    }
    const limit = Number.parseInt(limitParam, 10)
    if (!Number.isFinite(limit) || limit <= 0) {
      return json(res, 400, { error: "331 validation server: limit must be a positive integer" }, undefined, {
        kind: "message",
        method,
        path,
        query,
        sessionID: sid,
        violation: "BAD_LIMIT",
      })
    }
    const all = sortedMessages(sid)
    const beforeKey = beforeParam ? decodeCursor(beforeParam) : null
    const candidates = beforeKey ? all.filter((m) => keyLess(keyOf(m), beforeKey)) : all
    const hasMore = candidates.length > limit
    const page = candidates.slice(-limit)
    const headers = {}
    let nextCursor = null
    if (hasMore && page.length > 0) {
      nextCursor = encodeCursor(keyOf(page[0]))
      headers["X-Next-Cursor"] = nextCursor
    }
    return json(res, 200, page, headers, {
      kind: "message",
      method,
      path,
      query,
      sessionID: sid,
      limit,
      before: beforeParam || null,
      messageCount: page.length,
      firstID: page[0]?.info.id || null,
      lastID: page[page.length - 1]?.info.id || null,
      nextCursor: nextCursor ? "present" : null,
    })
  }

  const v2Message = path.match(/^\/api\/session\/([^/]+)\/message$/)
  if (method === "GET" && v2Message) {
    const sid = v2Message[1]
    const session = sessions.get(sid)
    if (!session || session.directory !== requestDirectory(req)) return json(res, 404, { error: `unknown session ${sid}` })
    const order = url.searchParams.get("order")
    const cursorParam = url.searchParams.get("cursor")
    if (order && cursorParam) return json(res, 400, { error: "order and cursor cannot be combined" })
    const parsed = Number.parseInt(url.searchParams.get("limit") || "50", 10)
    const rawLimit = Number.isFinite(parsed) && parsed > 0 ? parsed : 50
    const timeline = v2Timeline(sid)
    let end = timeline.length
    if (cursorParam) {
      const idx = timeline.findIndex((r) => r.id === cursorParam)
      if (idx === -1) return json(res, 200, { data: [], cursor: { next: null } })
      end = idx
    }
    const start = Math.max(0, end - rawLimit)
    const pageRows = timeline.slice(start, end).reverse()
    if (pageRows.length === 0) return json(res, 200, { data: [], cursor: { next: null } })
    return json(res, 200, { data: pageRows, cursor: { next: pageRows[pageRows.length - 1].id } }, undefined, {
      kind: "v2-message",
      method,
      path,
      query,
      sessionID: sid,
      limit: rawLimit,
      rowCount: pageRows.length,
      firstID: pageRows[0]?.id || null,
      lastID: pageRows[pageRows.length - 1]?.id || null,
    })
  }

  const prompt = path.match(/^\/session\/([^/]+)\/prompt_async$/)
  if (method === "POST" && prompt) {
    const sid = prompt[1]
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      if (!sessions.has(sid)) return json(res, 404, { error: `unknown session ${sid}` })
      let text = ""
      try {
        const parsed = JSON.parse(body || "{}")
        if (Array.isArray(parsed.parts)) text = parsed.parts.filter((p) => p.type === "text").map((p) => p.text || "").join("\n")
      } catch {}
      const list = messagesBySession.get(sid)
      const now = Date.now()
      const uid = `live-user-${randomUUID().slice(0, 8)}`
      const user = {
        info: { id: uid, sessionID: sid, role: "user", time: { created: now, completed: now } },
        parts: [{ id: `${uid}-p`, sessionID: sid, messageID: uid, type: "text", text }],
      }
      list.push(user)
      log({ kind: "prompt", sessionID: sid, userID: uid, text })
      json(res, 200, { ok: true })
      broadcast("message.updated", { info: user.info })
      broadcast("message.part.updated", { part: user.parts[0] })
      scheduleReply(sid)
    })
    return
  }

  const abort = path.match(/^\/session\/([^/]+)\/abort$/)
  if (method === "POST" && abort) return json(res, 200, true)

  json(res, 404, { error: `mock-331-server: no handler for ${method} ${path}` }, undefined, { kind: "other", method, path, query })
})

server.listen(port, "0.0.0.0", () => console.log(`[331] validation server listening on :${port}`))
