// Seeded streaming backend for #262 Stage 6 FTL validation.
// Based on tests/fixtures/mock-opencode-server.ts protocol (v1 REST + SSE),
// extended with: one 450-message session (varied heights, markdown, code,
// tables, slow-aspect images incl. .svg + one 404 image, tool parts),
// autonomous token streaming (~5 tok/s), new turn every 20s, one mid-run
// message deletion, periodic tool-part running->completed transitions.
// Usage: node mock-262-server.ts --port 4096
import http from "node:http"
import { randomUUID } from "node:crypto"
import zlib from "node:zlib"

const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 4096)
const DEFAULT_DIRECTORY = "/mock/project"
const SESSION_ID = "seed-262"

interface Part { id: string; sessionID: string; messageID: string; type: string; text?: string; tool?: string; callID?: string; state?: { status: string; input?: unknown; output?: unknown; title?: string } }
interface MsgInfo { id: string; sessionID: string; role: "user" | "assistant"; time: { created: number; completed?: number }; modelID?: string; providerID?: string; cost?: number }
interface Msg { info: MsgInfo; parts: Part[] }

const session = {
  id: SESSION_ID, slug: "seed-262", projectID: "mock-project", directory: DEFAULT_DIRECTORY,
  title: "FTL 262 streaming session", version: "0.0.0-mock262",
  time: { created: Date.now() - 3_600_000, updated: Date.now() },
}
const messages: Msg[] = []
const sseClients = new Set<http.ServerResponse>()
const sseV2Clients = new Set<http.ServerResponse>()

function broadcast(type: string, properties: Record<string, unknown>) {
  const line = `data: ${JSON.stringify({ type, properties })}\n\n`
  for (const res of sseClients) { try { res.write(line) } catch { sseClients.delete(res) } }
}
function broadcastV2(type: string, data: Record<string, unknown>) {
  const line = `data: ${JSON.stringify({ type, data })}\n\n`
  for (const res of sseV2Clients) { try { res.write(line) } catch { sseV2Clients.delete(res) } }
}

// --- tiny PNG encoder (solid color, arbitrary size) ---
function crc32(buf: Buffer): number {
  let table: number[] | undefined = (crc32 as any)._t
  if (!table) {
    table = []
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0 }
    ;(crc32 as any)._t = table
  }
  let crc = 0xffffffff
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function makePng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2] }
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ])
}
const IMAGES: Record<string, { body: Buffer; type: string; delayMs: number }> = {
  "wide.png": { body: makePng(1200, 300, [30, 90, 160]), type: "image/png", delayMs: 2500 },
  "tall.png": { body: makePng(400, 900, [160, 60, 30]), type: "image/png", delayMs: 4500 },
  "square.png": { body: makePng(600, 600, [40, 140, 70]), type: "image/png", delayMs: 1500 },
  "std.png": { body: makePng(800, 600, [90, 90, 90]), type: "image/png", delayMs: 6000 },
  "diagram.svg": {
    body: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#224"/><text x="20" y="40" fill="#fff" font-size="24">seed-262 svg</text></svg>`),
    type: "image/svg+xml", delayMs: 3000,
  },
}

// --- seed 450 messages ---
const WORDS = "stream token layout measure render window cell offset anchor follow scroll transcript message height estimate converge stable bounded update nested depth guard virtual list fabric yoga pixel snap text remeasure session screen".split(" ")
function words(n: number, seed: number): string {
  const out: string[] = []
  let s = seed
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) % 2147483648; out.push(WORDS[s % WORDS.length]) }
  return out.join(" ")
}
function assistantText(i: number): string {
  switch (i % 9) {
    case 0: return `Short reply ${i}: ${words(8, i)}.`
    case 1: return `## Section ${i}\n\n${words(60, i)}\n\n- point one ${words(6, i + 1)}\n- point two ${words(6, i + 2)}\n- point three ${words(6, i + 3)}\n\n${words(40, i + 4)}`
    case 2: return "Here is code:\n\n```typescript\n" + `const row${i} = buildRow(${i})\nconst height = measure(row${i})\nif (height > 0) record(id, height)\n` + "```\n\n" + words(30, i)
    case 3: return `| metric | value |\n|---|---|\n| renders | ${i} |\n| depth | ${i % 3} |\n| offset | ${i * 7} |\n\n${words(35, i)}`
    case 4: return `Image message ${i}:\n\n![wide ${i}](/img/wide.png)\n\n${words(25, i)}`
    case 5: return `Tall image ${i}:\n\n![tall ${i}](/img/tall.png)\n\n${words(20, i)}`
    case 6: return `Mixed media ${i}:\n\n![square ${i}](/img/square.png)\n\n![svg ${i}](/img/diagram.svg)\n\n![missing ${i}](/img/missing.png)\n\n${words(30, i)}`
    case 7: return words(220, i) + `\n\n${words(160, i + 9)}`
    default: return `Standard image ${i}:\n\n![std ${i}](/img/std.png)\n\n${words(45, i)}`
  }
}
{
  const base = Date.now() - 3_500_000
  for (let i = 0; i < 450; i++) {
    const t = base + i * 7000
    if (i % 2 === 0) {
      const id = `seed262-user-${i}`
      messages.push({
        info: { id, sessionID: SESSION_ID, role: "user", time: { created: t, completed: t } },
        parts: [{ id: `${id}-p`, sessionID: SESSION_ID, messageID: id, type: "text", text: `Question ${i}: ${words(10, i)}?` }],
      })
    } else {
      const id = `seed262-asst-${i}`
      const parts: Part[] = [{ id: `${id}-p`, sessionID: SESSION_ID, messageID: id, type: "text", text: assistantText(i) }]
      if (i % 11 === 5) {
        parts.unshift({
          id: `${id}-tool`, sessionID: SESSION_ID, messageID: id, type: "tool", tool: "edit", callID: `call-${i}`,
          state: { status: "completed", title: `Edit file ${i}`, input: { filePath: `src/file${i}.ts`, oldString: "const a = 1", newString: `const a = ${i}\nconst b = measure(a)` }, output: "applied" },
        })
      }
      messages.push({
        info: { id, sessionID: SESSION_ID, role: "assistant", time: { created: t, completed: t + 4000 }, modelID: "mock-model", providerID: "mock", cost: 0.01 },
        parts,
      })
    }
  }
}

// --- autonomous streaming ---
let streaming = false
let streamStartedAt = 0
let currentAsst: Msg | null = null
let tokenIdx = 0
let turnIdx = 0
let deletionDone = false
const STREAM_TEXT = ("Streaming reply with " + words(400, 4242) + " end. ").repeat(3)

function newTurn() {
  turnIdx++
  const now = Date.now()
  const uid = `live-user-${turnIdx}`
  const uinfo: MsgInfo = { id: uid, sessionID: SESSION_ID, role: "user", time: { created: now, completed: now } }
  const upart: Part = { id: `${uid}-p`, sessionID: SESSION_ID, messageID: uid, type: "text", text: `Live question ${turnIdx}: keep streaming please.` }
  messages.push({ info: uinfo, parts: [upart] })
  broadcast("message.updated", { info: uinfo })
  broadcast("message.part.updated", { part: upart })
  broadcast("session.status", { sessionID: SESSION_ID, status: { type: "busy" } })
  broadcastV2("session.execution.started", { sessionID: SESSION_ID })
  const aid = `live-asst-${turnIdx}`
  const ainfo: MsgInfo = { id: aid, sessionID: SESSION_ID, role: "assistant", time: { created: now }, modelID: "mock-model", providerID: "mock", cost: 0.01 }
  const apart: Part = { id: `${aid}-p`, sessionID: SESSION_ID, messageID: aid, type: "text", text: "" }
  currentAsst = { info: ainfo, parts: [apart] }
  messages.push(currentAsst)
  tokenIdx = 0
  broadcast("message.updated", { info: ainfo })
  broadcast("message.part.updated", { part: apart })
  console.log(`[262] new turn ${turnIdx}`)
}
function completeTurn() {
  if (!currentAsst) return
  currentAsst.info.time.completed = Date.now()
  broadcast("message.updated", { info: currentAsst.info })
  broadcast("session.status", { sessionID: SESSION_ID, status: { type: "idle" } })
  broadcastV2("session.execution.succeeded", { sessionID: SESSION_ID })
  currentAsst = null
}
function startStreaming() {
  if (streaming) return
  streaming = true
  streamStartedAt = Date.now()
  console.log("[262] streaming started")
  newTurn()
  setInterval(() => {
    if (!currentAsst) return
    const part = currentAsst.parts[currentAsst.parts.length - 1]
    const chunk = STREAM_TEXT.slice(tokenIdx, tokenIdx + 12)
    tokenIdx += 12
    part.text = (part.text || "") + chunk
    broadcast("message.part.updated", { part })
  }, 200)
  setInterval(() => { completeTurn(); newTurn() }, 20_000)
  setInterval(() => {
    if (!currentAsst) return
    const tp: Part = {
      id: `live-tool-${Date.now()}`, sessionID: SESSION_ID, messageID: currentAsst.info.id, type: "tool", tool: "bash",
      callID: `live-call-${Date.now()}`, state: { status: "running", title: "Running check", input: { command: "npm test" } },
    }
    currentAsst.parts.push(tp)
    broadcast("message.part.updated", { part: tp })
    setTimeout(() => {
      tp.state = { status: "completed", title: "Running check", input: { command: "npm test" }, output: "492 pass" }
      broadcast("message.part.updated", { part: tp })
    }, 4000)
  }, 45_000)
  setTimeout(() => {
    if (deletionDone) return
    deletionDone = true
    const idx = messages.findIndex((m) => m.info.id === "seed262-asst-401")
    if (idx >= 0) {
      const [gone] = messages.splice(idx, 1)
      broadcast("message.removed", { sessionID: SESSION_ID, messageID: gone.info.id })
      console.log(`[262] deleted ${gone.info.id} at +${Math.round((Date.now() - streamStartedAt) / 1000)}s`)
    }
  }, 150_000)
}

// --- HTTP ---
function json(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) })
  res.end(data)
}
function openSse(req: http.IncomingMessage, res: http.ServerResponse, clients: Set<http.ServerResponse>, first: string, label: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
  res.write(first)
  clients.add(res)
  console.log(`[262] SSE connect ${label} clients=${clients.size}`)
  const hb = setInterval(() => { try { res.write(": ping\n\n") } catch { clearInterval(hb) } }, 2000)
  req.on("close", () => { clearInterval(hb); clients.delete(res) })
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${port}`)
  const path = url.pathname
  const method = req.method || "GET"
  res.on("finish", () => console.log(`[262] ${method} ${path} -> ${res.statusCode}`))

  if (path.startsWith("/img/")) {
    const name = path.slice(5)
    const img = IMAGES[name]
    if (!img) return json(res, 404, { error: "no image" })
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": img.type, "Content-Length": img.body.length })
      res.end(img.body)
    }, img.delayMs)
    return
  }
  if (method === "GET" && path === "/global/health") return json(res, 200, { healthy: true, version: "0.0.0-mock262" })
  if (method === "GET" && path === "/project/current") return json(res, 200, { id: "mock-project", name: "mock-project", path: { cwd: DEFAULT_DIRECTORY, root: DEFAULT_DIRECTORY, absolute: DEFAULT_DIRECTORY } })
  if (method === "GET" && path === "/project") return json(res, 200, [{ id: "mock-project", name: "mock-project", path: { cwd: DEFAULT_DIRECTORY, root: DEFAULT_DIRECTORY, absolute: DEFAULT_DIRECTORY } }])
  if (method === "GET" && path === "/path") return json(res, 200, { home: "/mock/home", state: "/mock/home/.local/state/opencode", config: "/mock/home/.config/opencode", worktree: DEFAULT_DIRECTORY, directory: DEFAULT_DIRECTORY })
  if (method === "GET" && path === "/agent") return json(res, 200, [{ name: "build", mode: "primary", options: {} }])
  if (method === "GET" && path === "/command") return json(res, 200, [])
  if (method === "GET" && path === "/provider") return json(res, 200, { all: [{ id: "mock", name: "Mock Provider", models: { "mock-model": { id: "mock-model", name: "Mock Model", attachment: false, reasoning: false, tool_call: true, limit: { context: 8000, output: 2000 }, status: "active", variants: { low: { reasoningEffort: "low" }, medium: { reasoningEffort: "medium" }, high: { reasoningEffort: "high" } } } } }], default: { mock: "mock-model" }, connected: ["mock"] })
  if (method === "GET" && path === "/file") return json(res, 200, [])
  if (method === "GET" && (path === "/permission" || path === "/question")) return json(res, 200, [])
  if (method === "GET" && path === "/global/event") return openSse(req, res, sseClients, ": connected\n\n", "v1")
  if (method === "GET" && path === "/api/event") return openSse(req, res, sseV2Clients, `data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`, "v2")
  if (method === "POST" && path === "/session") return json(res, 200, session)
  if (method === "GET" && path === "/experimental/session") return json(res, 200, [session])
  if (method === "GET" && path === "/session") return json(res, 200, [session])
  if (method === "GET" && path === `/session/${SESSION_ID}`) return json(res, 200, session)
  if (method === "GET" && path === `/session/${SESSION_ID}/message`) {
    const out = json(res, 200, messages)
    setTimeout(startStreaming, 3000)
    return out
  }
  if (method === "POST" && path === `/session/${SESSION_ID}/prompt_async`) {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => { json(res, 200, { ok: true }); if (!streaming) startStreaming() })
    return
  }
  if (method === "POST" && path === `/session/${SESSION_ID}/abort`) return json(res, 200, true)
  return json(res, 404, { error: `mock-262: no handler for ${method} ${path}` })
})

server.listen(port, "0.0.0.0", () => console.log(`[262] seeded server on :${port}, ${messages.length} messages`))
