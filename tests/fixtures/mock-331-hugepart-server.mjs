// #331 continuation validation backend (huge-part discriminator).
// App code under test: main 7e97b15 (v0.4.29) unchanged; this fixture is
// validation-only. Seeds three v1 sessions:
//   hp-history  — 3,000 messages, ~118 KB tool outputs (~172 MiB history):
//                 re-proves the PR #332 count bound on the shipped build.
//   hp-hugepart — 30 messages; the newest assistant message carries ONE
//                 100 MiB bash tool output. A limit=25 page therefore
//                 returns ~100 MiB in a single response: the single-part
//                 byte-bound residual, exercised directly.
//   hp-hugetext — 30 messages; the newest assistant message carries ONE
//                 30 MiB text part (markdown render stress).
// Message paging mirrors opencode >= 1.2.27 v1 semantics (?limit=&before=
// + X-Next-Cursor, position cursor on (time.created, id), limit+1
// exhaustion probe). A message GET without limit is a hard 400.
// Every message GET is logged (GET /__hp/requests) with response bytes so
// bounds are asserted from evidence. Usage: node mock-331-hugepart-server.mjs --port 4105
import http from "node:http"

const portArg = process.argv.indexOf("--port")
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 4105)
const DIR = "/mock/project"
const MiB = 1024 * 1024

function filler(chars, tag) {
  const line = `${tag} filler line 0123456789 abcdefghijklmnopqrstuvwxyz\n`
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars)
}
function fillerParas(chars) {
  const para = "## HP section\n\n" + filler(3800, "hp-text") + "\n"
  return ("HP-TEXT-BEGIN\n\n" + para.repeat(Math.ceil(chars / para.length)) + "\nHP-TEXT-END\n").slice(0, chars)
}

const sessions = new Map()
const messagesBySession = new Map()
const requestLog = []
let seq = 0

function seed(id, title, build) {
  sessions.set(id, { id, slug: id, projectID: "mock-project", directory: DIR, title, version: "0.0.0-hp", time: { created: Date.now() - 7200000, updated: Date.now() - 60000 } })
  messagesBySession.set(id, build())
}
const pad = (i) => String(i).padStart(4, "0")
function smallMsg(sid, i, base) {
  const created = base + i * 1000
  if (i % 2 === 0) return { info: { id: `${sid}-m${pad(i)}`, sessionID: sid, role: "user", time: { created, completed: created } }, parts: [{ id: `${sid}-p${pad(i)}`, sessionID: sid, messageID: `${sid}-m${pad(i)}`, type: "text", text: `HP ${sid} user ${i}` }] }
  return { info: { id: `${sid}-m${pad(i)}`, sessionID: sid, role: "assistant", time: { created, completed: created + 500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [{ id: `${sid}-p${pad(i)}`, sessionID: sid, messageID: `${sid}-m${pad(i)}`, type: "text", text: `HP ${sid} assistant ${i}` },
      { id: `${sid}-t${pad(i)}`, sessionID: sid, messageID: `${sid}-m${pad(i)}`, type: "tool", tool: "bash", callID: `${sid}-c${pad(i)}`, state: { status: "completed", title: `hp bulk ${i}`, input: { command: `seed ${i}` }, output: `HP-OUT-${i}\n` + filler(118000, `hist${i}`) } }] }
}

seed("hp-history", "HP History Session", () => {
  const base = Date.now() - 3500000, out = []
  for (let i = 0; i < 3000; i++) out.push(smallMsg("hp-history", i, base))
  return out
})
seed("hp-hugepart", "HP Huge Part Session", () => {
  const base = Date.now() - 600000, out = []
  for (let i = 0; i < 29; i++) { const m = smallMsg("hp-hugepart", i, base); m.parts = m.parts.filter((p) => p.type === "text"); out.push(m) }
  out.push({ info: { id: "hp-hugepart-mHUGE", sessionID: "hp-hugepart", role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [{ id: "hp-hugepart-pHUGE", sessionID: "hp-hugepart", messageID: "hp-hugepart-mHUGE", type: "text", text: "HP-HUGEPART-BEGIN the tool output below is 100 MiB" },
      { id: "hp-hugepart-tHUGE", sessionID: "hp-hugepart", messageID: "hp-hugepart-mHUGE", type: "tool", tool: "bash", callID: "hp-hugepart-cHUGE", state: { status: "completed", title: "HP huge bash output", input: { command: "cat /dev/big" }, output: "HP-TOOL-BEGIN\n" + filler(100 * MiB, "hugepart") + "\nHP-TOOL-END" } }] })
  return out
})
function partSession(sid, title, mib) {
  seed(sid, title, () => {
    const base = Date.now() - 600000, out = []
    for (let i = 0; i < 29; i++) { const m = smallMsg(sid, i, base); m.parts = m.parts.filter((p) => p.type === "text"); out.push(m) }
    out.push({ info: { id: `${sid}-mHUGE`, sessionID: sid, role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
      parts: [{ id: `${sid}-pHUGE`, sessionID: sid, messageID: `${sid}-mHUGE`, type: "text", text: `HP-PART${mib}-BEGIN tool output ${mib} MiB` },
        { id: `${sid}-tHUGE`, sessionID: sid, messageID: `${sid}-mHUGE`, type: "tool", tool: "bash", callID: `${sid}-cHUGE`, state: { status: "completed", title: `HP part${mib} bash`, input: { command: "cat /dev/big" }, output: `HP-TOOL${mib}-BEGIN\n` + filler(mib * MiB, `part${mib}`) + `\nHP-TOOL${mib}-END` } }] })
    return out
  })
}
partSession("hp-part25", "HP Part25 Session", 25)
partSession("hp-part50", "HP Part50 Session", 50)
seed("hp-text5", "HP Text5 Session", () => {
  const base = Date.now() - 600000, out = []
  for (let i = 0; i < 29; i++) { const m = smallMsg("hp-text5", i, base); m.parts = m.parts.filter((p) => p.type === "text"); out.push(m) }
  out.push({ info: { id: "hp-text5-mHUGE", sessionID: "hp-text5", role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [{ id: "hp-text5-pHUGE", sessionID: "hp-text5", messageID: "hp-text5-mHUGE", type: "text", text: fillerParas(5 * MiB) }] })
  return out
})
seed("hp-hugetext", "HP Huge Text Session", () => {
  const base = Date.now() - 600000, out = []
  for (let i = 0; i < 29; i++) { const m = smallMsg("hp-hugetext", i, base); m.parts = m.parts.filter((p) => p.type === "text"); out.push(m) }
  out.push({ info: { id: "hp-hugetext-mHUGE", sessionID: "hp-hugetext", role: "assistant", time: { created: base + 29000, completed: base + 29500 }, modelID: "mock-model", providerID: "mock", cost: 0.001 },
    parts: [{ id: "hp-hugetext-pHUGE", sessionID: "hp-hugetext", messageID: "hp-hugetext-mHUGE", type: "text", text: fillerParas(30 * MiB) }] })
  return out
})

function historyBytes(msgs) { let t = 2; for (const m of msgs) t += Buffer.byteLength(JSON.stringify(m)) + 1; return t }
const stats = { sessions: {} }
for (const [id, msgs] of messagesBySession) stats.sessions[id] = { messages: msgs.length, historyBytes: historyBytes(msgs) }
console.log(`[hp] seeded ${JSON.stringify(stats)}`)

const keyOf = (m) => [m.info.time.created, m.info.id]
const keyLess = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const enc = (k) => Buffer.from(JSON.stringify(k), "utf8").toString("base64url")
function dec(raw) { try { const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); if (Array.isArray(p)) return p } catch {} return null }
const sorted = (sid) => (messagesBySession.get(sid) || []).slice().sort((a, b) => (keyLess(keyOf(a), keyOf(b)) ? -1 : 1))

function json(res, status, body, headers) {
  const data = typeof body === "string" ? body : JSON.stringify(body)
  const bytes = Buffer.byteLength(data)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": bytes, ...(headers || {}) })
  res.end(data)
  return bytes
}
function logReq(entry) { seq += 1; const row = { seq, ts: new Date().toISOString(), ...entry }; requestLog.push(row); console.log(`[hp] #${seq} ${JSON.stringify(row)}`) }

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${port}`)
  const path = url.pathname, method = req.method || "GET"
  if (method === "GET" && path === "/__hp/stats") return json(res, 200, stats)
  if (method === "GET" && path === "/__hp/requests") return json(res, 200, requestLog)
  if (method === "GET" && path === "/global/health") return json(res, 200, { healthy: true, version: "0.0.0-hp" })
  if (method === "GET" && path === "/api/info") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<html>spa</html>") }
  if (method === "GET" && path === "/project/current") return json(res, 200, { id: "mock-project", name: "mock-project", path: { cwd: DIR, root: DIR, absolute: DIR } })
  if (method === "GET" && path === "/project") return json(res, 200, [{ id: "mock-project", name: "mock-project", path: { cwd: DIR, root: DIR, absolute: DIR } }])
  if (method === "GET" && path === "/path") return json(res, 200, { home: "/mock/home", state: "/mock/home/.local/state/opencode", config: "/mock/home/.config/opencode", worktree: DIR, directory: DIR })
  if (method === "GET" && path === "/agent") return json(res, 200, [{ name: "build", mode: "primary", options: {} }])
  if (method === "GET" && path === "/command") return json(res, 200, [])
  if (method === "GET" && path === "/provider") return json(res, 200, { all: [{ id: "mock", name: "Mock Provider", models: { "mock-model": { id: "mock-model", name: "Mock Model", attachment: false, reasoning: false, tool_call: false, limit: { context: 8000, output: 2000 }, status: "active" } } }], default: { mock: "mock-model" }, connected: ["mock"] })
  if (method === "GET" && path === "/file") return json(res, 200, [])
  if (method === "GET" && path === "/permission") return json(res, 200, [])
  if (method === "GET" && path === "/question") return json(res, 200, [])
  if (method === "GET" && path === "/config") return json(res, 200, {})
  if (method === "GET" && path === "/global/event") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
    res.write(": connected\n\n")
    const t = setInterval(() => { try { res.write(": heartbeat\n\n") } catch {} }, 5000)
    req.on("close", () => clearInterval(t))
    return
  }
  if (method === "GET" && path === "/experimental/session") return json(res, 200, [...sessions.values()])
  if (method === "GET" && path === "/session") return json(res, 200, [...sessions.values()])
  const sGet = path.match(/^\/session\/([^/]+)$/)
  if (method === "GET" && sGet) { const s = sessions.get(sGet[1]); return s ? json(res, 200, s) : json(res, 404, { error: "no session" }) }
  const mGet = path.match(/^\/session\/([^/]+)\/message$/)
  if (method === "GET" && mGet) {
    const sid = mGet[1]
    const limitRaw = url.searchParams.get("limit")
    if (limitRaw === null) { logReq({ sessionID: sid, error: "no-limit", status: 400 }); return json(res, 400, { error: "limit required" }) }
    const limit = Number(limitRaw)
    const beforeRaw = url.searchParams.get("before")
    let pool = sorted(sid)
    if (beforeRaw) { const k = dec(beforeRaw); if (k) pool = pool.filter((m) => keyLess(keyOf(m), k)) }
    const page = pool.slice(-(limit + 1))
    const hasOlder = page.length > limit
    const out = hasOlder ? page.slice(1) : page
    const headers = hasOlder && out.length ? { "X-Next-Cursor": enc(keyOf(out[0])) } : {}
    const bytes = json(res, 200, out, headers)
    logReq({ sessionID: sid, limit, before: beforeRaw ? "yes" : "no", status: 200, responseBytes: bytes, count: out.length, firstId: out[0]?.info.id ?? null, lastId: out[out.length - 1]?.info.id ?? null })
    return
  }
  if (method === "POST") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => json(res, 200, {})); return }
  return json(res, 404, { error: `unhandled ${method} ${path}` })
})
server.listen(port, "0.0.0.0", () => console.log(`[hp] listening on ${port}`))
