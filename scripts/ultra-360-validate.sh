#!/usr/bin/env bash
# Throwaway Stage 6 live-validation runner for issue #360 (Ultra
# Compact). Modeled on the MATH_ONLY section of run-e2e-flows.sh:
# install APK, adb-reverse the seed-ultra mock (4104), run the main
# flow (light, fontScale 1.0), then theme/font passes reusing state
# (dark fs1, light fs2), then a logcat crash verdict. Screenshots and
# Maestro debug (hierarchy) are collected under artifacts/.
set -uo pipefail

ROOT="$(pwd)"
APK="android/app/build/outputs/apk/release/app-release.apk"
mkdir -p "$ROOT/artifacts/screenshots" "$ROOT/artifacts/diag"

echo "== installing APK =="
adb install "$APK"
adb reverse "tcp:4104" "tcp:4104"
adb reverse --list

echo "== starting seed-ultra mock on 4104 =="
nohup node tests/fixtures/mock-opencode-server.ts --port 4104 --seed-ultra > /tmp/mock-4104.log 2>&1 &
for i in $(seq 1 30); do
  if curl -sf --connect-timeout 1 -m 3 "http://127.0.0.1:4104/global/health" > /dev/null 2>&1; then
    echo "seed-ultra mock on 4104 is up"
    break
  fi
  if [ "$i" = "30" ]; then
    echo "::error::seed-ultra mock server on port 4104 did not come up in 30s"
    cat /tmp/mock-4104.log || true
    exit 1
  fi
  sleep 1
done

adb logcat -c || true
dump_diag() {
  echo "== capturing diagnostics =="
  adb logcat -d > "$ROOT/artifacts/diag/logcat.txt" 2>&1 || true
  cp /tmp/mock-4104.log "$ROOT/artifacts/diag/mock-4104.log" 2>/dev/null || true
  cp -r "$HOME/.maestro/tests" "$ROOT/artifacts/diag/maestro-tests" 2>/dev/null || true
}
trap dump_diag EXIT

collect_shots() {
  # $1 = debug dir, $2 = suffix appended to each ultra360-*.png
  find "$1" -path "*takeScreenshot*" -name "ultra360-*.png" -exec cp {} "$ROOT/artifacts/screenshots/" \; 2>/dev/null || true
  for shot in "$ROOT"/artifacts/screenshots/ultra360-*.png; do
    [ -f "$shot" ] || continue
    case "$shot" in
      *-fs10-light.png|*-fs10-dark.png|*-fs20-light.png) ;;
      *) mv "$shot" "${shot%.png}$2.png" ;;
    esac
  done
}

cd "$ROOT/artifacts/screenshots"
rc=0

echo "== ultra flow (issue 360), light fontScale 1.0 =="
if maestro test --debug-output "$ROOT/artifacts/diag/maestro-ultra-360" "$ROOT/.maestro/flows/ultra-360.yaml"; then
  echo "== ultra flow PASSED (light fs1.0) =="
else
  echo "::error::ultra flow FAILED (light fs1.0)"
  rc=1
fi
collect_shots "$ROOT/artifacts/diag/maestro-ultra-360" "-fs10-light"

if [ "$rc" = "0" ]; then
  adb shell cmd uimode night yes || true
  echo "== ultra theme flow, dark fontScale 1.0 =="
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-ultra-360-dark" "$ROOT/.maestro/flows/ultra-360-theme.yaml"; then
    echo "== ultra theme flow PASSED (dark fs1.0) =="
  else
    echo "::error::ultra theme flow FAILED (dark fs1.0)"
    rc=1
  fi
  collect_shots "$ROOT/artifacts/diag/maestro-ultra-360-dark" "-fs10-dark"

  adb shell cmd uimode night no || true
  adb shell settings put system font_scale 2.0 || true
  # AC11 geometry is 360dp wide; the default emulator profile is 320dp.
  # 720x1280 @ density 320 = 360x640dp for the fs2 pass.
  adb shell wm size 720x1280 || true
  adb shell wm density 320 || true
  echo "== ultra theme flow, light fontScale 2.0 =="
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-ultra-360-fs20" "$ROOT/.maestro/flows/ultra-360-theme.yaml"; then
    echo "== ultra theme flow PASSED (light fs2.0) =="
  else
    echo "::error::ultra theme flow FAILED (light fs2.0)"
    rc=1
  fi
  collect_shots "$ROOT/artifacts/diag/maestro-ultra-360-fs20" "-fs20-light"
  adb shell settings put system font_scale 1.0 || true
  adb shell wm size reset || true
  adb shell wm density reset || true
fi

echo "== ultra logcat verdict =="
adb logcat -d > "$ROOT/artifacts/diag/logcat-ultra.txt" 2>&1 || true
if grep -qE 'ANR in cc.agentlabs.opencode|Input dispatching timed out|FATAL EXCEPTION|Process cc.agentlabs.opencode.*has died|child already has a parent|Invalid clipping state' "$ROOT/artifacts/diag/logcat-ultra.txt"; then
  echo "::error::REPRODUCED crash/ANR during ultra flow"
  grep -B 5 -A 25 -E 'ANR in|FATAL EXCEPTION|has died|child already has a parent|Invalid clipping' "$ROOT/artifacts/diag/logcat-ultra.txt" | head -n 120 || true
  rc=1
else
  echo "no ANR/fatal/process-death in logcat during ultra flow"
fi

ls -la "$ROOT/artifacts/screenshots" || true
exit $rc
