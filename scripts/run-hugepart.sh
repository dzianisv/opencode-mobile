#!/usr/bin/env bash
# #331 huge-part emulator runner. Evidence collection: a flow failure caused
# by an app OOM/crash is a FINDING (recorded), not a harness failure. This
# script exits 0 when evidence was collected; assert-hugepart.mjs grades it.
set -u
PKG=cc.agentlabs.opencode
APK=android/app/build/outputs/apk/release/app-release.apk
mkdir -p artifacts/screenshots artifacts/diag
DIAG=artifacts/diag

echo "== heap props ==" | tee "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapgrowthlimit | tee -a "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapsize | tee -a "$DIAG/heap-props.txt"
adb shell getprop dalvik.vm.heapstartsize | tee -a "$DIAG/heap-props.txt"

adb install -r "$APK" 2>&1 | tail -2
adb reverse tcp:4105 tcp:4105
adb logcat -c || true
# Stream logcat to a file for the whole run: `logcat -d` at the end loses
# the crash window to ring-buffer rotation (run 47615073618 lesson).
adb logcat -v time > "$DIAG/logcat-stream.txt" 2>&1 &
LOGCAT_PID=$!

# Background meminfo sampler (2s cadence) for peak-heap evidence.
( while true; do
    echo "--- $(date -u +%FT%TZ) pid=$(adb shell pidof $PKG 2>/dev/null | tr -d '\r')"
    adb shell dumpsys meminfo $PKG 2>/dev/null | grep -E "Java Heap:|Native Heap:|TOTAL PSS:|TOTAL RSS:|Views:|Activities:" || true
    sleep 2
  done ) > "$DIAG/meminfo-samples.txt" 2>&1 &
SAMPLER=$!

run_flow() {
  local name="$1" file="$2"
  echo "=== FLOW $name ($file) ==="
  timeout 600 maestro test "$file" > "$DIAG/maestro-$name.log" 2>&1
  local code=$?
  echo "$name exit=$code" | tee "$DIAG/maestro-$name.exit"
  tail -20 "$DIAG/maestro-$name.log" || true
  echo "pid after $name: $(adb shell pidof $PKG 2>/dev/null | tr -d '\r')" | tee "$DIAG/pid-$name.txt"
  adb shell dumpsys meminfo $PKG > "$DIAG/meminfo-$name.txt" 2>&1 || true
  adb exec-out screencap -p > "artifacts/screenshots/adb-$name.png" 2>/dev/null || true
  # If the app died (OOM), relaunch for the next flow.
  if ! adb shell pidof $PKG >/dev/null 2>&1; then
    echo "app not running after $name — relaunching"
    adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
    sleep 5
  fi
}

run_flow hp1 .maestro/flows/hp1-history.yaml
run_flow hp2a .maestro/flows/hp2a-part25.yaml
run_flow hp2b .maestro/flows/hp2b-part50.yaml
run_flow hp2 .maestro/flows/hp2-hugepart.yaml
run_flow hp3a .maestro/flows/hp3a-text5.yaml
run_flow hp3 .maestro/flows/hp3-hugetext.yaml

kill $SAMPLER 2>/dev/null || true
sleep 1
kill $LOGCAT_PID 2>/dev/null || true
cp "$DIAG/logcat-stream.txt" "$DIAG/logcat.txt" 2>/dev/null || adb logcat -d > "$DIAG/logcat.txt" 2>&1 || true
adb shell ls -la /data/tombstones/ > "$DIAG/tombstones.txt" 2>&1 || true
adb shell dumpsys activity processes > "$DIAG/activity-processes.txt" 2>&1 || true
curl -s http://127.0.0.1:4105/__hp/requests > "$DIAG/requests.json" || true
curl -s http://127.0.0.1:4105/__hp/stats > "$DIAG/stats.json" || true
cp ~/.maestro/tests/*/screenshot*.png artifacts/screenshots/ 2>/dev/null || true
find . -maxdepth 2 -name "*.png" -newer "$APK" -exec cp {} artifacts/screenshots/ \; 2>/dev/null || true
ls -la artifacts/screenshots artifacts/diag | head -40

node scripts/assert-hugepart.mjs | tee "$DIAG/assert-summary.txt"
echo "RUNNER DONE"
