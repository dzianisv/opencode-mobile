// #331 byte-bound harness backend (design §6.1).
//
// One mock, mode-selected by env (the runner restarts it per mode):
//   HP_V2=1           v2 routes (/api/info JSON identity, /api/session,
//                     /api/session/:id/message {data,cursor:{next}},
//                     /api/event). Without it /api/info returns HTML so
//                     the app detects v1.
//   HP_V1_FALLBACK=1  v1 message GETs ignore before/cursor and never
//                     send X-Next-Cursor: limit=N returns the newest N
//                     rows (window semantics of old servers).
//   HP_CHUNKED=1      message responses stream chunked (no
//                     Content-Length).
//   HP_GZIP=1         message responses gzip-encoded (Content-Length is
//                     the compressed size).
//
// Seeds (v1 shapes stored once; v2 rows derived for the v2 session):
//   hp-history     3,000 messages, ~118 KiB tool outputs with END
//                  markers (~172 MiB history) — deep-scroll + stub Load.
//   hp-hugepart    one 100 MiB tool part. hp-part50 / hp-part25 /
//                  hp-part9 / hp-part7: 50 / 25 / 9 / 7.6 MiB parts
//                  (part7 body ~7.9 MiB = A15a; part9 body >8 MiB =
//                  A15b/c).
//   hp-hugetext    one 30 MiB text part. hp-text5: 5 MiB text part.
//   hp-sse         50 MiB tool part; 3 s after the first message GET
//                  the mock swaps the part server-side and emits a
//                  50 MiB message.part.updated (oversize drop leg).
//   hp-sse-small   small tool part; 3 s after the first message GET a
//                  ~2.5 Mi-char message.part.updated lands (under the
//                  4 Mi parser cap: applied directly, no resync).
//   hp-perm        permission list carries a 5 MiB metadata blob; an
//                  oversize permission.asked is emitted 3 s after the
//                  first message GET.
//   hp-v2-hugepart (v2) oldest row is a 100 MiB tool part, then 2,000
//                  marker rows; 24 small sibling chats. Load-full must
//                  scan >= 40 raw pages.
//   hp-fallback-small 4,000 x ~1 KiB messages.
//
// Every message GET and SSE connect/emit is logged with epoch-ms
// timestamps (GET /__hp/requests) so the assert script grades bounds
// from evidence. Usage: node mock-331-hugepart-server.mjs --port 4105
import http from "node:http"
import zlib from "node:zlib"

const portArg = process.argv.indexOf("--port")
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 4105)
const DIR = "/mock/project"
const MiB = 1024 * 1024
const V2 = process.env.HP_V2 === "1"
const FALLBACK = process.env.HP_V1_FALLBACK === "1"
const CHUNKED = process.env.HP_CHUNKED === "1"
const GZIP = process.env.HP_GZIP === "1"

function filler(chars, tag) {
  const line = `${tag} filler line 0123456789 abcdefghijklmnopqrstuvwxyz\n`
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars)
}
function fillerParas(chars) {
  const para = "## HP section\n\n" + filler(3800, "hp-text") + "\n"
  // END must survive at the very end: slice the filler body first,
  // then append END (slicing after appending cut END off entirely).
  const end = "\nHP-TEXT-END\n"
  const body = ("HP-TEXT-BEGIN\n\n" + para.repeat(Math.ceil(chars / para.length))).slice(0, chars - end.length)
  return body + end
}

const sessions = new Map()
const messagesBySession = new Map()
let v1f1TargetServes = 0
const log = []
let seq = 0
const pad = (i) => String(i).padStart(4, "0")

function seed(id, title, build) {
  sessions.set(id, {
    id,
    slug: id,
    projectID: "mock-project",
    directory: DIR,
    title,
    version: "0.0.0-hp",
    time: { created: Date.now() - 7200000, updated: Date.now() - 60000 },
  })
  messagesBySession.set(id, build())
}

function smallMsg(sid, i, base) {
  const created = base + i * 1000
  if (i % 2 === 0)
    return {
      info: { id: `${sid}-m${pad(i)}`, sessionID: sid, role: "user", time: { created, completed: created } },
      parts: [{ id: `${sid}-p${pad(i)}`, sessionID: sid, messageID: `${sid}-m${pad(i)}`, type: "text", text: `HP ${sid} user ${i}` }],
    }
  return {
    info: { id: `${sid}-m${pad(i)}`, sessionID: sid, role: "assistant", time: { created, completed: created + 500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [
      { id: `${sid}-p${pad(i)}`, sessionID: sid, messageID: `${sid}-m${pad(i)}`, type: "text", text: `HP ${sid} assistant ${i}` },
      {
        id: `${sid}-t${pad(i)}`,
        sessionID: sid,
        messageID: `${sid}-m${pad(i)}`,
        type: "tool",
        tool: "bash",
        callID: `${sid}-c${pad(i)}`,
        state: { status: "completed", title: `hp bulk ${i}`, input: { command: `seed ${i}` }, output: `HP-OUT-${i}\n` + filler(118000, `hist${i}`) + `\nHP-OUT-END-${i}` },
      },
    ],
  }
}

function textOnly(sid, i, base) {
  const m = smallMsg(sid, i, base)
  m.parts = m.parts.filter((p) => p.type === "text")
  return m
}

function hugeToolMsg(sid, base, title, output, textLead) {
  return {
    info: { id: `${sid}-mHUGE`, sessionID: sid, role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [
      { id: `${sid}-pHUGE`, sessionID: sid, messageID: `${sid}-mHUGE`, type: "text", text: textLead },
      {
        id: `${sid}-tHUGE`,
        sessionID: sid,
        messageID: `${sid}-mHUGE`,
        type: "tool",
        tool: "bash",
        callID: `${sid}-cHUGE`,
        state: { status: "completed", title, input: { command: "cat /dev/big" }, output },
      },
    ],
  }
}

seed("hp-history", "HP History Session", () => {
  const base = Date.now() - 3500000
  const out = []
  for (let i = 0; i < 3000; i++) out.push(smallMsg("hp-history", i, base))
  return out
})

function partSession(sid, title, mib, label) {
  seed(sid, title, () => {
    const base = Date.now() - 600000
    const out = []
    for (let i = 0; i < 29; i++) out.push(textOnly(sid, i, base))
    out.push(
      hugeToolMsg(sid, base, `HP part${label} bash`, `HP-TOOL${label}-BEGIN\n` + filler(Math.floor(mib * MiB), `part${label}`) + `\nHP-TOOL${label}-END`, `HP-PART${label}-BEGIN tool output ${label} MiB`),
    )
    return out
  })
}
partSession("hp-hugepart", "HP Huge Part Session", 100, "")
partSession("hp-part50", "HP Part50 Session", 50, "50")
partSession("hp-part25", "HP Part25 Session", 25, "25")
partSession("hp-part9", "HP Part9 Session", 9, "9")
partSession("hp-part7", "HP Part7 Session", 7.6, "7")

function textSession(sid, title, mib) {
  seed(sid, title, () => {
    const base = Date.now() - 600000
    const out = []
    for (let i = 0; i < 29; i++) out.push(textOnly(sid, i, base))
    out.push({
      info: { id: `${sid}-mHUGE`, sessionID: sid, role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
      parts: [{ id: `${sid}-pHUGE`, sessionID: sid, messageID: `${sid}-mHUGE`, type: "text", text: fillerParas(mib * MiB) }],
    })
    return out
  })
}
textSession("hp-text5", "HP Text5 Session", 5)
textSession("hp-hugetext", "HP Huge Text Session", 30)

seed("hp-sse", "HP SSE Session", () => {
  const base = Date.now() - 600000
  const out = []
  for (let i = 0; i < 29; i++) out.push(textOnly("hp-sse", i, base))
  out.push(hugeToolMsg("hp-sse", base, "HP sse bash", "HP-TOOL-BEGIN\n" + filler(50 * MiB, "ssepart") + "\nHP-TOOL-END", "HP-SSE-BEGIN tool output 50 MiB"))
  return out
})

seed("hp-sse-small", "HP SSE Small Session", () => {
  const base = Date.now() - 600000
  const out = []
  for (let i = 0; i < 29; i++) out.push(textOnly("hp-sse-small", i, base))
  out.push(hugeToolMsg("hp-sse-small", base, "HP sse small bash", "HP-SSESMALL-WAITING", "HP-SSESMALL session"))
  return out
})

seed("hp-perm", "HP Perm Session", () => {
  const base = Date.now() - 600000
  const out = []
  for (let i = 0; i < 10; i++) out.push(textOnly("hp-perm", i, base))
  return out
})

seed("hp-fallback-small", "HP Fallback Small Session", () => {
  const base = Date.now() - 4500000
  const out = []
  for (let i = 0; i < 4000; i++) {
    const created = base + i * 1000
    out.push({
      info: { id: `hp-fallback-small-m${pad(i)}`, sessionID: "hp-fallback-small", role: i % 2 === 0 ? "user" : "assistant", time: { created, completed: created } },
      parts: [{ id: `hp-fallback-small-p${pad(i)}`, sessionID: "hp-fallback-small", messageID: `hp-fallback-small-m${pad(i)}`, type: "text", text: `HP fallback ${i} ` + filler(1000, "fb") }],
    })
  }
  return out
})

// --- Stage 6 variant seeds (throwaway validation branch only) -------------
// hp-grouped: newest assistant message carries 3 tool parts (one 25 MiB)
// + reasoning, so compact display mode folds it into an activity group
// (count >= 3). Fixtures before Stage 6 never put a huge part in a group.
function groupedMsg(sid, base, hugeTitle, hugeOutput, hugeInput, hugeTool, prefix) {
  return {
    info: { id: `${sid}-mGROUP`, sessionID: sid, role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [
      { id: `${sid}-pGROUP`, sessionID: sid, messageID: `${sid}-mGROUP`, type: "text", text: `${prefix}-BEGIN grouped huge tool below` },
      { id: `${sid}-rGROUP`, sessionID: sid, messageID: `${sid}-mGROUP`, type: "reasoning", text: `${prefix}-THINKING grouped reasoning` },
      {
        id: `${sid}-tG1`,
        sessionID: sid,
        messageID: `${sid}-mGROUP`,
        type: "tool",
        tool: "bash",
        callID: `${sid}-cG1`,
        state: { status: "completed", title: `${prefix} small one`, input: { command: "echo one" }, output: `${prefix}-SMALL-1` },
      },
      {
        id: `${sid}-tGHUGE`,
        sessionID: sid,
        messageID: `${sid}-mGROUP`,
        type: "tool",
        tool: hugeTool,
        callID: `${sid}-cGHUGE`,
        state: { status: "completed", title: hugeTitle, input: hugeInput, output: hugeOutput },
      },
      {
        id: `${sid}-tG2`,
        sessionID: sid,
        messageID: `${sid}-mGROUP`,
        type: "tool",
        tool: "bash",
        callID: `${sid}-cG2`,
        state: { status: "completed", title: `${prefix} small two`, input: { command: "echo two" }, output: `${prefix}-SMALL-2` },
      },
    ],
  }
}

seed("hp-grouped", "HP Grouped Session", () => {
  const base = Date.now() - 600000
  const out = []
  for (let i = 0; i < 29; i++) out.push(textOnly("hp-grouped", i, base))
  out.push(
    groupedMsg(
      "hp-grouped",
      base,
      "HP grouped huge bash",
      "HP-GROUP-TOOL-BEGIN\n" + filler(25 * MiB, "grouped") + "\nHP-GROUP-TOOL-END",
      { command: "cat /dev/big" },
      "bash",
      "HP-GROUP",
    ),
  )
  return out
})

// hp-grouped-deep: hostile variant — depth-40 nested tool input inside a
// grouped message with a 12 MiB output (shaping depth bound is 32).
function nestDepth(depth) {
  let cur = { leaf: "HP-DEEP-LEAF", blob: filler(2000, "deep") }
  for (let i = 0; i < depth; i++) cur = { level: i, child: cur, tag: `HP-DEEP-L${i}` }
  return cur
}
seed("hp-grouped-deep", "HP Grouped Deep Session", () => {
  const base = Date.now() - 600000
  const out = []
  for (let i = 0; i < 29; i++) out.push(textOnly("hp-grouped-deep", i, base))
  out.push(
    groupedMsg(
      "hp-grouped-deep",
      base,
      "HP deep grouped tool",
      "HP-DEEP-TOOL-BEGIN\n" + filler(12 * MiB, "deepout") + "\nHP-DEEP-TOOL-END",
      { command: "cat /dev/big", payload: nestDepth(40) },
      "generic-tool",
      "HP-DEEP",
    ),
  )
  return out
})

// hp-v1f1: v1 pageContaining F1 surface. 1,000 newer rows (500 assistant
// rows with ~118 KiB tool outputs, ~56 MiB raw) sit above a target
// message whose tool part is 25 MiB. A Load-full scan from the newest
// page accumulates <=64 MiB before the containing page and crosses
// 64 MiB only on the containing page itself — the page the pre-F1
// budget vetoed.
seed("hp-v1f1", "HP V1F1 Session", () => {
  const base = Date.now() - 3600000
  const out = []
  for (let i = 0; i < 5; i++) out.push(textOnly("hp-v1f1", i, base))
  out.push({
    info: { id: "hp-v1f1-mTARGET", sessionID: "hp-v1f1", role: "assistant", time: { created: base + 10000, completed: base + 10500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [
      { id: "hp-v1f1-pTARGET", sessionID: "hp-v1f1", messageID: "hp-v1f1-mTARGET", type: "text", text: "HP-V1F1-BEGIN target below" },
      {
        id: "hp-v1f1-tTARGET",
        sessionID: "hp-v1f1",
        messageID: "hp-v1f1-mTARGET",
        type: "tool",
        tool: "bash",
        callID: "hp-v1f1-cTARGET",
        state: { status: "completed", title: "HP v1f1 bash", input: { command: "cat /dev/big" }, output: "HP-V1F1-TOOL-BEGIN-V1\n" + filler(25 * MiB, "v1f1") + "\nHP-V1F1-TOOL-END-V1" },
      },
    ],
  })
  for (let i = 0; i < 1000; i++) {
    const created = base + 20000 + i * 1000
    if (i % 2 === 0) {
      out.push({
        info: { id: `hp-v1f1-m${1000 + i}`, sessionID: "hp-v1f1", role: "user", time: { created, completed: created } },
        parts: [{ id: `hp-v1f1-p${1000 + i}`, sessionID: "hp-v1f1", messageID: `hp-v1f1-m${1000 + i}`, type: "text", text: `HP-V1F1 user ${i}` }],
      })
    } else {
      out.push({
        info: { id: `hp-v1f1-m${1000 + i}`, sessionID: "hp-v1f1", role: "assistant", time: { created, completed: created + 500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
        parts: [
          { id: `hp-v1f1-p${1000 + i}`, sessionID: "hp-v1f1", messageID: `hp-v1f1-m${1000 + i}`, type: "text", text: `HP-V1F1 assistant ${i}` },
          {
            id: `hp-v1f1-t${1000 + i}`,
            sessionID: "hp-v1f1",
            messageID: `hp-v1f1-m${1000 + i}`,
            type: "tool",
            tool: "bash",
            callID: `hp-v1f1-c${1000 + i}`,
            state: { status: "completed", title: `hp v1f1 bulk ${i}`, input: { command: `seed ${i}` }, output: `HP-V1F1-OUT-${i}\n` + filler(118000, `v1f1bulk${i}`) + `\nHP-V1F1-OUT-END-${i}` },
          },
        ],
      })
    }
  }
  return out
})

// v2 seeds: 24 small chats + the hugepart chat (oldest row = 100 MiB
// tool part, then 2,000 marker rows).
const v2Sessions = []
for (let n = 1; n <= 24; n++) {
  const id = `hp-v2-small-${pad(n)}`
  v2Sessions.push({
    id,
    projectID: "mock-project",
    title: `HP V2 Small ${n}`,
    location: { directory: DIR },
    time: { created: Date.now() - 3600000, updated: Date.now() - 60000 },
  })
}
v2Sessions.push({
  id: "hp-v2-hugepart",
  projectID: "mock-project",
  title: "HP V2 Huge Session",
  location: { directory: DIR },
  time: { created: Date.now() - 3600000, updated: Date.now() - 60000 },
})

function v2Rows(sid) {
  if (sid !== "hp-v2-hugepart") {
    const base = Date.now() - 600000
    return [
      { id: `${sid}-m0`, sessionID: sid, type: "user", time: { created: base }, text: `HP v2 small ${sid}` },
      { id: `${sid}-m1`, sessionID: sid, type: "assistant", time: { created: base + 1000, completed: base + 1500 }, content: [{ type: "text", text: "HP v2 small reply" }] },
    ]
  }
  const base = Date.now() - 2500000
  const rows = [
    {
      id: "hp-v2-mHUGE",
      sessionID: sid,
      type: "assistant",
      time: { created: base, completed: base + 500 },
      content: [
        { type: "text", text: "HP-V2-BEGIN the tool output below is 100 MiB" },
        {
          type: "tool",
          id: "hp-v2-cHUGE",
          name: "bash",
          state: {
            status: "completed",
            input: { command: "cat /dev/big" },
            content: [{ type: "text", text: "HP-V2-TOOL-BEGIN\n" + filler(100 * MiB, "v2huge") + "\nHP-V2-TOOL-END" }],
            metadata: { title: "HP v2 huge bash" },
          },
          time: { created: base, completed: base + 500 },
        },
      ],
    },
  ]
  for (let i = 0; i < 2000; i++) {
    const created = base + 1000 + i * 1000
    if (i % 2 === 0) rows.push({ id: `hp-v2-m${pad(i)}`, sessionID: sid, type: "user", time: { created }, text: `HP-V2-MARKER-${i}` })
    else
      rows.push({
        id: `hp-v2-m${pad(i)}`,
        sessionID: sid,
        type: "assistant",
        time: { created, completed: created + 500 },
        content: [{ type: "text", text: `HP-V2-MARKER-${i}` }],
      })
  }
  return rows
}
const v2RowCache = new Map()

// --- request log ------------------------------------------------------------
function logReq(entry) {
  seq += 1
  const row = { seq, ts: Date.now(), ...entry }
  log.push(row)
  console.log(`[hp] #${seq} ${JSON.stringify(row)}`)
}
function logSse(kind, sessionID) {
  logReq({ kind, sessionID })
}

const stats = { sessions: {}, mode: { v2: V2, fallback: FALLBACK, chunked: CHUNKED, gzip: GZIP } }
for (const [id, msgs] of messagesBySession) {
  let bytes = 2
  for (const m of msgs) bytes += Buffer.byteLength(JSON.stringify(m)) + 1
  stats.sessions[id] = { messages: msgs.length, historyBytes: bytes }
}
console.log(`[hp] seeded ${JSON.stringify(stats.mode)}`)

// --- response helpers -------------------------------------------------------
function sendBody(res, status, data, headers, isMessage) {
  const buf = Buffer.from(data, "utf8")
  if (isMessage && GZIP) {
    const gz = zlib.gzipSync(buf)
    res.writeHead(status, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": gz.length, ...(headers || {}) })
    res.end(gz)
    return gz.length
  }
  if (isMessage && CHUNKED) {
    res.writeHead(status, { "Content-Type": "application/json", ...(headers || {}) })
    const step = 256 * 1024
    let off = 0
    const writeNext = () => {
      if (off >= buf.length) return res.end()
      const slice = buf.subarray(off, off + step)
      off += step
      if (!res.write(slice)) res.once("drain", writeNext)
      else writeNext()
    }
    writeNext()
    return buf.length
  }
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": buf.length, ...(headers || {}) })
  res.end(buf)
  return buf.length
}
function json(res, status, body, headers) {
  return sendBody(res, status, typeof body === "string" ? body : JSON.stringify(body), headers, false)
}

// --- paging -----------------------------------------------------------------
const keyOf = (m) => [m.info.time.created, m.info.id]
const keyLess = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const enc = (k) => Buffer.from(JSON.stringify(k), "utf8").toString("base64url")
function dec(raw) {
  try {
    const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
    if (Array.isArray(p)) return p
  } catch {}
  return null
}
const sorted = (sid) => (messagesBySession.get(sid) || []).slice().sort((a, b) => (keyLess(keyOf(a), keyOf(b)) ? -1 : 1))
const rowJsonCache = new Map()
function rowsJson(rows) {
  return "[" + rows.map((m) => {
    let s = rowJsonCache.get(m.info.id)
    if (!s) {
      s = JSON.stringify(m)
      rowJsonCache.set(m.info.id, s)
    }
    return s
  }).join(",") + "]"
}

// --- SSE --------------------------------------------------------------------
const sseClients = new Set()
function broadcastV1(type, properties) {
  const frame = `data: ${JSON.stringify({ type, properties })}\n\n`
  for (const res of sseClients) {
    try {
      res.write(frame)
    } catch {}
  }
}
const sseTriggered = new Set()
function maybeTriggerSse(sid) {
  if (sseTriggered.has(sid)) return
  if (sid !== "hp-sse" && sid !== "hp-sse-small" && sid !== "hp-perm") return
  sseTriggered.add(sid)
  setTimeout(() => {
    if (sid === "hp-sse") {
      const msgs = messagesBySession.get(sid)
      const huge = msgs[msgs.length - 1]
      huge.parts[1].state.output = "HP-SSE-EVENT-BEGIN\n" + filler(50 * MiB, "sseevent") + "\nHP-SSE-EVENT-END"
      rowJsonCache.delete(huge.info.id)
      logSse("sse-emit", sid)
      broadcastV1("message.part.updated", { part: huge.parts[1] })
    } else if (sid === "hp-sse-small") {
      const msgs = messagesBySession.get(sid)
      const huge = msgs[msgs.length - 1]
      huge.parts[1].state.output = "HP-SSESMALL-BEGIN\n" + filler(Math.floor(2.5 * MiB), "ssesmall") + "\nHP-SSESMALL-END"
      rowJsonCache.delete(huge.info.id)
      logSse("sse-emit", sid)
      broadcastV1("message.part.updated", { part: huge.parts[1] })
    } else if (sid === "hp-perm") {
      logSse("sse-emit", sid)
      broadcastV1("permission.asked", { ...permRequest(), metadata: { blob: filler(5 * MiB, "permblob") } })
    }
  }, 3000)
}

// --- permissions ------------------------------------------------------------
let permPending = true
function permRequest() {
  return { id: "hp-perm-1", sessionID: "hp-perm", permission: "bash", patterns: ["cat /dev/big"], metadata: { blob: filler(5 * MiB, "permblob") } }
}

// --- server -----------------------------------------------------------------
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${port}`)
  const path = url.pathname
  const method = req.method || "GET"

  if (method === "GET" && path === "/__hp/stats") return json(res, 200, stats)
  if (method === "GET" && path === "/__hp/requests") return json(res, 200, log)
  if (method === "GET" && path === "/global/health") return json(res, 200, { healthy: true, version: "0.0.0-hp" })
  if (method === "GET" && path === "/api/info") {
    if (V2) return json(res, 200, { version: "2.0.0-hp" })
    res.writeHead(200, { "Content-Type": "text/html" })
    return res.end("<html>spa</html>")
  }

  if (V2) {
    if (method === "GET" && path === "/api/project") return json(res, 200, [{ id: "mock-project", canonical: DIR }])
    if (method === "GET" && path === "/api/location") return json(res, 200, { directory: DIR, project: { canonical: DIR } })
    if (method === "GET" && path === "/api/session") return json(res, 200, { data: v2Sessions })
    const sGet = path.match(/^\/api\/session\/([^/]+)$/)
    if (method === "GET" && sGet) {
      const s = v2Sessions.find((x) => x.id === sGet[1])
      return s ? json(res, 200, { data: s }) : json(res, 404, { error: "no session" })
    }
    const mGet = path.match(/^\/api\/session\/([^/]+)\/message$/)
    if (method === "GET" && mGet) {
      const sid = mGet[1]
      if (!v2RowCache.has(sid)) v2RowCache.set(sid, v2Rows(sid))
      const timeline = v2RowCache.get(sid)
      const limitRaw = url.searchParams.get("limit")
      const limit = limitRaw === null ? 50 : Number(limitRaw)
      const cursorParam = url.searchParams.get("cursor")
      let end = timeline.length
      if (cursorParam) {
        const idx = timeline.findIndex((r) => r.id === cursorParam)
        if (idx === -1) return json(res, 200, { data: [], cursor: { next: null } })
        end = idx
      }
      const start = Math.max(0, end - limit)
      const pageRows = timeline.slice(start, end).reverse()
      const body = pageRows.length === 0 ? { data: [], cursor: { next: null } } : { data: pageRows, cursor: { next: pageRows[pageRows.length - 1].id } }
      const bytes = sendBody(res, 200, JSON.stringify(body), {}, true)
      logReq({ route: "v2", sessionID: sid, limit, cursor: cursorParam ? "yes" : "no", status: 200, responseBytes: bytes, count: pageRows.length, firstId: pageRows[0]?.id ?? null, lastId: pageRows[pageRows.length - 1]?.id ?? null })
      return
    }
    if (method === "GET" && path === "/api/event") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`)
      logSse("sse-connect", "v2")
      const t = setInterval(() => {
        try {
          res.write(": ping\n\n")
        } catch {}
      }, 2000)
      req.on("close", () => clearInterval(t))
      return
    }
    if (method === "GET" && (path === "/api/agent" || path === "/api/command" || path === "/api/provider" || path === "/api/model")) return json(res, 200, { data: [] })
    if (method === "GET" && path === "/api/model/default") return json(res, 200, { data: null })
    if (method === "GET" && (path === "/api/permission/request" || path === "/api/form")) return json(res, 200, { data: [] })
    if (method === "GET" && /^\/api\/session\/[^/]+\/(permission|form)$/.test(path)) return json(res, 200, { data: [] })
    if (method === "GET" && path === "/api/config") return json(res, 200, {})
    if (method === "POST") {
      let b = ""
      req.on("data", (c) => (b += c))
      req.on("end", () => json(res, 200, { data: {} }))
      return
    }
    return json(res, 404, { error: `unhandled ${method} ${path}` })
  }

  // v1 routes
  if (method === "GET" && path === "/project/current") return json(res, 200, { id: "mock-project", name: "mock-project", path: { cwd: DIR, root: DIR, absolute: DIR } })
  if (method === "GET" && path === "/project") return json(res, 200, [{ id: "mock-project", name: "mock-project", path: { cwd: DIR, root: DIR, absolute: DIR } }])
  if (method === "GET" && path === "/path") return json(res, 200, { home: "/mock/home", state: "/mock/home/.local/state/opencode", config: "/mock/home/.config/opencode", worktree: DIR, directory: DIR })
  if (method === "GET" && path === "/agent") return json(res, 200, [{ name: "build", mode: "primary", options: {} }])
  if (method === "GET" && path === "/command") return json(res, 200, [])
  if (method === "GET" && path === "/provider")
    return json(res, 200, { all: [{ id: "mock", name: "Mock Provider", models: { "mock-model": { id: "mock-model", name: "Mock Model", attachment: false, reasoning: false, tool_call: false, limit: { context: 8000, output: 2000 }, status: "active" } } }], default: { mock: "mock-model" }, connected: ["mock"] })
  if (method === "GET" && path === "/file") return json(res, 200, [])
  if (method === "GET" && path === "/permission") return json(res, 200, permPending ? [permRequest()] : [])
  const permReply = path.match(/^\/permission\/([^/]+)\/reply$/)
  if (method === "POST" && permReply) {
    let b = ""
    req.on("data", (c) => (b += c))
    req.on("end", () => {
      permPending = false
      json(res, 200, {})
    })
    return
  }
  if (method === "GET" && path === "/question") return json(res, 200, [])
  if (method === "GET" && path === "/config") return json(res, 200, {})
  if (method === "GET" && path === "/global/event") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
    res.write(": connected\n\n")
    sseClients.add(res)
    logSse("sse-connect", "v1")
    const t = setInterval(() => {
      try {
        res.write(": heartbeat\n\n")
      } catch {}
    }, 5000)
    req.on("close", () => {
      clearInterval(t)
      sseClients.delete(res)
    })
    return
  }
  if (method === "GET" && path === "/experimental/session") return json(res, 200, [...sessions.values()])
  if (method === "GET" && path === "/session") return json(res, 200, [...sessions.values()])
  const sGet = path.match(/^\/session\/([^/]+)$/)
  if (method === "GET" && sGet) {
    const s = sessions.get(sGet[1])
    return s ? json(res, 200, s) : json(res, 404, { error: "no session" })
  }
  const mGet = path.match(/^\/session\/([^/]+)\/message$/)
  if (method === "GET" && mGet) {
    const sid = mGet[1]
    const limitRaw = url.searchParams.get("limit")
    if (limitRaw === null) {
      logReq({ route: "v1", sessionID: sid, error: "no-limit", status: 400 })
      return json(res, 400, { error: "limit required" })
    }
    const limit = Number(limitRaw)
    const pool = sorted(sid)
    let out
    let headers = {}
    if (FALLBACK) {
      out = pool.slice(-limit)
    } else {
      const beforeRaw = url.searchParams.get("before")
      let filtered = pool
      if (beforeRaw) {
        const k = dec(beforeRaw)
        if (k) filtered = pool.filter((m) => keyLess(keyOf(m), k))
      }
      const page = filtered.slice(-(limit + 1))
      const hasOlder = page.length > limit
      out = hasOlder ? page.slice(1) : page
      headers = hasOlder && out.length ? { "X-Next-Cursor": enc(keyOf(out[0])) } : {}
    }
    const bytes = sendBody(res, 200, rowsJson(out), headers, true)
    logReq({ route: "v1", sessionID: sid, limit, before: url.searchParams.get("before") ? "yes" : "no", status: 200, responseBytes: bytes, count: out.length, firstId: out[0]?.info.id ?? null, lastId: out[out.length - 1]?.info.id ?? null })
    maybeTriggerSse(sid)
    // Stage 6 commit discriminator (hp10): after the containing page
    // has been served once (traversal), swap the target output to the
    // V2 markers. A Load-full scan then fetches V2; V2 markers in the
    // UI prove the hydration commit replaced the part, V1 markers
    // prove it did not — independent of the retained-size marker.
    if (sid === "hp-v1f1" && out.some((m) => m.info.id === "hp-v1f1-mTARGET")) {
      v1f1TargetServes += 1
      if (v1f1TargetServes >= 1) {
        const target = messagesBySession.get(sid).find((m) => m.info.id === "hp-v1f1-mTARGET")
        target.parts[1].state.output = "HP-V1F1-TOOL-BEGIN-V2\n" + filler(25 * MiB, "v1f1") + "\nHP-V1F1-TOOL-END-V2"
        rowJsonCache.delete("hp-v1f1-mTARGET")
      }
    }
    return
  }
  if (method === "POST") {
    let b = ""
    req.on("data", (c) => (b += c))
    req.on("end", () => json(res, 200, {}))
    return
  }
  return json(res, 404, { error: `unhandled ${method} ${path}` })
})
server.listen(port, "0.0.0.0", () => console.log(`[hp] listening on ${port} mode=${JSON.stringify(stats.mode)}`))
