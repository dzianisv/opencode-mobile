// #331 huge-part grading: reads runner artifacts, prints the evidence table.
// Exit 1 only on harness-integrity failure (no evidence collected).
import { readFileSync, existsSync } from "node:fs"

const D = "artifacts/diag"
const read = (f) => (existsSync(`${D}/${f}`) ? readFileSync(`${D}/${f}`, "utf8") : "")
const MiB = 1024 * 1024
let harnessOk = true

const stats = JSON.parse(read("stats.json") || "{}")
const requests = JSON.parse(read("requests.json") || "[]")
const logcat = read("logcat.txt")
const samples = read("meminfo-samples.txt")
const props = read("heap-props.txt")

console.log("== seed stats ==")
console.log(JSON.stringify(stats, null, 1))
if (!stats.sessions?.["hp-hugepart"]) { console.log("HARNESS FAIL: no seed stats"); harnessOk = false }

console.log("\n== message GETs (count bound vs byte size) ==")
const gets = requests.filter((r) => r.responseBytes !== undefined)
if (!gets.length) { console.log("HARNESS FAIL: no message GETs logged"); harnessOk = false }
for (const r of gets) {
  console.log(`#${r.seq} ${r.sessionID} limit=${r.limit} before=${r.before} count=${r.count} bytes=${r.responseBytes} (${(r.responseBytes / MiB).toFixed(1)} MiB) last=${r.lastId}`)
}
const noLimit = requests.filter((r) => r.error === "no-limit")
console.log(`no-limit GETs: ${noLimit.length}`)
const bySession = {}
for (const r of gets) bySession[r.sessionID] = Math.max(bySession[r.sessionID] || 0, r.responseBytes)
for (const [s, b] of Object.entries(bySession)) console.log(`max response ${s}: ${(b / MiB).toFixed(1)} MiB`)

console.log("\n== heap props ==")
console.log(props.trim())

console.log("\n== peak heap from meminfo samples ==")
let peakJava = 0, peakPss = 0, peakNative = 0
for (const line of samples.split("\n")) {
  let m = line.match(/Java Heap:\s*(\d+)/); if (m) peakJava = Math.max(peakJava, Number(m[1]))
  m = line.match(/Native Heap:\s*(\d+)/); if (m) peakNative = Math.max(peakNative, Number(m[1]))
  m = line.match(/TOTAL PSS:\s*(\d+)/); if (m) peakPss = Math.max(peakPss, Number(m[1]))
}
console.log(`peak Java Heap: ${(peakJava / 1024).toFixed(1)} MiB | peak Native Heap: ${(peakNative / 1024).toFixed(1)} MiB | peak TOTAL PSS: ${(peakPss / 1024).toFixed(1)} MiB (meminfo KB units)`)
if (!peakJava && !peakPss) console.log("WARN: no meminfo samples parsed")

console.log("\n== logcat failure signals ==")
const count = (re) => (logcat.match(re) || []).length
console.log(`OutOfMemoryError: ${count(/OutOfMemoryError/g)}`)
console.log(`Failed to allocate: ${count(/Failed to allocate/g)}`)
console.log(`FATAL EXCEPTION: ${count(/FATAL EXCEPTION/g)}`)
console.log(`Maximum update depth: ${count(/Maximum update depth/g)}`)
console.log(`RangeError/stack overflow: ${count(/RangeError|stack overflow|Maximum call stack/g)}`)
console.log(`GC freed lines: ${count(/GC freed/g)}`)
console.log(`Clamp target GC heap: ${count(/Clamp target GC heap/g)}`)
for (const line of logcat.split("\n").filter((l) => /OutOfMemoryError|Failed to allocate|FATAL EXCEPTION/.test(l)).slice(0, 10)) console.log("  " + line.slice(0, 220))

console.log("\n== flow exits / app survival ==")
console.log(`lowmemorykiller kills: ${count(/lowmemorykiller: Kill/g)}`)
console.log(`signal 9 exits: ${count(/exited due to signal 9/g)}`)
console.log(`signal 6 (abort) exits: ${count(/exited due to signal 6/g)}`)
console.log(`ANR: ${count(/ANR in cc\.agentlabs/g)}`)
for (const line of logcat.split("\n").filter((l) => /lowmemorykiller: Kill|Killing .*cc\.agentlabs|exited due to signal|FATAL EXCEPTION|OutOfMemoryError/.test(l)).slice(0, 15)) console.log("  " + line.slice(0, 220))

console.log("\n== flow exits / app survival (all legs) ==")
for (const f of ["hp1", "hp2a", "hp2b", "hp2", "hp3a", "hp3"]) {
  console.log(`${f}: exit=${read(`maestro-${f}.exit`).trim() || "?"} ${read(`pid-${f}.txt`).trim()}`)
}
console.log(harnessOk ? "\nHARNESS OK (findings above grade the hypotheses)" : "\nHARNESS INTEGRITY FAILURE")
process.exit(harnessOk ? 0 : 1)
