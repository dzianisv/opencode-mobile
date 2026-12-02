#!/usr/bin/env bash
# Stage 6 device-validation equivalent for #262: seeded streaming backend +
# 3 Maestro flows with adb-driven rotation between them, logcat gate on
# "Maximum update depth". Runs inside the emulator-runner script context.
set -uo pipefail

ROOT="$(pwd)"
APK="android/app/build/outputs/apk/release/app-release.apk"
mkdir -p "$ROOT/artifacts/screenshots" "$ROOT/artifacts/diag"

echo "== installing APK =="
adb install "$APK"
adb shell dumpsys package cc.agentlabs.opencode | grep -E "versionCode|versionName" | head -4 || true

echo "== starting seeded 262 backend on 4102 =="
nohup node tests/fixtures/mock-262-server.ts --port 4102 > /tmp/mock-262.log 2>&1 &
for i in $(seq 1 30); do
  if curl -sf --connect-timeout 1 -m 3 "http://127.0.0.1:4102/global/health" > /dev/null 2>&1; then
    echo "mock-262 server up"
    break
  fi
  if [ "$i" = "30" ]; then echo "::error::mock-262 server did not come up"; cat /tmp/mock-262.log || true; exit 1; fi
  sleep 1
done
adb reverse "tcp:4102" "tcp:4102"
adb reverse --list

adb logcat -c || true
fail=0
run_flow() {
  local name="$1"
  echo "== maestro flow: $name =="
  # takeScreenshot saves into the CWD (same convention as run-e2e-flows.sh).
  cd "$ROOT/artifacts/screenshots"
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-$name" "$ROOT/.maestro/flows/${name}.yaml" --format junit --output "$ROOT/artifacts/diag/${name}-junit.xml" > "$ROOT/artifacts/diag/${name}.log" 2>&1; then
    echo "FLOW PASS: $name"
  else
    echo "FLOW FAIL: $name"
    tail -40 "$ROOT/artifacts/diag/${name}.log" || true
    fail=1
  fi
  cd "$ROOT"
}

run_flow session-262-part1

echo "== rotate to landscape =="
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 1
sleep 3
run_flow session-262-part2

echo "== rotate back to portrait =="
adb shell settings put system user_rotation 0
sleep 3
run_flow session-262-part3

echo "== logcat gate =="
adb logcat -d > "$ROOT/artifacts/diag/logcat-full.txt" || true
grep -i -E "Maximum update depth|Maximum call stack" "$ROOT/artifacts/diag/logcat-full.txt" > "$ROOT/artifacts/diag/logcat-262-hits.txt" || true
grep -E "FATAL EXCEPTION" -A5 "$ROOT/artifacts/diag/logcat-full.txt" | grep -B1 -A4 "cc.agentlabs.opencode" > "$ROOT/artifacts/diag/logcat-fatal.txt" || true
if [ -s "$ROOT/artifacts/diag/logcat-262-hits.txt" ]; then
  echo "::error::Maximum update depth / call stack found in logcat"
  cat "$ROOT/artifacts/diag/logcat-262-hits.txt"
  fail=1
else
  echo "logcat clean: no Maximum update depth / call stack"
fi
if [ -s "$ROOT/artifacts/diag/logcat-fatal.txt" ]; then
  echo "::error::FATAL EXCEPTION for cc.agentlabs.opencode"
  cat "$ROOT/artifacts/diag/logcat-fatal.txt"
  fail=1
fi
echo "== mock-262 server log tail =="
tail -30 /tmp/mock-262.log || true
exit $fail
