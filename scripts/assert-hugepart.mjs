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
// Stage 6 variant branch: only the three variant legs run here (the
// full 18-leg suite is graded on main).
const EXPECTED_LEGS = ["hp9", "hp11", "hp10"]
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
// hp10 (Stage 6 variant B, F1 surface): the pageContaining scan is the
// last limit=25 chain that starts with a before=no GET for hp-v1f1.
// The containing page is the >20 MiB response (the 25 MiB target part).
// F1 proof: cumulative scan bytes BEFORE the containing page <= 64 MiB
// and cumulative INCLUDING it > 64 MiB — the containing page itself
// crosses the budget and must still commit (the flow's 4.0 MiB marker
// assertion grades the commit; this grades the scan shape).
{
  const rows = gets("f", "hp-v1f1").filter((r) => r.limit === 25)
  if (rows.length === 0) fail("hp10: no limit=25 GETs logged for hp-v1f1")
  else {
    // Split into chains at each before=no (newest-page) GET. The
    // load-older traversal chain and the pageContaining scan chain
    // both reach the >20 MiB containing page with similar cumulative
    // shapes (run 48520122677: the traversal chain alone satisfied a
    // single-chain check). The F1 proof needs the LAST such chain —
    // the re-scan Load full performs after traversal — so require at
    // least two chains containing a >20 MiB page and grade the last.
    const chains = []
    for (const r of rows) {
      if (r.before === "no" || chains.length === 0) chains.push([])
      chains[chains.length - 1].push(r)
    }
    const deepChains = chains.filter((c) => c.some((r) => r.responseBytes > 20 * MiB))
    if (deepChains.length < 2) fail(`hp10: only ${deepChains.length} chain(s) reached the containing page (expected traversal + pageContaining re-scan)`)
    const scan = deepChains[deepChains.length - 1] || []
    if (scan.length === 0) fail("hp10: no scan chain found")
    else {
      const ci = scan.findIndex((r) => r.responseBytes > 20 * MiB)
      if (ci === -1) fail("hp10: no containing page (>20 MiB response) in scan")
      else {
        const before = scan.slice(0, ci).reduce((a, r) => a + r.responseBytes, 0)
        const incl = before + scan[ci].responseBytes
        console.log(`hp10: scan pages=${ci + 1} cumulative-before=${(before / MiB).toFixed(1)} MiB containing=${(scan[ci].responseBytes / MiB).toFixed(1)} MiB cumulative-incl=${(incl / MiB).toFixed(1)} MiB`)
        if (before <= 64 * MiB && incl > 64 * MiB) ok("hp10: containing page crosses the 64 MiB cumulative budget (F1 surface exercised)")
        else fail(`hp10: scan shape before=${(before / MiB).toFixed(1)} MiB incl=${(incl / MiB).toFixed(1)} MiB (expected before <=64, incl >64)`)
        if (ci + 1 >= 20) ok(`hp10: scan walked ${ci + 1} pages to the containing page`)
        else fail(`hp10: scan reached containing page in only ${ci + 1} pages (< 20)`)
      }
    }
  }
}
// hp9/hp11: the grouped sessions were fetched with bounded pages.
for (const sid of ["hp-grouped", "hp-grouped-deep"]) {
  const rows = gets("a", sid)
  if (rows.length >= 1) ok(`${sid}: ${rows.length} bounded GET(s)`)
  else fail(`${sid}: no GETs logged`)
}
// No unbounded fetches anywhere: every message GET carried a limit.
for (const mode of ["a", "f"]) {
  const noLimit = requests(mode).filter((r) => r.error === "no-limit")
  if (noLimit.length > 0) fail(`mode ${mode}: ${noLimit.length} no-limit message GET(s)`)
}

console.log(failures.length === 0 ? "\nALL BOUNDS PASS" : `\n${failures.length} BOUND VIOLATION(S)`)
process.exit(failures.length === 0 ? 0 : 1)
