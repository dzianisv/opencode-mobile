#!/usr/bin/env node
/**
 * Halt / resume / complete a staged Play rollout (issue #230, design §2).
 *
 * WHY THIS EXISTS
 * ---------------
 * Since #230 a tag publish lands on the production track as a STAGED
 * rollout (status=inProgress, userFraction=0.20) instead of 100% at once.
 * Play has no "button" a workflow can press after the Sentry watch window —
 * moving the release halted -> inProgress -> completed is a Google Play
 * Developer API edit. This script performs exactly one such transition:
 *
 *   halt:     inProgress -> halted    (userFraction kept as-is)
 *   resume:   halted     -> inProgress (userFraction kept as-is)
 *   step:     inProgress -> inProgress (userFraction RAISED to --fraction,
 *             step-up only; #337 — the 20% -> 50% rung between resume
 *             and complete)
 *   complete: inProgress|halted -> completed (userFraction field REMOVED)
 *
 * The update sends back the COMPLETE Track object returned by tracks.get,
 * verbatim except the target release — a constructed single-release
 * payload would delete the other releases on the track (design §5) —
 * WITH ONE EXCEPTION (#296): on `complete` only, any OTHER release with
 * status `completed` and a numerically strictly lower versionCode is
 * OMITTED from the PUT payload, because Play allows at most one
 * `completed` release per track and rejects a payload carrying two
 * (400 "Only one completed release is allowed"). Omitting it removes it
 * from the track's active releases only — that is what completing to
 * 100% means. The bundle stays in Play and Play retains it as the
 * halt-fallback. See buildUpdatedTrack() below.
 *
 * TARGETING (fail-closed)
 * -----------------------
 * --version-code is REQUIRED on the production track: a halt/complete for a
 * versionCode that is no longer the track's staged release must fail, never
 * guess (design §2 supersede rule). Only on non-production tracks may it be
 * omitted, in which case the target is the track's single inProgress
 * release (0 or >1 candidates = fail). Play returns versionCodes as
 * strings, and matching compares AS STRINGS.
 *
 * COMMIT SAFETY
 * -------------
 * Any non-200 aborts before commit; the edit is left uncommitted and
 * expires — no partial state on Play. Commit pins
 * changesInReviewBehavior=ERROR_IF_IN_REVIEW (Google's default,
 * CANCEL_IN_REVIEW_AND_SUBMIT, is destructive and never used). After
 * commit, a NEW edit re-reads the track and asserts the target release's
 * live status/fraction equals the intended end state; a mismatch exits
 * non-zero (this is also what catches a halt held by managed publishing).
 *
 * --dry-run performs insert -> tracks.get -> tracks.update INSIDE the edit,
 * prints the resulting track payload, and abandons the edit WITHOUT
 * committing (server-validated targeting, no live effect, design §6).
 *
 * USAGE
 *   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON='<sa json>' \
 *     node scripts/play-rollout.mjs --action halt --track production --version-code 251
 *   ... --track alpha            (non-production: --version-code optional)
 *   ... --action step --fraction 0.5   (raise the staged fraction, step-up only)
 *   ... --dry-run                (validate inside an uncommitted edit)
 *
 * Auth copies scripts/play-version-share.mjs: self-signed JWT via
 * node:crypto (RSA-SHA256), token POST to sa.token_uri, env
 * GOOGLE_PLAY_SERVICE_ACCOUNT_JSON — one change: the JWT scope is
 * androidpublisher (the existing script uses the reporting scope).
 * Never prints the SA JSON, tokens, or Authorization headers.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const PACKAGE_NAME = process.env.PLAY_PACKAGE_NAME || "cc.agentlabs.opencode";
const API_BASE = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}`;

const ACTIONS = ["halt", "resume", "step", "complete"];
const TRACKS = ["production", "alpha", "beta", "internal"];
/** Valid source states per action (design §2). */
const VALID_FROM = {
  halt: ["inProgress"],
  resume: ["halted"],
  step: ["inProgress"],
  complete: ["inProgress", "halted"],
};
/** Intended end status per action. */
const END_STATUS = { halt: "halted", resume: "inProgress", step: "inProgress", complete: "completed" };

/**
 * Build the PUT payload for one rollout transition (#296).
 *
 * Pure: no I/O, no API calls. `targetVersionCode` is the resolved target
 * (the --version-code value, or the auto-resolved one on non-production
 * tracks); matching is BY STRING, as Play returns versionCodes as strings.
 *
 * Complete-action supersede rule (#296): on `complete` only, every OTHER
 * release with status `completed` and a maximum versionCode NUMERICALLY
 * strictly lower than the target's is omitted from the payload — Play
 * allows at most one completed release per track and rejects a payload
 * carrying two (400 "Only one completed release is allowed"). Ordering is
 * NUMERIC via Number() on the int64 versionCode strings (safe for values
 * ≤ 2.1e9); string comparison is for equality matching only, never for
 * ordering — lexicographically "99" > "165" and "1000" < "999".
 * Omitting a release removes it from the track's active releases only;
 * the bundle stays in Play and Play retains it as the halt-fallback.
 *
 * Fail-closed: if any other completed release has a versionCode numerically
 * equal to or newer than the target's, throws BEFORE any track update or
 * commit (insertEdit + tracks.get have already run; no track mutation
 * occurs). Also throws when the target's status is not a valid source for
 * the action (the VALID_FROM gate — e.g. completing an already-completed
 * target).
 *
 * Returns { updatedTrack, dropped } where `dropped` is the list of
 * superseded releases (name + versionCodes) for logging.
 *
 * Step action (#337): `fraction` is required iff action is "step" and
 * must satisfy 0 < fraction < 1 and fraction > the target's live
 * userFraction (step-up only). Step never omits releases — `dropped`
 * stays empty and a coexisting completed release is sent back verbatim,
 * same as halt/resume: only `complete` creates a second completed
 * release, so only `complete` needs the supersede drop/guard.
 */
export function buildUpdatedTrack(trackObj, targetVersionCode, action, fraction) {
  // Fraction contract (#337): required iff action is "step", rejected
  // otherwise. Bounds 0 < f < 1 — f = 1 is `complete`, so stepping to
  // 100% can never bypass the #296 supersede rule. Checked here (pure,
  // against server state below) and again pre-API in main().
  if (action === "step") {
    if (fraction === undefined) {
      throw new Error(`--fraction is required for action "step" — aborting, no commit`);
    }
    if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
      throw new Error(`fraction must be a finite number for action "step" (got ${String(fraction)}) — aborting, no commit`);
    }
    if (!(fraction > 0 && fraction < 1)) {
      throw new Error(
        `fraction ${fraction} is out of bounds: step requires 0 < fraction < 1 (fraction 1 is "complete") — aborting, no commit`,
      );
    }
  } else if (fraction !== undefined) {
    throw new Error(
      `fraction must not be provided for action "${action}" (only "step" takes a fraction) — aborting, no commit`,
    );
  }

  const releases = trackObj.releases || [];
  const target = releases.find((r) => (r.versionCodes || []).map(String).includes(String(targetVersionCode)));
  if (!target) {
    throw new Error(`no release with versionCode ${targetVersionCode} on the track — aborting, no commit`);
  }
  if (!VALID_FROM[action].includes(target.status)) {
    throw new Error(
      `cannot ${action} versionCode ${targetVersionCode}: release status is "${target.status}" (valid source: ${VALID_FROM[action].join(" | ")}) — aborting, no commit`,
    );
  }

  const targetCode = Number(targetVersionCode);
  if (Number.isNaN(targetCode)) {
    throw new Error(`target versionCode ${targetVersionCode} is not numeric — aborting, no commit`);
  }

  if (action === "step") {
    // Step-up only, compared against the target's LIVE userFraction from
    // tracks.get inside the edit (server state, never caller assertion).
    // Missing/non-numeric current fails closed — an inProgress release
    // always carries a numeric fraction on Play.
    const current = target.userFraction;
    if (typeof current !== "number" || !Number.isFinite(current)) {
      throw new Error(
        `cannot step versionCode ${targetVersionCode}: release has no numeric userFraction (got ${String(current)}) — failing closed, aborting, no commit`,
      );
    }
    if (fraction <= current) {
      throw new Error(
        `cannot step versionCode ${targetVersionCode} from fraction ${current} to ${fraction}: step is step-up only (new fraction must be > current; narrowing a rollout is "halt") — aborting, no commit`,
      );
    }
  }

  const updatedRelease = { ...target };
  updatedRelease.status = END_STATUS[action];
  if (action === "complete") delete updatedRelease.userFraction;
  if (action === "step") updatedRelease.userFraction = fraction;

  const dropped = [];
  const updatedReleases = [];
  for (const r of releases) {
    if (r === target) {
      updatedReleases.push(updatedRelease);
      continue;
    }
    if (action === "complete" && r.status === "completed") {
      const codes = (r.versionCodes || []).map(String);
      const maxCode = codes.length ? Math.max(...codes.map(Number)) : NaN;
      if (Number.isNaN(maxCode)) {
        throw new Error(
          `cannot complete versionCode ${targetVersionCode}: completed release "${r.name || "(unnamed)"}" versionCodes=${JSON.stringify(r.versionCodes)} has no numeric versionCode — aborting, no commit`,
        );
      }
      if (maxCode >= targetCode) {
        throw new Error(
          `cannot complete versionCode ${targetVersionCode}: track already holds completed release "${r.name || "(unnamed)"}" with versionCode(s) ${codes.join(", ")} (>= target) — a newer version was published over the staged one; aborting, no commit`,
        );
      }
      dropped.push(r);
      continue;
    }
    updatedReleases.push(r);
  }
  return { updatedTrack: { ...trackObj, releases: updatedReleases }, dropped };
}

function parseArgs(argv) {
  const out = { action: "", track: "", versionCode: "", fractionRaw: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--action") out.action = argv[++i] || "";
    else if (a === "--track") out.track = argv[++i] || "";
    else if (a === "--version-code") out.versionCode = argv[++i] || "";
    else if (a === "--fraction") out.fractionRaw = argv[++i] ?? "";
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/**
 * Strict fraction parse (#337): the WHOLE string must be a plain decimal
 * number — "0.5abc", "abc", "nan", "inf", "" all fail. Returns the number
 * or throws. Bounds are checked by the caller.
 */
function parseFraction(raw) {
  const text = String(raw).trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`--fraction must be a plain number such as 0.5 (got "${raw}")`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    throw new Error(`--fraction must be a finite number (got "${raw}")`);
  }
  return value;
}

function loadServiceAccount() {
  const raw =
    process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ||
    (process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_FILE
      ? readFileSync(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_FILE, "utf8")
      : "");
  if (!raw.trim()) {
    throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (or _FILE) is required");
  }
  const sa = JSON.parse(raw);
  if (!sa.client_email || !sa.private_key) throw new Error("service account JSON is missing client_email/private_key");
  return sa;
}

/** Mint an access token straight from the SA key (no googleapis dependency). */
async function getAccessToken(sa) {
  const scope = "https://www.googleapis.com/auth/androidpublisher";
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claim = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope,
    aud: sa.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign("RSA-SHA256").update(claim).sign(sa.private_key).toString("base64url");
  const res = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${claim}.${signature}`,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`token exchange failed (${res.status}): ${JSON.stringify(body).slice(0, 400)}`);
  return body.access_token;
}

/** One Android Publisher API call. Any non-200 throws — callers never commit after a throw. */
async function api(path, token, init = {}) {
  const res = await fetch(`${API_BASE}/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} failed (${res.status}): ${JSON.stringify(body).slice(0, 400)}`);
  return body;
}

async function insertEdit(token) {
  const edit = await api("edits", token, { method: "POST", body: JSON.stringify({}) });
  if (!edit.id) throw new Error("edits.insert returned no edit id");
  return edit.id;
}

async function getTrack(token, editId, track) {
  return api(`edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`, token);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // --- Validation, BEFORE reading credentials or any API call. ---
  if (!ACTIONS.includes(args.action)) {
    throw new Error(`--action must be one of ${ACTIONS.join("|")} (got "${args.action || "<empty>"}")`);
  }
  if (!TRACKS.includes(args.track)) {
    throw new Error(`--track must be one of ${TRACKS.join("|")} (got "${args.track || "<empty>"}")`);
  }
  if (args.track === "production" && !args.versionCode) {
    throw new Error(
      "--version-code is REQUIRED when --track=production (refusing to guess the staged release on production)",
    );
  }
  // Fraction contract, pre-API (#337): required iff step, strict numeric
  // parse, bounds 0 < f < 1 (f = 1 is `complete`). The builder re-checks
  // all of this against live server state inside the edit.
  let fraction;
  if (args.action === "step") {
    if (args.fractionRaw === undefined || args.fractionRaw === "") {
      throw new Error(`--fraction is required for action "step" (e.g. --fraction 0.5)`);
    }
    fraction = parseFraction(args.fractionRaw);
    if (!(fraction > 0 && fraction < 1)) {
      throw new Error(
        `--fraction ${fraction} is out of bounds: step requires 0 < fraction < 1 (fraction 1 is "complete")`,
      );
    }
  } else if (args.fractionRaw !== undefined) {
    throw new Error(`--fraction is only valid with --action step (got --action ${args.action})`);
  }

  const token = await getAccessToken(loadServiceAccount());

  // 1) Insert edit. 2) Read the track.
  const editId = await insertEdit(token);
  const trackObj = await getTrack(token, editId, args.track);
  const releases = trackObj.releases || [];

  // Find the target release.
  let target;
  let resolvedVersionCode;
  if (args.versionCode) {
    const matches = releases.filter((r) => (r.versionCodes || []).map(String).includes(args.versionCode));
    if (matches.length !== 1) {
      throw new Error(
        `expected exactly one release with versionCode ${args.versionCode} on track ${args.track}, found ${matches.length} — aborting, no commit`,
      );
    }
    target = matches[0];
    resolvedVersionCode = args.versionCode;
  } else {
    // Non-production only (production was rejected above): auto-find the
    // track's single inProgress release (design §2).
    const matches = releases.filter((r) => r.status === "inProgress");
    if (matches.length !== 1) {
      throw new Error(
        `no --version-code given and track ${args.track} has ${matches.length} inProgress releases (need exactly 1) — aborting, no commit`,
      );
    }
    target = matches[0];
    resolvedVersionCode = target.versionCodes && target.versionCodes.length ? String(target.versionCodes[0]) : "";
    if (!resolvedVersionCode) throw new Error("auto-found inProgress release has no versionCodes — aborting, no commit");
  }

  // Source state must be valid for the action.
  if (!VALID_FROM[args.action].includes(target.status)) {
    throw new Error(
      `cannot ${args.action} versionCode ${resolvedVersionCode} on track ${args.track}: release status is "${target.status}" (valid source: ${VALID_FROM[args.action].join(" | ")}) — aborting, no commit`,
    );
  }

  // 3) Build the updated track via the pure builder (#296): the COMPLETE
  // Track object from the GET, verbatim except the target release — plus,
  // on `complete` only, strictly-older completed releases are omitted
  // (Play allows at most one completed release per track). The builder
  // throws before any track update or commit if a newer completed
  // release is present.
  const originalFraction = target.userFraction;
  const { updatedTrack, dropped } = buildUpdatedTrack(trackObj, resolvedVersionCode, args.action, fraction);
  for (const d of dropped) {
    console.log(
      `play-rollout: superseding completed release "${d.name || "(unnamed)"}" versionCodes=${(d.versionCodes || []).join(", ")} — omitted from the PUT payload (Play allows at most one completed release per track)`,
    );
  }
  if (args.action === "step") {
    // Operator visibility only (#337 filed note): step carries no
    // newer-completed guard (parity with halt/resume — only `complete`
    // creates a second completed release), but say so out loud when a
    // newer completed release coexists with the stepped target.
    const targetCode = Number(resolvedVersionCode);
    for (const r of releases) {
      if (r === target || r.status !== "completed") continue;
      const codes = (r.versionCodes || []).map(Number).filter((n) => Number.isFinite(n));
      if (codes.length && Math.max(...codes) > targetCode) {
        console.log(
          `play-rollout: WARNING: newer completed release "${r.name || "(unnamed)"}" versionCodes=${(r.versionCodes || []).join(", ")} coexists with step target ${resolvedVersionCode} — stepping the older inProgress release anyway (explicit --version-code targeting)`,
        );
      }
    }
  }
  const putResponse = await api(`edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(args.track)}`, token, {
    method: "PUT",
    body: JSON.stringify(updatedTrack),
  });

  if (args.dryRun) {
    // Assert on the tracks.update RESPONSE (server-normalized track),
    // mirroring the post-commit readback: intended status, and for step
    // the intended fraction within 1e-9. No `play-rollout: action=` line
    // is printed here — the workflow parses that line to record the
    // rollout on the release, and a dry run must never trigger recording.
    const putTarget = (putResponse.releases || []).find((r) =>
      (r.versionCodes || []).map(String).includes(resolvedVersionCode),
    );
    if (!putTarget) {
      throw new Error(
        `DRY RUN VERIFICATION FAILED: versionCode ${resolvedVersionCode} not found in the tracks.update response on track ${args.track}`,
      );
    }
    if (putTarget.status !== END_STATUS[args.action]) {
      throw new Error(
        `DRY RUN VERIFICATION FAILED: tracks.update response has versionCode ${resolvedVersionCode} as "${putTarget.status}", expected "${END_STATUS[args.action]}"`,
      );
    }
    if (args.action === "step") {
      if (typeof putTarget.userFraction !== "number" || Math.abs(putTarget.userFraction - fraction) > 1e-9) {
        throw new Error(
          `DRY RUN VERIFICATION FAILED: tracks.update response fraction for versionCode ${resolvedVersionCode} is ${putTarget.userFraction}, expected ${fraction} (within 1e-9)`,
        );
      }
    } else if (args.action === "complete") {
      if (putTarget.userFraction !== undefined && putTarget.userFraction !== null) {
        throw new Error(
          `DRY RUN VERIFICATION FAILED: tracks.update response completed release ${resolvedVersionCode} still carries userFraction=${putTarget.userFraction}`,
        );
      }
    } else if (originalFraction !== undefined && putTarget.userFraction !== originalFraction) {
      throw new Error(
        `DRY RUN VERIFICATION FAILED: tracks.update response fraction for versionCode ${resolvedVersionCode} is ${putTarget.userFraction}, expected unchanged ${originalFraction}`,
      );
    }
    console.log(JSON.stringify(putResponse, null, 2));
    console.log(
      `play-rollout: DRY RUN — action=${args.action} track=${args.track} versionCode=${resolvedVersionCode} would become status=${END_STATUS[args.action]}${args.action === "step" ? `; would step fraction ${originalFraction} -> ${fraction}` : ""}${dropped.length ? `; superseded (omitted from payload): ${dropped.map((d) => `"${d.name || "(unnamed)"}" [${(d.versionCodes || []).join(", ")}]`).join(", ")}` : ""}; edit ${editId} abandoned WITHOUT commit`,
    );
    return;
  }

  // 4) Commit.
  await api(`edits/${encodeURIComponent(editId)}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`, token, {
    method: "POST",
    body: JSON.stringify({}),
  });

  // Post-commit verification: a NEW edit re-reads the live track and asserts
  // the target release's end state (design §2). Mismatch = loud failure.
  const verifyEditId = await insertEdit(token);
  const liveTrack = await getTrack(token, verifyEditId, args.track);
  const live = (liveTrack.releases || []).find((r) => (r.versionCodes || []).map(String).includes(resolvedVersionCode));
  if (!live) {
    throw new Error(
      `POST-COMMIT VERIFICATION FAILED: versionCode ${resolvedVersionCode} not found on track ${args.track} after commit`,
    );
  }
  // For step the intended fraction is the REQUESTED fraction (#337);
  // for halt/resume it is the unchanged pre-action fraction.
  const intendedFraction = args.action === "complete" ? undefined : args.action === "step" ? fraction : originalFraction;
  if (live.status !== END_STATUS[args.action]) {
    throw new Error(
      `POST-COMMIT VERIFICATION FAILED: versionCode ${resolvedVersionCode} on track ${args.track} is "${live.status}", expected "${END_STATUS[args.action]}"`,
    );
  }
  if (args.action === "complete") {
    if (live.userFraction !== undefined && live.userFraction !== null) {
      throw new Error(
        `POST-COMMIT VERIFICATION FAILED: completed release ${resolvedVersionCode} still carries userFraction=${live.userFraction}`,
      );
    }
    // #296: the live track must hold exactly one completed release — the target.
    const liveCompleted = (liveTrack.releases || []).filter((r) => r.status === "completed");
    if (
      liveCompleted.length !== 1 ||
      !(liveCompleted[0].versionCodes || []).map(String).includes(resolvedVersionCode)
    ) {
      throw new Error(
        `POST-COMMIT VERIFICATION FAILED: track ${args.track} holds ${liveCompleted.length} completed release(s) after completing ${resolvedVersionCode}, expected exactly one (the target)`,
      );
    }
  } else if (args.action === "step") {
    // Epsilon compare (#337): the intended fraction is the parsed CLI
    // number and Play may round-trip floats; 1e-9 sits far above double
    // round-trip error and far below real fraction granularity (>= 0.01).
    if (typeof live.userFraction !== "number" || Math.abs(live.userFraction - intendedFraction) > 1e-9) {
      throw new Error(
        `POST-COMMIT VERIFICATION FAILED: versionCode ${resolvedVersionCode} fraction is ${live.userFraction}, expected ${intendedFraction} (within 1e-9)`,
      );
    }
  } else if (intendedFraction !== undefined && live.userFraction !== intendedFraction) {
    throw new Error(
      `POST-COMMIT VERIFICATION FAILED: versionCode ${resolvedVersionCode} fraction is ${live.userFraction}, expected ${intendedFraction}`,
    );
  }

  console.log(
    `play-rollout: action=${args.action} track=${args.track} versionCode=${resolvedVersionCode} status=${live.status} fraction=${args.action === "complete" ? "none" : (live.userFraction ?? "none")}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`play-rollout: ${err.message}`);
    process.exit(1);
  });
}
