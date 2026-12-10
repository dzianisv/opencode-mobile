#!/usr/bin/env bash
# #331 byte-bound emulator runner (design §6.1).
#
# Evidence model: per-leg baseline meminfo (Java heap immediately before
# the leg's session-open flow starts), a 500 ms meminfo sampler for the
# whole run, per-leg wall-clock windows (legs.jsonl), streamed logcat,
# and per-mode mock request logs. scripts/assert-hugepart.mjs grades the
# numeric bounds and exits 1 on violation; this runner propagates that.
set -u
PKG=cc.agentlabs.opencode
APK=android/app/build/outputs/apk/release/app-release.apk
APK_FALLBACK=fallback-apk/app-fallback.apk
mkdir -p artifacts/screenshots artifacts/diag
DIAG=artifacts/diag
: > "$DIAG/legs.jsonl"

now_ms() { date +%s%3N; }

echo "== heap props ==" | tee "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapgrowthlimit | tee -a "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapsize | tee -a "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapstartsize | tee -a "$DIAG/heap-props.txt"

adb install -r "$APK" 2>&1 | tail -2
adb reverse tcp:4105 tcp:4105
adb logcat -c || true
# Stream logcat to a file for the whole run: `logcat -d` at the end loses
# the crash window to ring-buffer rotation (run 47615073618 lesson).
adb logcat -v epoch > "$DIAG/logcat-stream.txt" 2>&1 &
LOGCAT_PID=$!

# 500 ms meminfo sampler: one machine-readable line per sample.
( while true; do
    ts=$(date +%s%3N)
    out=$(adb shell dumpsys meminfo $PKG 2>/dev/null)
    java=$(echo "$out" | grep -oE "Java Heap:\s*[0-9]+" | grep -oE "[0-9]+$" | head -1)
    native=$(echo "$out" | grep -oE "Native Heap:\s*[0-9]+" | grep -oE "[0-9]+$" | head -1)
    pss=$(echo "$out" | grep -oE "TOTAL PSS:\s*[0-9]+" | grep -oE "[0-9]+$" | head -1)
    echo "SAMPLE $ts java=${java:-0} native=${native:-0} pss=${pss:-0}"
    sleep 0.5
  done ) > "$DIAG/meminfo-samples.txt" 2>&1 &
SAMPLER=$!

MOCK_PID=""
start_mock() {
  local mode="$1"; shift
  if [ -n "$MOCK_PID" ]; then kill "$MOCK_PID" 2>/dev/null || true; wait "$MOCK_PID" 2>/dev/null || true; fi
  echo "== mock mode $mode ($*) =="
  env "$@" node tests/fixtures/mock-331-hugepart-server.mjs --port 4105 > "$DIAG/mock-$mode.log" 2>&1 &
  MOCK_PID=$!
  for i in $(seq 1 60); do
    if curl -s http://127.0.0.1:4105/__hp/stats > /dev/null; then echo "mock $mode up"; break; fi
    sleep 2
  done
  curl -s http://127.0.0.1:4105/__hp/stats > "$DIAG/stats-$mode.json" || true
}

save_requests() {
  local mode="$1"
  curl -s http://127.0.0.1:4105/__hp/requests > "$DIAG/requests-$mode.json" || true
}

baseline() {
  local name="$1"
  # Foreground the app and let it settle so the baseline is the heap
  # immediately before the flow taps into the session.
  adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
  sleep 5
  local ts=$(now_ms)
  local out=$(adb shell dumpsys meminfo $PKG 2>/dev/null)
  local java=$(echo "$out" | grep -oE "Java Heap:\s*[0-9]+" | grep -oE "[0-9]+$" | head -1)
  echo "{\"leg\":\"$name\",\"baselineTs\":$ts,\"baselineJavaKB\":${java:-0}}" >> "$DIAG/legs.jsonl"
  echo "baseline $name java=${java:-0}KB"
}

run_leg() {
  local name="$1" file="$2"
  baseline "$name"
  local start=$(now_ms)
  echo "=== LEG $name ($file) ==="
  timeout 5400 maestro test "$file" > "$DIAG/maestro-$name.log" 2>&1
  local code=$?
  local end=$(now_ms)
  echo "{\"leg\":\"$name\",\"startTs\":$start,\"endTs\":$end,\"exit\":$code}" >> "$DIAG/legs.jsonl"
  echo "$name exit=$code" | tee "$DIAG/maestro-$name.exit"
  tail -20 "$DIAG/maestro-$name.log" || true
  echo "pid after $name: $(adb shell pidof $PKG 2>/dev/null | tr -d '\r')" | tee "$DIAG/pid-$name.txt"
  adb shell dumpsys meminfo $PKG > "$DIAG/meminfo-$name.txt" 2>&1 || true
  adb exec-out screencap -p > "artifacts/screenshots/adb-$name.png" 2>/dev/null || true
  if ! adb shell pidof $PKG >/dev/null 2>&1; then
    echo "app not running after $name — relaunching"
    adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
    sleep 5
  fi
}

# Mode A: v1 cursor server.
start_mock a
run_leg hp1 .maestro/flows/hp1-history.yaml
run_leg hp2a-with-history .maestro/flows/hp2a-with-history.yaml
run_leg hp2a .maestro/flows/hp2a-part25.yaml
run_leg hp2b .maestro/flows/hp2b-part50.yaml
run_leg hp2 .maestro/flows/hp2-hugepart.yaml
run_leg hp3a .maestro/flows/hp3a-text5.yaml
run_leg hp3 .maestro/flows/hp3-hugetext.yaml
run_leg hp4 .maestro/flows/hp4-sse.yaml
run_leg hp4b .maestro/flows/hp4b-sse-small.yaml
run_leg hp6 .maestro/flows/hp6-permission.yaml
run_leg hp6-sheet .maestro/flows/hp6-sheet.yaml
save_requests a

# Mode A2: chunked transfer (no Content-Length).
start_mock a2 HP_CHUNKED=1
run_leg hp2a-chunked .maestro/flows/hp2a-part25.yaml
save_requests a2

# Mode B: v2 envelope server.
start_mock b HP_V2=1
run_leg hp5 .maestro/flows/hp5-v2.yaml
save_requests b

# Mode C: v1 fallback window server (no cursor header).
start_mock c HP_V1_FALLBACK=1
run_leg hp7 .maestro/flows/hp7-fallback.yaml
run_leg hp7b .maestro/flows/hp7b-fallback-depth.yaml
save_requests c

# Mode D: capped-fallback APK against the fallback server (A15a/b).
adb install -r "$APK_FALLBACK" 2>&1 | tail -2
start_mock d HP_V1_FALLBACK=1
run_leg hp8a .maestro/flows/hp8a-fallback7.yaml
run_leg hp8b .maestro/flows/hp8b-fallback9.yaml
save_requests d

# Mode E: capped-fallback APK, gzip-encoded fallback bodies (A15c).
start_mock e HP_V1_FALLBACK=1 HP_GZIP=1
run_leg hp8c .maestro/flows/hp8c-gzip.yaml
save_requests e

kill $SAMPLER 2>/dev/null || true
sleep 1
kill $LOGCAT_PID 2>/dev/null || true
if [ -n "$MOCK_PID" ]; then kill "$MOCK_PID" 2>/dev/null || true; fi
cp "$DIAG/logcat-stream.txt" "$DIAG/logcat.txt" 2>/dev/null || adb logcat -d > "$DIAG/logcat.txt" 2>&1 || true
adb shell ls -la /data/tombstones/ > "$DIAG/tombstones.txt" 2>&1 || true
cp ~/.maestro/tests/*/screenshot*.png artifacts/screenshots/ 2>/dev/null || true
ls -la artifacts/screenshots artifacts/diag | head -40

node scripts/assert-hugepart.mjs | tee "$DIAG/assert-summary.txt"
ASSERT_CODE=${PIPESTATUS[0]}
echo "RUNNER DONE (assert exit=$ASSERT_CODE)"
exit $ASSERT_CODE
