// Stage 6 (#331) request-log assertions against mock-331-server.
// Usage: node scripts/assert-331.mjs <preflight|resync-wait|final> [baseUrl] [afterSeq]
// Writes a JSON summary to stdout; exit 1 on any violated bound.
const phase = process.argv[2] || "final"
const base = process.argv[3] || "http://127.0.0.1:4103"
const afterSeq = Number(process.argv[4] || 0)

const MAX_HISTORY_MIN = 157286400 // 150 MiB
const MAX_PAGE_BYTES = 2000000 // 25 chat msgs, <=13 tool outputs of 118 KB + overhead
const MAX_V2_PAGE_BYTES = 4000000 // 50 raw rows, <=25 tool outputs + markers

async function getJson(path) {
  const res = await fetch(`${base}${path}`)
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`)
  return res.json()
}

async function v2Probe() {
  const first = await fetch(`${base}/api/session/seed-331/message?order=desc&limit=50`)
  const firstText = await first.text()
  const firstBody = JSON.parse(firstText)
  const next = firstBody?.cursor?.next
  let secondRows = 0
  let secondBytes = 0
  if (next) {
    const second = await fetch(`${base}/api/session/seed-331/message?cursor=${encodeURIComponent(next)}&limit=50`)
    const secondText = await second.text()
    secondBytes = Buffer.byteLength(secondText)
    secondRows = JSON.parse(secondText)?.data?.length ?? 0
  }
  return {
    firstStatus: first.status,
    firstRows: firstBody?.data?.length ?? 0,
    firstBytes: Buffer.byteLength(firstText),
    nextPresent: Boolean(next),
    secondRows,
    secondBytes,
  }
}

function summarize(stats, requests) {
  const messages = requests.filter((r) => r.kind === "message")
  const v2 = requests.filter((r) => r.kind === "v2-message")
  const violations = []
  for (const r of messages) {
    if (r.violation) violations.push(`seq ${r.seq}: ${r.violation}`)
    if (r.status !== 200) violations.push(`seq ${r.seq}: status ${r.status}`)
    if (!(r.limit >= 1 && r.limit <= 25)) violations.push(`seq ${r.seq}: limit ${r.limit} outside 1..25`)
    if (r.messageCount > r.limit) violations.push(`seq ${r.seq}: messageCount ${r.messageCount} > limit ${r.limit}`)
    if (r.responseBytes > MAX_PAGE_BYTES) violations.push(`seq ${r.seq}: responseBytes ${r.responseBytes} > ${MAX_PAGE_BYTES}`)
  }
  for (const r of v2) {
    if (r.rowCount > 50) violations.push(`v2 seq ${r.seq}: rowCount ${r.rowCount} > 50`)
    if (r.responseBytes > MAX_V2_PAGE_BYTES) violations.push(`v2 seq ${r.seq}: responseBytes ${r.responseBytes} > ${MAX_V2_PAGE_BYTES}`)
  }
  const loadOlder = messages.filter((r) => r.before)
  const resync = messages.filter((r) => r.limit === 2)
  const refresh = messages.filter((r) => r.limit === 25 && !r.before)
  return {
    totalHistoryBytes: stats.totalHistoryBytes,
    totalHistoryMiB: stats.totalHistoryMiB,
    seedMessages: stats.seedMessages,
    messageGets: messages.length,
    loadOlderGets: loadOlder.length,
    resyncLimit2Gets: resync.length,
    refreshLimit25Gets: refresh.length,
    maxResponseBytes: messages.reduce((m, r) => Math.max(m, r.responseBytes || 0), 0),
    maxV2ResponseBytes: v2.reduce((m, r) => Math.max(m, r.responseBytes || 0), 0),
    firstMessageGet: messages[0] ? { seq: messages[0].seq, limit: messages[0].limit, before: messages[0].before, messageCount: messages[0].messageCount, responseBytes: messages[0].responseBytes } : null,
    violations,
    _messages: messages,
  }
}

async function main() {
  if (phase === "preflight") {
    const stats = await getJson("/__331/stats")
    const probe = await v2Probe()
    const failures = []
    if (!(stats.totalHistoryBytes > MAX_HISTORY_MIN)) failures.push(`history ${stats.totalHistoryBytes} <= ${MAX_HISTORY_MIN}`)
    if (probe.firstStatus !== 200 || probe.firstRows !== 50) failures.push(`v2 first page status=${probe.firstStatus} rows=${probe.firstRows}`)
    if (probe.firstBytes > MAX_V2_PAGE_BYTES) failures.push(`v2 first page bytes ${probe.firstBytes} > ${MAX_V2_PAGE_BYTES}`)
    if (!probe.nextPresent || probe.secondRows !== 50) failures.push(`v2 cursor follow next=${probe.nextPresent} rows=${probe.secondRows}`)
    if (probe.secondBytes > MAX_V2_PAGE_BYTES) failures.push(`v2 second page bytes ${probe.secondBytes} > ${MAX_V2_PAGE_BYTES}`)
    console.log(JSON.stringify({ phase, stats, probe, failures }, null, 2))
    if (failures.length) process.exit(1)
    return
  }

  if (phase === "resync-wait") {
    const deadline = Date.now() + 90000
    let found = null
    while (Date.now() < deadline) {
      const { requests } = await getJson("/__331/requests")
      found = requests.find((r) => r.kind === "message" && r.limit === 2 && r.seq > afterSeq) || null
      if (found) break
      await new Promise((r) => setTimeout(r, 3000))
    }
    console.log(JSON.stringify({ phase, afterSeq, resyncGet: found }, null, 2))
    if (!found) process.exit(1)
    return
  }

  // final
  const { stats, requests } = await getJson("/__331/requests")
  const s = summarize(stats, requests)
  const failures = [...s.violations]
  if (!(stats.totalHistoryBytes > MAX_HISTORY_MIN)) failures.push(`history ${stats.totalHistoryBytes} <= ${MAX_HISTORY_MIN}`)
  if (!s.firstMessageGet || s.firstMessageGet.limit !== 25 || s.firstMessageGet.before) failures.push("first message GET is not the initial limit=25 page")
  if (s.messageGets < 9) failures.push(`messageGets ${s.messageGets} < 9 (initial+turn refresh+load-older+resync expected)`)
  if (s.loadOlderGets < 5) failures.push(`loadOlderGets ${s.loadOlderGets} < 5`)
  if (s.resyncLimit2Gets < 1) failures.push("no resync limit=2 GET")
  if (s.refreshLimit25Gets < 3) failures.push(`refreshLimit25Gets ${s.refreshLimit25Gets} < 3 (initial + turn refresh + resync refresh)`)
  const promptSeq = requests.find((r) => r.kind === "prompt")?.seq ?? 0
  const turnRefresh = s._messages.some((r) => r.limit === 25 && !r.before && r.seq > promptSeq)
  if (!turnRefresh) failures.push("no limit=25 refresh GET after the turn prompt")
  const { _messages, ...publicSummary } = s
  console.log(JSON.stringify({ phase, ...publicSummary, promptSeq, turnRefresh, failures }, null, 2))
  if (failures.length) process.exit(1)
}

main().catch((err) => {
  console.error(`assert-331 ${phase} failed: ${err.message}`)
  process.exit(1)
})
