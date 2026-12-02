#!/usr/bin/env bash
# Stage 6 validation for #331: >150 MiB seeded history against
# tests/fixtures/mock-331-server.mjs. Drives open -> turn -> scroll-top
# (Maestro part 1), forces the SSE reconnect resync server-side (missed
# idle + busy re-arm + two stream drops), asserts the resync limit=2 GET
# from the request log, then part 2 proves the reply landed and the
# session is usable. Final gate: request-log bounds (every message GET
# limit 1..25, <=25 messages, <=2 MB) + logcat OOM/FATAL scan.
set -uo pipefail

ROOT="$(pwd)"
APK="android/app/build/outputs/apk/release/app-release.apk"
BASE="http://127.0.0.1:4103"
mkdir -p "$ROOT/artifacts/screenshots" "$ROOT/artifacts/diag"

echo "== installing APK =="
adb install "$APK"
adb shell dumpsys package cc.agentlabs.opencode | grep -E "versionCode|versionName" | head -4 || true

echo "== starting 331 validation server on 4103 =="
nohup node tests/fixtures/mock-331-server.mjs --port 4103 > "$ROOT/artifacts/diag/mock-331.log" 2>&1 &
for i in $(seq 1 60); do
  if curl -sf --connect-timeout 1 -m 3 "$BASE/__331/stats" > /dev/null 2>&1; then
    echo "mock-331 server up"
    break
  fi
  if [ "$i" = "60" ]; then echo "::error::mock-331 server did not come up"; cat "$ROOT/artifacts/diag/mock-331.log" || true; exit 1; fi
  sleep 1
done

fail=0
echo "== preflight: history size + v2 cursor probe =="
if node scripts/assert-331.mjs preflight "$BASE" | tee "$ROOT/artifacts/diag/assert-preflight.json"; then
  echo "PREFLIGHT PASS"
else
  echo "::error::preflight failed"
  fail=1
fi

adb reverse "tcp:4103" "tcp:4103"
adb reverse --list
adb logcat -c || true

run_flow() {
  local name="$1"
  echo "== maestro flow: $name =="
  cd "$ROOT/artifacts/screenshots"
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-$name" "$ROOT/.maestro/flows/${name}.yaml" --format junit --output "$ROOT/artifacts/diag/${name}-junit.xml" > "$ROOT/artifacts/diag/${name}.log" 2>&1; then
    echo "FLOW PASS: $name"
  else
    echo "FLOW FAIL: $name"
    tail -60 "$ROOT/artifacts/diag/${name}.log" || true
    fail=1
  fi
  adb exec-out screencap -p > "$ROOT/artifacts/screenshots/final-$name.png" 2>/dev/null || true
  cd "$ROOT"
}

run_flow session-331-part1

echo "== forcing SSE reconnect resync (missed idle + busy re-arm + drops) =="
arm_out="$(curl -s -X POST "$BASE/__331/arm-busy-drop")"
echo "arm-busy-drop: $arm_out"
sleep 6
drop_out="$(curl -s -X POST "$BASE/__331/drop-sse")"
echo "drop-sse: $drop_out"
drop_seq="$(printf '%s' "$drop_out" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.parse(d).seq||0)}catch{console.log(0)}})')"
echo "second drop seq: $drop_seq"
if node scripts/assert-331.mjs resync-wait "$BASE" "$drop_seq" | tee "$ROOT/artifacts/diag/assert-resync-wait.json"; then
  echo "RESYNC GET OBSERVED"
else
  echo "::error::no resync limit=2 GET after forced SSE drops"
  fail=1
fi

run_flow session-331-part2

echo "== final request-log bounds =="
if node scripts/assert-331.mjs final "$BASE" | tee "$ROOT/artifacts/diag/assert-final.json"; then
  echo "REQUEST BOUNDS PASS"
else
  echo "::error::request-log bounds failed"
  fail=1
fi
curl -s "$BASE/__331/requests" > "$ROOT/artifacts/diag/requests-331.json" || true

echo "== logcat gate =="
adb logcat -d > "$ROOT/artifacts/diag/logcat-full.txt" || true
LOG="$ROOT/artifacts/diag/logcat-full.txt"
if grep -q "OutOfMemoryError" "$LOG"; then
  echo "::error::OutOfMemoryError found in logcat"
  grep -B5 -A25 "OutOfMemoryError" "$LOG" | head -120 || true
  fail=1
else
  echo "logcat clean: no OutOfMemoryError"
fi
if grep -q "FATAL EXCEPTION" "$LOG"; then
  echo "::error::FATAL EXCEPTION found in logcat"
  grep -B5 -A25 "FATAL EXCEPTION" "$LOG" | head -120 || true
  fail=1
else
  echo "logcat clean: no FATAL EXCEPTION"
fi
if grep -q "Process cc.agentlabs.opencode.*has died" "$LOG"; then
  echo "::error::app process died during validation"
  grep "Process cc.agentlabs.opencode.*has died" "$LOG" | head -20 || true
  fail=1
else
  echo "no app process death in logcat"
fi
app_pid="$(adb shell pidof cc.agentlabs.opencode 2>/dev/null | tr -d '\r' || true)"
if [ -n "$app_pid" ]; then
  echo "app process alive after validation: pid $app_pid"
else
  echo "::error::app process NOT alive after validation"
  fail=1
fi

echo "== maestro debug artifacts =="
cp -r "$HOME/.maestro/tests" "$ROOT/artifacts/diag/maestro-tests" 2>/dev/null || true
find "$HOME/.maestro/tests" -name '*.png' -exec cp {} "$ROOT/artifacts/screenshots/" \; 2>/dev/null || true
ls -la "$ROOT/artifacts/screenshots" || true

echo "== mock-331 server log tail =="
tail -40 "$ROOT/artifacts/diag/mock-331.log" || true
exit $fail
