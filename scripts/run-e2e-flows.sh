#!/usr/bin/env bash
#
# Runs the Maestro activation E2E flows against the mock opencode servers the
# workflow started on the host (ports 4096-4100). Invoked as a single line from
# activation-e2e.yml's emulator-runner `script:` so cd/trap/loop actually work.
#
# Networking: `adb reverse` maps each mock port so the emulator's own
# localhost:PORT forwards to the host's localhost:PORT; flows connect to
# 127.0.0.1:<port>. (10.0.2.2 was unreliable headless.)
set -uo pipefail

ROOT="$(pwd)"                       # capture BEFORE any cd, so diag paths are absolute
APK="android/app/build/outputs/apk/release/app-release.apk"
# CORE = the activation coverage issue #90 verified green (consent -> connect
# -> send, and the connect-time-401 visible-error case). A failure here fails
# the job — this is the suite's actual regression gate.
#
# NEWER = flows added after the initial activation suite (#82's
# directory-picker/all-sessions/variant-picker, #101's diff-scroll) that have
# never once run to completion in CI: they always sat behind the positive
# flow's stale SSE-reply assertion (issue #90 mode B, now fixed) or the
# negative-401 flow's stale "401" assertion (also now fixed), both of which
# made the job fail before reaching them — so they were merged and have been
# running unverified against the current UI/mock ever since. Run them for
# visibility (each flow's pass/fail is reported below) but don't block on
# them yet — see issue #104 for hardening them (fixing whatever stale
# selectors/seeding surface) and moving each back into CORE once confirmed
# green.
CORE_FLOWS=(activation-positive activation-negative-401)
# demo.yaml (offline "Try a demo" mode) needs no mock server — it never
# connects — so it's safe to run alongside the others here unmodified.
NEWER_FLOWS=(directory-picker all-sessions variant-picker diff-scroll demo subagents)
mkdir -p "$ROOT/artifacts/screenshots" "$ROOT/artifacts/diag"

echo "== installing APK =="
adb install "$APK"

echo "== forwarding mock ports into the emulator (adb reverse) =="
for p in 4096 4097 4098 4099 4100 4101 4102 4103; do adb reverse "tcp:$p" "tcp:$p"; done
adb reverse --list

# The subagents flow needs its own mock instance (port 4101, --seed-subagents:
# one parent + two children, for subagents.yaml / issue #187). It starts here,
# not in activation-e2e.yml, so this flow needs no workflow-file change: the
# workflow only starts ports 4096-4100. Same node invocation the workflow uses
# for the other mocks; wait until its health endpoint answers.
echo "== starting subagents mock on 4101 =="
nohup node tests/fixtures/mock-opencode-server.ts --port 4101 --seed-subagents > /tmp/mock-4101.log 2>&1 &
for i in $(seq 1 30); do
  if curl -sf --connect-timeout 1 -m 3 "http://127.0.0.1:4101/global/health" > /dev/null 2>&1; then
    echo "subagents mock on 4101 is up"
    break
  fi
  if [ "$i" = "30" ]; then
    echo "::error::subagents mock server on port 4101 did not come up in 30s"
    cat /tmp/mock-4101.log || true
    exit 1
  fi
  sleep 1
done

# Decisive probe: can the EMULATOR actually reach the host mock via 127.0.0.1?
# If any in-emulator method prints the health JSON, the network path is good
# and any flow failure is app-side; if none succeed, attribution falls back to
# a host-side check + adb reverse state so we at least know the mock is up.
# `toybox wget`/`nc` don't work reliably on the API-28 image (wget: unknown
# command; nc connects but the request/response framing is unreliable) — so
# this tries curl (if present), then mksh's /dev/tcp pseudo-device (a shell
# builtin, not an external binary, so it survives whatever toybox applets
# this image did/didn't build), then nc as a last in-emulator attempt, before
# falling back to a host-side confirmation. This never blocks the flow — the
# result is recorded and the script continues regardless.
PROBE_FILE="$ROOT/artifacts/diag/probe.txt"
probe_result="UNKNOWN"

{
  echo "== emulator -> mock reachability probe (127.0.0.1:4096/global/health) =="
} > "$PROBE_FILE"

probe_via() {
  # $1 = human label for the log, $2 = remote shell command string
  local label="$1" cmd="$2" out
  echo "[$label]" | tee -a "$PROBE_FILE"
  out="$(timeout 10 adb shell "$cmd" 2>&1)"
  echo "$out" | tee -a "$PROBE_FILE"
  [[ "$out" == *'"healthy"'* ]]
}

if probe_via "curl" 'curl -s -m 5 http://127.0.0.1:4096/global/health'; then
  probe_result="PASS (curl)"
elif probe_via "toybox-wget" 'toybox wget -qO - http://127.0.0.1:4096/global/health'; then
  probe_result="PASS (wget)"
elif probe_via "mksh-devtcp" 'exec 3<>/dev/tcp/127.0.0.1/4096 && printf "GET /global/health HTTP/1.0\r\n\r\n" >&3 && cat <&3'; then
  probe_result="PASS (/dev/tcp)"
elif probe_via "nc" 'printf "GET /global/health HTTP/1.0\r\n\r\n" | toybox nc -w 3 127.0.0.1 4096'; then
  probe_result="PASS (nc)"
else
  echo "[fallback: host-side confirmation]" | tee -a "$PROBE_FILE"
  host_check="$(timeout 5 curl -s http://127.0.0.1:4096/global/health 2>&1 || true)"
  reverse_list="$(adb reverse --list 2>&1 || true)"
  {
    echo "host curl: $host_check"
    echo "adb reverse --list: $reverse_list"
  } | tee -a "$PROBE_FILE"
  if [[ "$host_check" == *'"healthy"'* ]]; then
    probe_result="UNKNOWN (host mock is up, but no in-emulator method could confirm emulator-side reachability)"
  else
    probe_result="FAIL (host mock itself is not responding on 127.0.0.1:4096)"
  fi
fi

echo "== probe result: $probe_result ==" | tee -a "$PROBE_FILE"

# The header-race flow (#325) needs its own mock instance (port 4102,
# --seed-header-race: three priced sessions + 400ms session/message fetch
# latency). Started here, like the 4101 subagents mock, so no workflow-file
# change is needed.
echo "== starting header-race mock on 4102 =="
nohup node tests/fixtures/mock-opencode-server.ts --port 4102 --seed-header-race > /tmp/mock-4102.log 2>&1 &
for i in $(seq 1 30); do
  if curl -sf --connect-timeout 1 -m 3 "http://127.0.0.1:4102/global/health" > /dev/null 2>&1; then
    echo "header-race mock on 4102 is up"
    break
  fi
  if [ "$i" = "30" ]; then
    echo "::error::header-race mock server on port 4102 did not come up in 30s"
    cat /tmp/mock-4102.log || true
    exit 1
  fi
  sleep 1
done

# The math flow (#361) needs its own mock instance (port 4103, --seed-math).
echo "== starting math mock on 4103 =="
nohup node tests/fixtures/mock-opencode-server.ts --port 4103 --seed-math > /tmp/mock-4103.log 2>&1 &
for i in $(seq 1 30); do
  if curl -sf --connect-timeout 1 -m 3 "http://127.0.0.1:4103/global/health" > /dev/null 2>&1; then
    echo "math mock on 4103 is up"
    break
  fi
  if [ "$i" = "30" ]; then
    echo "::error::math mock server on port 4103 did not come up in 30s"
    cat /tmp/mock-4103.log || true
    exit 1
  fi
  sleep 1
done

adb logcat -c || true            # clear, so the captured log is just this run

dump_diag() {
  echo "== capturing diagnostics =="
  adb logcat -d > "$ROOT/artifacts/diag/logcat.txt" 2>&1 || true
  cp /tmp/mock-4101.log "$ROOT/artifacts/diag/mock-4101.log" 2>/dev/null || true
  cp /tmp/mock-4102.log "$ROOT/artifacts/diag/mock-4102.log" 2>/dev/null || true
  cp /tmp/mock-4103.log "$ROOT/artifacts/diag/mock-4103.log" 2>/dev/null || true
  # Maestro writes per-run debug (UI hierarchy + commands) under ~/.maestro/tests
  cp -r "$HOME/.maestro/tests" "$ROOT/artifacts/diag/maestro-tests" 2>/dev/null || true
}
trap dump_diag EXIT

cd "$ROOT/artifacts/screenshots"
rc=0
# HEADER_RACE_ONLY=1 (header-race-e2e.yml): skip the activation/newer
# suites and run only the #325 section below, on an animations-ENABLED
# emulator so native fragment transitions (the crash window) actually run.
# Default (activation-e2e.yml) is unchanged.
if [ "${HEADER_RACE_ONLY:-0}" != "1" ] && [ "${MATH_ONLY:-0}" != "1" ]; then
for f in "${CORE_FLOWS[@]}"; do
  echo "--- flow (core, blocking): $f ---"
  if ! maestro test --debug-output "$ROOT/artifacts/diag/maestro-$f" "$ROOT/.maestro/flows/$f.yaml"; then
    echo "::error::Maestro flow failed: $f"
    rc=1
    break
  fi
done

# Newer flows: always run all of them (no `break` on failure) and never
# affect $rc — see the CORE_FLOWS/NEWER_FLOWS comment above for why. Each
# flow's own pass/fail is still clearly reported, just non-blocking.
echo "== newer flows (non-blocking, tracked for hardening) =="
for f in "${NEWER_FLOWS[@]}"; do
  echo "--- flow (newer, non-blocking): $f ---"
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-$f" "$ROOT/.maestro/flows/$f.yaml"; then
    echo "== newer flow PASSED: $f =="
  else
    echo "::warning::newer flow FAILED (non-blocking): $f"
  fi
done

# Bounded-text ANR verdict (issue #335): the diff-scroll flow mounts the
# large-content fixture (long paragraph + 5,000-char line + 2,000-line code
# block, expanded on-device). The flow's assertions cover the visible
# bounded/expand behavior; this logcat verdict is the crash assertion —
# an ANR, fatal exception, or app-process death anywhere in the
# core+newer run means the mount path still blocks the main thread.
# Unlike the flows above, this verdict DOES affect $rc: a reproduced ANR
# is the regression #335 exists to prevent. (Logcat was cleared before
# the flows ran, so this log covers exactly this run.)
echo "== bounded-text ANR verdict (issue 335) =="
adb logcat -d > "$ROOT/artifacts/diag/logcat-bounded-text.txt" 2>&1 || true
ANR_LOG="$ROOT/artifacts/diag/logcat-bounded-text.txt"
anr_rc=0
if grep -q 'ANR in cc.agentlabs.opencode' "$ANR_LOG"; then
  echo "::error::REPRODUCED issue 335: ANR in cc.agentlabs.opencode found in logcat"
  grep -B 5 -A 25 'ANR in cc.agentlabs.opencode' "$ANR_LOG" | head -n 120 || true
  anr_rc=1
else
  echo "no ANR in cc.agentlabs.opencode in logcat"
fi
if grep -q 'Input dispatching timed out' "$ANR_LOG"; then
  echo "::error::REPRODUCED issue 335: input dispatching timed out (ANR) found in logcat"
  grep -B 5 -A 25 'Input dispatching timed out' "$ANR_LOG" | head -n 120 || true
  anr_rc=1
else
  echo "no input-dispatch timeout in logcat"
fi
if grep -q 'FATAL EXCEPTION' "$ANR_LOG"; then
  echo "::error::FATAL EXCEPTION found in logcat during core/newer flows"
  grep -B 5 -A 25 'FATAL EXCEPTION' "$ANR_LOG" | head -n 120 || true
  anr_rc=1
else
  echo "no FATAL EXCEPTION in logcat"
fi
if grep -q 'Process cc.agentlabs.opencode.*has died' "$ANR_LOG"; then
  echo "::error::app process died during core/newer flows"
  grep 'Process cc.agentlabs.opencode.*has died' "$ANR_LOG" | head -n 20 || true
  anr_rc=1
else
  echo "no app process death in logcat"
fi
# Informational only: between flows the app may legitimately be
# backgrounded, so a missing pid here is not by itself a failure — the
# greps above are the verdict.
app_pid=$(adb shell pidof cc.agentlabs.opencode 2>/dev/null | tr -d '\r' || true)
if [ -n "$app_pid" ]; then
  echo "app process alive after core/newer flows: pid $app_pid"
else
  echo "app process not running after core/newer flows (informational; greps above are the verdict)"
fi
if [ "$anr_rc" -ne 0 ]; then
  rc=1
fi
fi

# Header-race stress (#325 OPENCODE-MOBILE-6 + #357 OPENCODE-MOBILE-7 Phase 5): 40+ rapid
# entry/switch cycles against the 4102 seed, then a deterministic logcat
# verdict. The flow's own assertions cover user-visible survival and
# per-session header correctness; the greps below are the crash
# assertions — "child already has a parent" or a ScreenStackHeaderConfig
# stack anywhere in logcat means the production crash reproduced. (The
# temporary Stage 2 H325HDR instrumentation that counted cross-session
# setOptions fires was removed with the Stage 3 fix; the gated header
# effect makes those fires impossible by construction, so the flow now
# asserts the visible header matches the entered session instead.)
if [ "${MATH_ONLY:-0}" != "1" ]; then
echo "== header-race flow (issues 325 + 357) =="
race_rc=0
if maestro test --debug-output "$ROOT/artifacts/diag/maestro-header-race-325" "$ROOT/.maestro/flows/header-race-325.yaml"; then
  echo "== header-race flow PASSED =="
else
  echo "::error::header-race flow FAILED"
  race_rc=1
fi

echo "== header-race logcat verdict =="
adb logcat -d > "$ROOT/artifacts/diag/logcat-header-race.txt" 2>&1 || true
RACE_LOG="$ROOT/artifacts/diag/logcat-header-race.txt"
if grep -q 'child already has a parent' "$RACE_LOG"; then
  echo "::error::REPRODUCED issue 325: 'child already has a parent' found in logcat"
  grep -B 5 -A 25 'child already has a parent' "$RACE_LOG" | head -n 120 || true
  race_rc=1
else
  echo "no 'child already has a parent' in logcat"
fi
# Crash-stack frames only: the bare class name also appears in benign
# per-boot ViewManager warnings (ScreenStackHeaderConfigViewManager),
# which false-positived run 46863648224. The -6 stack carries
# ScreenStackHeaderConfig.onUpdate / ScreenStackHeaderConfig.kt frames.
if grep -qE 'ScreenStackHeaderConfig\.onUpdate|ScreenStackHeaderConfig\.kt' "$RACE_LOG"; then
  echo "::error::REPRODUCED issue 325: ScreenStackHeaderConfig crash frame found in logcat"
  grep -B 5 -A 25 -E 'ScreenStackHeaderConfig\.onUpdate|ScreenStackHeaderConfig\.kt' "$RACE_LOG" | head -n 120 || true
  race_rc=1
else
  echo "no ScreenStackHeaderConfig crash frame in logcat"
fi
# #357 (OPENCODE-MOBILE-7) sibling native state: the clipping
# detach/reattach bookkeeping failure. Crash-frame text only, never a
# benign boot warning.
if grep -q 'Invalid clipping state' "$RACE_LOG"; then
  echo "::error::REPRODUCED issue 357: 'Invalid clipping state' found in logcat"
  grep -B 5 -A 25 'Invalid clipping state' "$RACE_LOG" | head -n 120 || true
  race_rc=1
else
  echo "no 'Invalid clipping state' in logcat"
fi
if grep -q 'FATAL EXCEPTION' "$RACE_LOG"; then
  echo "::error::FATAL EXCEPTION found in logcat during header-race cycles"
  grep -B 5 -A 25 'FATAL EXCEPTION' "$RACE_LOG" | head -n 120 || true
  race_rc=1
else
  echo "no FATAL EXCEPTION in logcat"
fi
if grep -q 'Process cc.agentlabs.opencode.*has died' "$RACE_LOG"; then
  echo "::error::app process died during header-race cycles (PID not unchanged)"
  grep 'Process cc.agentlabs.opencode.*has died' "$RACE_LOG" | head -n 20 || true
  race_rc=1
else
  echo "no app process death in logcat (PID unchanged across cycles)"
fi
app_pid=$(adb shell pidof cc.agentlabs.opencode 2>/dev/null | tr -d '\r' || true)
if [ -n "$app_pid" ]; then
  echo "app process alive after header-race cycles: pid $app_pid"
else
  echo "::error::app process NOT alive after header-race cycles"
  race_rc=1
fi
if [ "$race_rc" -ne 0 ]; then
  rc=1
fi
fi

# LaTeX math (#361): MATH_ONLY=1 (math-361-e2e.yml) runs only this section.
# The flow asserts display a11y labels + literal fallback/currency and
# takes the screenshots judged for baseline/wrap/scroll; the logcat
# verdict below is the crash/ANR assertion for the inline-SVG-in-Text
# mount path on Android/Fabric. Second pass at fontScale 2.0 + dark mode
# for the scaling/theme proof (screenshots renamed between passes).
if [ "${MATH_ONLY:-0}" = "1" ]; then
  echo "== math flow (issue 361), fontScale 1.0 light =="
  math_rc=0
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-math-361" "$ROOT/.maestro/flows/math-361.yaml"; then
    echo "== math flow PASSED (fontScale 1.0) =="
  else
    echo "::error::math flow FAILED (fontScale 1.0)"
    math_rc=1
  fi
  find "$ROOT/artifacts/diag/maestro-math-361" -path "*takeScreenshot*" -name "math361-*.png" -exec cp {} "$ROOT/artifacts/screenshots/" \; 2>/dev/null || true
  for shot in "$ROOT"/artifacts/screenshots/math361-*.png; do
    [ -f "$shot" ] && mv "$shot" "${shot%.png}-fs10-light.png"
  done
  adb shell settings put system font_scale 2.0 || true
  adb shell cmd uimode night yes || true
  echo "== math flow (issue 361), fontScale 2.0 dark =="
  if maestro test --debug-output "$ROOT/artifacts/diag/maestro-math-361-fs20" "$ROOT/.maestro/flows/math-361-fs20.yaml"; then
    echo "== math flow PASSED (fontScale 2.0 dark) =="
  else
    echo "::error::math flow FAILED (fontScale 2.0 dark)"
    math_rc=1
  fi
  find "$ROOT/artifacts/diag/maestro-math-361-fs20" -path "*takeScreenshot*" -name "math361-*.png" -exec cp {} "$ROOT/artifacts/screenshots/" \; 2>/dev/null || true
  for shot in "$ROOT"/artifacts/screenshots/math361-*.png; do
    case "$shot" in *fs10*) ;; *) [ -f "$shot" ] && mv "$shot" "${shot%.png}-fs20-dark.png" ;; esac
  done
  adb shell settings put system font_scale 1.0 || true
  adb shell cmd uimode night no || true
  echo "== math logcat verdict =="
  adb logcat -d > "$ROOT/artifacts/diag/logcat-math.txt" 2>&1 || true
  MATH_LOG="$ROOT/artifacts/diag/logcat-math.txt"
  if grep -qE 'ANR in cc.agentlabs.opencode|Input dispatching timed out|FATAL EXCEPTION|Process cc.agentlabs.opencode.*has died|child already has a parent|Invalid clipping state' "$MATH_LOG"; then
    echo "::error::REPRODUCED crash/ANR during math flow"
    grep -B 5 -A 25 -E 'ANR in|FATAL EXCEPTION|has died|child already has a parent|Invalid clipping' "$MATH_LOG" | head -n 120 || true
    math_rc=1
  else
    echo "no ANR/fatal/process-death in logcat during math flow"
  fi
  if [ "$math_rc" -ne 0 ]; then
    rc=1
  fi
fi

exit $rc
