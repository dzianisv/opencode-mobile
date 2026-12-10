// #331 byte-bound grading (design §6.1): per-leg numeric bounds from
// runner evidence. Exit 1 on ANY bound violation — a red run is a
// finding against the fix, not a harness inconvenience.
//
// Bounds (design §0A/§6.1): Java peak <= 160 MiB, peak-baseline
// <= 48 MiB, Native peak <= 200 MiB, PSS peak <= 350 MiB, zero
// crash-frame logcat lines in the leg window (FATAL EXCEPTION /
// OutOfMemoryError / Failed to allocate — crash frames only, #325
// lesson), flow exit 0, plus per-leg request-log assertions.
import { readFileSync, existsSync, createReadStream } from "node:fs"
import { createInterface } from "node:readline"

const D = "artifacts/diag"
const read = (f) => (existsSync(`${D}/${f}`) ? readFileSync(`${D}/${f}`, "utf8") : "")
const MiB = 1024 * 1024
const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.log(`FAIL: ${msg}`)
}
const ok = (msg) => console.log(`ok: ${msg}`)

// --- legs + baselines -------------------------------------------------------
const legs = new Map()
for (const line of read("legs.jsonl").split("\n")) {
  if (!line.trim()) continue
  const row = JSON.parse(line)
  const leg = legs.get(row.leg) || {}
  Object.assign(leg, row)
  legs.set(row.leg, leg)
}
const EXPECTED_LEGS = [
  "hp1",
  "hp2a-with-history",
  "hp2a",
  "hp2b",
  "hp2",
  "hp3a",
  "hp3",
  "hp4",
  "hp4b",
  "hp6",
  "hp6-sheet",
  "hp2a-chunked",
  "hp5",
  "hp7",
  "hp7b",
  "hp8a",
  "hp8b",
  "hp8c",
]
for (const name of EXPECTED_LEGS) {
  if (!legs.has(name)) fail(`leg ${name} missing from legs.jsonl`)
}

// --- meminfo samples ---------------------------------------------------------
const samples = []
for (const line of read("meminfo-samples.txt").split("\n")) {
  const m = line.match(/^SAMPLE (\d+) java=(\d+) native=(\d+) pss=(\d+)/)
  if (m) samples.push({ ts: Number(m[1]), javaKB: Number(m[2]), nativeKB: Number(m[3]), pssKB: Number(m[4]) })
}
if (samples.length === 0) fail("no meminfo samples parsed")

// --- logcat crash frames (epoch timestamps) ---------------------------------
// Streamed: a multi-hour logcat stream exceeds Node's max string length.
const crashLines = []
if (existsSync(`${D}/logcat.txt`)) {
  const rl = createInterface({ input: createReadStream(`${D}/logcat.txt`), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!/FATAL EXCEPTION|OutOfMemoryError|Failed to allocate/.test(line)) continue
    const m = line.match(/^(\d+\.\d+)/)
    crashLines.push({ ts: m ? Math.floor(Number(m[1]) * 1000) : 0, line: line.slice(0, 220) })
  }
}

// --- per-leg bounds -----------------------------------------------------------
console.log("== per-leg bounds ==")
for (const name of EXPECTED_LEGS) {
  const leg = legs.get(name)
  if (!leg || leg.startTs === undefined) continue
  if (leg.exit !== 0) fail(`${name}: maestro exit=${leg.exit}`)
  const win = samples.filter((s) => s.ts >= leg.startTs && s.ts <= leg.endTs)
  if (win.length === 0) {
    fail(`${name}: no meminfo samples in leg window`)
    continue
  }
  const peakJava = Math.max(...win.map((s) => s.javaKB)) * 1024
  const peakNative = Math.max(...win.map((s) => s.nativeKB)) * 1024
  const peakPss = Math.max(...win.map((s) => s.pssKB)) * 1024
  const baseline = (leg.baselineJavaKB || 0) * 1024
  const delta = peakJava - baseline
  console.log(
    `${name}: java peak ${(peakJava / MiB).toFixed(1)} MiB (baseline ${(baseline / MiB).toFixed(1)}, delta ${(delta / MiB).toFixed(1)}) native ${(peakNative / MiB).toFixed(1)} pss ${(peakPss / MiB).toFixed(1)} samples=${win.length} dur=${((leg.endTs - leg.startTs) / 1000).toFixed(0)}s`,
  )
  if (peakJava > 160 * MiB) fail(`${name}: Java peak ${(peakJava / MiB).toFixed(1)} MiB > 160 MiB`)
  if (delta > 48 * MiB) fail(`${name}: Java peak-baseline ${(delta / MiB).toFixed(1)} MiB > 48 MiB`)
  if (peakNative > 200 * MiB) fail(`${name}: Native peak ${(peakNative / MiB).toFixed(1)} MiB > 200 MiB`)
  if (peakPss > 350 * MiB) fail(`${name}: PSS peak ${(peakPss / MiB).toFixed(1)} MiB > 350 MiB`)
  const crashes = crashLines.filter((c) => c.ts >= leg.startTs && c.ts <= leg.endTs)
  if (crashes.length > 0) {
    fail(`${name}: ${crashes.length} crash-frame logcat lines in leg window`)
    for (const c of crashes.slice(0, 5)) console.log(`  ${c.line}`)
  }
}

// --- request-log assertions ---------------------------------------------------
function requests(mode) {
  try {
    return JSON.parse(read(`requests-${mode}.json`) || "[]")
  } catch {
    return []
  }
}
const gets = (mode, sid) => requests(mode).filter((r) => r.sessionID === sid && r.responseBytes !== undefined)
const emitTs = (mode, sid) => requests(mode).find((r) => r.kind === "sse-emit" && r.sessionID === sid)?.ts

console.log("\n== request-log assertions ==")
// hp4: oversize SSE drop reconciles via a resync GET after the emit.
{
  const emit = emitTs("a", "hp-sse")
  if (emit === undefined) fail("hp4: no sse-emit logged for hp-sse")
  else {
    const after = gets("a", "hp-sse").filter((r) => r.ts > emit && r.ts <= emit + 300000)
    if (after.length >= 1) ok(`hp4: ${after.length} resync GET(s) after oversize emit`)
    else fail("hp4: no message GET after oversize SSE emit (resync did not reconcile)")
  }
}
// hp4b: under-cap SSE event applies directly — zero GETs after the emit.
{
  const emit = emitTs("a", "hp-sse-small")
  if (emit === undefined) fail("hp4b: no sse-emit logged for hp-sse-small")
  else {
    const after = gets("a", "hp-sse-small").filter((r) => r.ts > emit)
    if (after.length === 0) ok("hp4b: no GET after under-cap SSE emit")
    else fail(`hp4b: ${after.length} GET(s) after under-cap SSE emit (spurious resync)`)
  }
}
// hp5: Load-full scans >= 40 raw v2 pages.
{
  const pages = gets("b", "hp-v2-hugepart")
  if (pages.length >= 40) ok(`hp5: ${pages.length} raw v2 pages fetched`)
  else fail(`hp5: only ${pages.length} raw v2 pages (< 40)`)
}
// hp7: fallback refusal stops window growth past the 32 MiB estimate.
{
  const fb = gets("c", "hp-history")
  if (fb.length === 0) fail("hp7: no fallback GETs logged")
  else {
    const maxLimit = Math.max(...fb.map((r) => r.limit || 0))
    // 118 KiB outputs: the 32 MiB estimate crosses at window ~500
    // messages; refusal must fire within one page past it (and the
    // window must actually have grown there — a stalled pager at
    // limit=25 must not pass vacuously).
    if (maxLimit >= 475 && maxLimit <= 550) ok(`hp7: fallback window stopped at limit=${maxLimit}`)
    else fail(`hp7: fallback window stopped at limit=${maxLimit} (expected 475-550 at the 32 MiB estimate crossing)`)
  }
}
// hp7b: fallback depth leg reaches the oldest row (window grew to 4,000).
{
  const fb = gets("c", "hp-fallback-small")
  if (fb.length === 0) fail("hp7b: no fallback GETs logged for hp-fallback-small")
  else {
    const maxLimit = Math.max(...fb.map((r) => r.limit || 0))
    if (maxLimit >= 4000) ok(`hp7b: fallback window grew to limit=${maxLimit}`)
    else fail(`hp7b: fallback window stopped at limit=${maxLimit} (< 4000, oldest not reached)`)
  }
}
// hp8a: A15a body under the 8 MiB fallback cap.
{
  const p7 = gets("d", "hp-part7")
  const maxBytes = p7.length ? Math.max(...p7.map((r) => r.responseBytes)) : 0
  if (maxBytes > 7 * MiB && maxBytes <= 8 * MiB) ok(`hp8a: part7 body ${(maxBytes / MiB).toFixed(2)} MiB within fallback cap`)
  else fail(`hp8a: part7 max body ${maxBytes} B outside (7 MiB, 8 MiB]`)
}
// hp8b/c: A15b/c bodies over the cap reached the app (error path graded
// by the flow's error-banner assertion + exit 0).
for (const [mode, leg] of [["d", "hp8b"], ["e", "hp8c"]]) {
  const p9 = gets(mode, "hp-part9")
  if (p9.length >= 1) ok(`${leg}: part9 fetched (${p9.length} GET(s), mode ${mode})`)
  else fail(`${leg}: no part9 GET logged in mode ${mode}`)
}
// No unbounded fetches anywhere: every message GET carried a limit.
for (const mode of ["a", "a2", "b", "c", "d", "e"]) {
  const noLimit = requests(mode).filter((r) => r.error === "no-limit")
  if (noLimit.length > 0) fail(`mode ${mode}: ${noLimit.length} no-limit message GET(s)`)
}

console.log(failures.length === 0 ? "\nALL BOUNDS PASS" : `\n${failures.length} BOUND VIOLATION(S)`)
process.exit(failures.length === 0 ? 0 : 1)
