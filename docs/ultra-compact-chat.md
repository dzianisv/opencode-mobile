# Ultra-compact chat mode

Design for issue #360: collapse a sequence of assistant messages that
produced no output into one summary row, so the thread highlights only
user messages and the assistant messages that actually said something.
Follow-up to #320 (compact chat modes, PR #352, shipped v0.4.32; see
`docs/chat-display-modes.md`). Status: implemented in the Stage 3 PR for
#360 (pure collapse module + reducer, fourth picker mode with i18n ×5,
SequenceRow + list wiring; slices 1–3 of §6). Slice 4 (release notes,
close #360 with the shipped version) remains the release act. This doc
stays the behavior spec; `docs/chat-display-modes.md` is the short
current-state summary.

Wireframes: `docs/wireframes/ultra-compact-360/` (f1, f2, f3a, f3b, f4, f5, f6, f7 — SVG source;
descriptions in §5).

## 1. Problem and evidence

Reporter feedback on #320 (asterbini, 2026-12-16, quoted on #360):

> I like the compact visualization. Would it be possible to add an even
> compacter version, where a sequence of Assistant messages with no
> outputs is collapsed? This way the thread will highlight only user
> messages and final Assistant messages describing the task completion.
> This would make browsing the conversation a lot easier.

Why the shipped modes do not already solve this: #320 grouping is
**per message**. In OpenCode an agent turn is many assistant messages
(one per step); most steps carry only reasoning + tool parts and no text.
In Messages Only each such step still renders a full bubble — role
header, model tag, timestamp, tokens/cost footer — plus its activity
chip. A 30-step task is therefore ~30 headers and 30 chips between the
user's message and the final answer. Compact has the same per-message
floor (one group row per step, and 1–2-action steps render cards
directly). The unit the reporter wants collapsed is the **sequence**,
which no current mode can express.

User: an existing Compact/Messages Only user browsing a long session on
a phone to re-find what was asked and what the agent concluded. The
problem's own words are the quote above; no separate keyword/review
mining was done for this incremental follow-up (discovery gap, recorded
rather than filled: competitor study and Play-review mining from the
product-prd discovery procedure were skipped because this is a
same-surface extension requested verbatim by a current user, not a new
product or flow).

## 2. Current state (main `03a7ef0`, v0.4.34)

- Setting: `chatDisplayMode: "full" | "compact" | "messages"`
  (`ChatDisplayMode` in `src/lib/settings-merge.ts`; the valid-value list
  exists twice — `settings-merge.ts` and `app/(tabs)/settings.tsx` —
  and the picker labels live in `settings.chat.display.modes.*` in five
  locale catalogs: en, zh-Hans, ru, ja, ar). `resolveChatDisplay`
  resolves fresh installs to `compact`, upgrades without the key to
  `full` + one-time hint, and a stored valid value wins. A stored
  invalid value falls through to the `full` + hint-armed branch and is
  overwritten on load (`persistNow`).
- Rendering: grouping is render-level inside `MessageBubble`
  (`activityPresentation` / `summarizeActivity` in
  `src/lib/chat-activity-group.ts`, pure and unit-tested; `ActivityGroup`
  renders the group row/chip and the never-hidden error blocks).
  FlatList row identity is per message (`buildMessageRows` in
  `src/lib/list-layout.ts`, #262): row wrappers, the measured-height
  cache, layout-table offsets, per-row height estimates, and
  `navigableIds` (#214) are all keyed by message id. Expansion state is
  a screen-level in-memory set keyed by message id. The list is
  inverted (newest first); rows are built oldest-first and reversed.
- A message renders, in order: header (role, model, Select text / Edit),
  timestamp, image attachments, file-placeholder `StubRow`s, reasoning,
  text parts (Markdown for assistant), activity (direct cards or
  `ActivityGroup`), dropped-parts row with Load affordance (#331),
  run-level `message.error` block, tokens/cost footer. The eight
  unrendered part types (snapshot, patch, step-start, step-finish,
  subtask, retry, compaction, agent) render nothing and are uncounted.
- Hard constraints inherited: errors are never hidden in any mode (#320
  AC4 — collapsed groups render one full error block per failed tool;
  run-level errors render as before); session data, SSE, and the
  Select-text sheet never change with the mode; bounded rendering
  (#331 byte-bound stubs/hydration, #335 text bounds, #345 mount
  windows — failed cards always mount); #262 list-metric stability
  (no per-token identity churn, no estimate drift).

## 3. Decision summary

| Question | Decision |
|---|---|
| Shape | A **fourth mode**, `ultra` ("Ultra Compact"), added to the existing Chat display picker. Not a change to Messages Only, not a modifier toggle. |
| What collapses | A run of **≥2 consecutive collapsible assistant messages** (§4.1) becomes one sequence summary row. A lone collapsible message renders exactly as in Messages Only. |
| What never collapses | User messages; any assistant message with visible text, a visible file/image, a stub/dropped-parts hydration affordance, a failed tool, or a run-level error. An error **splits** the sequence; it is never inside a collapsed row. |
| Expanded form | Tapping the row expands it in place to the member messages rendered **exactly as Messages Only** (header + chip per message, each chip expandable as today). Two levels, no new card rendering. |
| Live tail | A sequence containing the streaming message shows a live summary row (running tool title + counts, updating in place), like the #320 group row. When the streaming message gains visible text it leaves the sequence and renders as a normal bubble. |
| Defaults | Unchanged: fresh installs `compact`, upgrades `full` + existing one-time hint. The hint is **not** re-armed and does not mention Ultra Compact in v1. |
| Data | Display only. No session/SSE/store change, no new retention; collapsed content stays fully inspectable via expansion and Select text. |

### Options considered

- **A. Fourth mode `ultra` (chosen).** Existing modes render exactly as today
  (regression-gated, AC2; #360 acceptance), the picker already exists, persistence and
  the `chat_display_mode_changed` analytics event extend by one value.
  Cost: one more picker row and a list-level grouping layer (§6).
- **B. Redefine Messages Only to collapse sequences (rejected).** It
  silently changes behavior for every current Messages Only user and
  breaks the #320 contract that mode was approved under; the reporter
  asked for an *additional, even compacter* version.
- **C. Modifier toggle ("Collapse empty steps") orthogonal to mode
  (rejected).** Creates a 3×2 matrix where Full+collapse and
  Compact+collapse have no clear meaning, doubles the test surface, and
  needs a second setting + migration. The request is a point on the
  existing density scale, not an orthogonal axis.
- **D. Hide intermediate assistant text too, keeping only the final
  message per turn (rejected for v1).** Text is output: intermediate
  narration carries questions to the user, decisions, and partial
  results. Hiding it risks burying the one message that needed a reply.
  Recorded as a possible v2 only if users ask after v1 ships; the
  sequence definition in §4.1 is written so that extension is additive.

## 4. Behavior spec

### 4.1 Collapsible message

An assistant message is **collapsible** iff all of these hold:

1. No visible text and no text hydration affordance: no `text` part
   with non-whitespace `text`, and no text part carrying `truncated`
   metadata at all (stub or not — a non-stub truncated part still
   renders a truncation marker + Load row today, and a stub renders a
   `StubRow`; hiding either strands the Load action, #331).
2. No visible file surface: no image file part (`file` + image mime +
   url) and no file placeholder (`file` without url + `truncated`) —
   the same predicates `MessageBubble` uses today.
3. No failure: no tool part with `state.status === "error"`, and no
   `message.error?.message`.
4. No dropped-parts affordance: `droppedCount` for the message is 0
   (the dropped-parts row carries a Load action; same reasoning as 1).
5. No reasoning hydration affordance outside a chip: if the message's
   activity count is 0 (no tool parts and no reasoning part with
   `text.length > 0` — the shipped `summarizeActivity` definition,
   whitespace-only reasoning counts), no reasoning part may carry
   `truncated` metadata, because at count 0 the reasoning renders on
   the direct path outside any chip and its `StubRow` would be hidden.
   With activity ≥1, truncated reasoning is safe: it renders inside
   the member's chip on expansion with its Load action threaded
   through, exactly as in Messages Only today.
6. Activity count may be zero. Zero-activity assistant messages **are**
   collapsible — they are the emptiest case of "no outputs" — and
   contribute 0 to the action count (copy table in §4.3).

Truncated-part table (verified against `MessageBubble`/`ActivityGroup`
predicates; "blocks" = makes the message non-collapsible):
text + truncated (stub or not) → blocks (§4.1.1); file without url +
truncated (placeholder) → blocks (§4.1.2); reasoning + truncated at
activity 0 → blocks, at activity ≥1 → collapses (including empty-text
reasoning with activity from tools only: the chip renders its
`StubRow`, or `ReasoningBlock` header whose expanded marker row
carries Load full — verified in `ActivityGroup`/`ReasoningBlock`),
Load reachable via expansion + chip (§4.1.5, exact fixture in AC5); tool + truncated (stub or not) → collapses,
its card's Load row is reachable via expansion + chip exactly as in
Messages Only; image file, non-image file with url (truncated or
not), the eight unrendered part types (snapshot, patch, step-start,
step-finish, subtask, retry, compaction, agent, truncated or not),
and `message.finish` render no Load affordance today — image files with a url block via §4.1.2 visibility (an image file
with neither url nor `truncated` renders nothing and does not
block), the rest never block.

Reasoning text does **not** block collapsing: reasoning is activity in
#320's model, already folded behind the chip in Messages Only. Tokens,
cost, model tag, and timestamp do not block collapsing; they are
per-message chrome the row replaces (aggregate duration is shown;
aggregate tokens/cost are not — see §5 copy; the values remain visible
on expansion).

### 4.2 Sequence formation

- Sequences form over the **visible** message list after the existing
  revert filter and duplicate-id guard (`buildMessageRows` keep
  predicate), in oldest-first order. A sequence is a maximal run of
  ≥2 consecutive collapsible assistant messages. Any non-collapsible
  message (user, text-bearing, error, stub, …) breaks the run.
- A run of exactly 1 renders as today in Messages Only (bubble + chip).
  Collapsing one message into a row saves nothing and would hide its
  header for no gain.
- Formation is a pure function over **oldest-first** message rows
  (§6) with an explicit cache, mirroring `buildMessageRows`: **every**
  display row — message wrappers included, cached by input-row
  identity — is referentially stable (`===`) across recomputations
  while its inputs are unchanged, so a streamed token in another
  message does not mint new row objects or re-summarize unchanged
  sequences (#262). Cached sequence validity is checked element-wise:
  member message/parts identities **and each member's dropped count**
  (a member whose `droppedCount` goes 0 → >0 exits the sequence even
  if its parts identity is unchanged). Message-wrapper validity
  likewise includes that message's dropped count, so a plain message
  whose count toggles re-renders its dropped-parts Load row. Per-member summaries are
  memoized in a `WeakMap` keyed by parts-array identity, so entries
  are garbage-collected with the parts — no unbounded Map.
- Paging older history can extend a run at its oldest edge, and a
  streaming message gaining text can shrink a run at its newest edge.
  Both are ordinary membership changes; the row re-renders in place.
  Expansion state is keyed by the **oldest member's message id**
  (`seq:{id}` — keying by newest member would break on every streamed
  step, the common case). When paging prepends an older member the key
  changes and expansion/anchor/nav migrate via overlap (§6); split and
  merge inheritance is defined in §6.

### 4.3 Summary row (collapsed)

One row, visually a sibling of the #320 group row (same surface, radius,
chevron), full bubble width, no role header:

- Primary line, completed: `✓ {steps} steps · {actions} actions · {duration} ›`
  (`duration` omitted when timing is missing, per #320 rules; singular
  forms: "1 step" cannot occur — runs are ≥2 — but "1 action" can).
- Aggregation arithmetic: `actions = Σ` member activity counts
  (`summarizeActivity.count` per member — reasoning counts **once per
  member** however many reasoning parts it carries; categories are
  exclusive per tool part, unnamed tools count toward actions only).
  Multiple-reasoning-parts fixture in AC3.
- Sub-line: category counts across all members using the existing
  `summarizeActivity` categories: `{e} edits · {c} commands · {r} reads · thinking`,
  zero categories omitted, exactly as the Compact group sub-line.
  Aggregation is the sum over members; reasoning counts once **per
  member message** (each step's thinking is a step), matching how the
  per-message chips would have counted. If every category is zero
  (all-uncategorized tools, no reasoning) the sub-line is omitted
  entirely and the row is single-line height.
- Copy table: actions ≥1 → primary line as above; actions = 0 (run of
  zero-activity messages) → `✓ {steps} steps · no actions ›`, no
  sub-line. "1 action" singular; steps is always ≥2 so no singular.
- Duration: latest activity end − earliest activity start across all
  members' **timed** activity parts, formatted by
  `formatGroupDuration`. Partial timing (some members/parts untimed)
  computes the span over the timed subset — the same rule
  `summarizeActivity` applies within one message. Omitted only when
  aggregate `firstStart` or `lastEnd` is missing, or
  `lastEnd < firstStart` (negative span → omitted, matching shipped
  `summarizeActivity`, which derives the bounds independently:
  `firstStart` = min part start, `lastEnd` = max part end, start-only
  and end-only parts each contribute their one bound; never
  estimated). To make this and the live running-tool rule
  computable, `ActivitySummary` gains `firstStart`, `lastEnd`, and
  `runningStart` (start time of the named running tool); the collapse
  module aggregates those, it does not re-derive timing from parts.
- Live (definition in §4.5): primary line names the latest-started
  running tool across members, else "Working…", with the live counts —
  mirroring the #320 live group row:
  `{running title} · {steps} steps · {actions} actions so far`. The ✓
  is replaced by the same running indicator the group row uses
  (drawn as `●` in f3a/f6). The
  category sub-line shows on live and live-expanded rows exactly as on
  completed rows (f3a). Running-tool selection aggregates each member
  summary's `runningTitle`/`runningStart`: latest start wins, ties go
  to the later member (then later part, per shipped code), a missing
  start counts as 0 (shipped `summarizeActivity` behavior). The
  running title truncates to one line with ellipsis; the primary line
  never wraps, so row height depends only on sub-line presence and
  font scale (§6 estimate).
- The row is a button. Accessibility label formulas (composed from
  plural keys, §4.6; `accessibilityState={{expanded}}` always set):
  completed collapsed/expanded, actions ≥1:
  `"{steps} steps, {actions} actions, {collapsed|expanded}"`;
  completed, actions = 0: `"{steps} steps, no actions, {state}"`;
  live collapsed/expanded: `"Working, {steps} steps so far,
  {collapsed|expanded}"`. The expanded header carries the expanded
  formula; "Show more steps" is labeled
  `"Show more steps, {remaining} more"`. Minimum 44pt touch target
  (also for the expanded header and "Show more steps"), chevron
  indicates expandability (not color-only). Primary line and sub-line
  are each single-line. Implementable layout: the primary line is a
  flex row of separate segments. Completed row: [indicator `✓`]
  [counts] [duration] [chevron `›`/`⌄`]. Live row: [indicator `●`]
  [running title, `flex: 1`, tail ellipsis, minimum width 48dp]
  [counts] [chevron] — **no duration segment on live rows**.
  Separators (`·`) belong to the following segment's prefix, so
  hiding duration or ellipsizing the title never leaves a dangling
  or duplicated separator; AC11 measures these exact segments. Overflow priority, implemented by measuring segment
  widths against the inner text width — counts/duration widths are the
  segments' intrinsic (unconstrained) widths, never the laid-out
  already-shrunk width, and the indicator segment is budgeted: title
  ellipsizes first; if
  counts+duration still exceed the width, the duration segment hides;
  counts ellipsize last. Completed rows have no title segment: counts
  is `flex: 1`, duration and chevron follow. Base font size 13dp,
  capped scale 1.3× (effective 16.9dp max); numbers use locale
  grouping via `formattedCount` (§4.6), duration reuses shipped
  `formatGroupDuration` output unchanged. AC11 fixtures (360dp screen,
  16dp screen margin, 328dp row, 12dp row padding, 20dp chevron →
  ~284dp inner text width; 2× system font capped 1.3×): completed en
  f1 copy "14 steps · 87 actions · 3m 12s" counts+duration fully
  visible; completed ru/ar large-count equivalents of "128 steps ·
  1,024 actions · 12m 34s" counts fully visible, duration may drop;
  live f3a copy title ellipsizes, counts fully visible. Layout
  assertion measures segment widths; fully-visible is claimed for
  these fixtures, not unboundedly. The sub-line is one
  Text with tail ellipsis (it is category counts; tail categories
  ellipsize first). Row, header, and "Show more steps" text cap font
  scaling at 1.3× (`maxFontSizeMultiplier`), and estimates use the
  capped scale — that is what makes counts fully visible and the
  line count exact at any system font scale (AC11: 360dp-wide device,
  2× system font, f1 copy).

### 4.4 Expanded state

- Tap toggles expansion in place (sequence expansion lives only in
  reducer state keyed `seq:{oldestId}`; member chips in a separate
  screen-level set keyed `msg:{messageId}` — **one key function in
  all modes**: the shipped bare-id chip
  keys migrate to `msg:{id}` in the same change, so chip expansion is
  shared across mode switches (AC6) and ids cannot collide
  (collision case in AC3); AC2's unmodified-suite rule exempts the
  key-format assertions this touches. Resets on app restart,
  collapsed is always the initial state — same lifecycle as #320
  group expansion).
- Expanded, the row shows a slim header line (≥44pt, tap to collapse):
  completed header copy is the collapsed copy **without** `✓`
  (`{steps} steps · {actions} actions · {duration} ⌄`, duration
  omitted when unavailable, actions = 0 reads
  `{steps} steps · no actions ⌄`); live header retains `●` and the
  §4.5 live copy. Sub-line included when present, both cases.
  followed by each member message rendered **exactly as Messages Only**
  renders it today — header, chip, error blocks (none can exist by
  §4.1), Select text, timestamps, tokens footer. Each member's chip
  expands via the existing per-message expansion set; no new rendering
  path for cards, reasoning, or stubs.
- Mount bounds: collapsed sequence mounts **zero** tool cards
  (strictly better than Messages Only). Expanded mounts member bubbles
  in windows of **20** (`Show more steps ({remaining} more)` mounts
  another 20, same pattern as `visibleToolCards` #345) — a 100-step
  sequence never mounts 100 bubbles inside one FlatList cell in one
  commit. Completed sequences window from the oldest member. **Live
  sequences window from the newest end**, so a live **newest** member
  is mounted within the 20 bound and its chip updates in place
  (§4.5). Scope of the guarantee: newest member live + retained tail
  anchor. A stale-live middle member, or a retained head anchor from
  a completed expansion re-expanded while live, does not guarantee
  the live member is mounted (summary row still shows progress);
  AC7 covers both exclusions.
  "Show more steps" then mounts older batches above — the control
  sits between the header and the first mounted member for
  tail-anchored rows, and below the last mounted member for
  head-anchored rows, so mounting never jumps content past the tap
  point. **Live appends slide the tail window**: when a new member
  appends to a tail-anchored expanded sequence whose mounted count is
  at the window target, the oldest mounted member unmounts (its chip
  expansion state is retained in the screen-level set) and mounted
  count stays at target; the "Show more steps" remaining count is
  total members − mounted count, recomputed on every membership
  change. A head-anchored sequence (expanded while completed) that
  later gains a streaming member does **not** re-anchor (§4.4 anchor
  rule), so if it has >20 members the live member may sit behind
  "Show more steps" — the always-mounted guarantee applies only to
  sequences expanded while live; the collapsed/live summary row still
  shows running progress either way. The anchor is fixed at expansion time (live → tail,
  completed → head) and does **not** re-anchor when the sequence
  completes or gains a streaming member while expanded. Re-expansion
  after collapse **keeps the retained anchor** (a formerly-live
  tail-anchored sequence re-expands tail-anchored even if now
  completed) — anchor resets only with the state lifecycle (§6
  pruning/session reset), never on collapse. Paging extension
  preserves window target like split/merge (no reset); the reconcile
  clamp (§4.4) is the only target adjustment. **Mode-switch
  persistence:** expansion state, anchor, and window target all
  survive leaving and returning to Ultra within the same session
  screen (screen-level state, pruned only per §6); mounted count
  re-stages from ≤20 on return. Repeated mode switching is therefore
  idempotent in visible state (AC12, measured after staging settles,
  §6). Membership changes while switched out of Ultra are reconciled
  on re-entry against the last ultra index, applying the same
  split/merge/prune rules — state is not silently dissolved. The
  reconcile logic is a pure reducer in `chat-sequence-collapse.ts`,
  unit-tested directly (AC8/AC9 test surface):
  `sequenceStateReducer(state, event) → state` where state is
  `{mode, mountedCells: Set<seqKey>, sequenceIndex, lastUltraIndex,
  sequences: Map<seqKey, {expanded, windowAnchor, targetWindowCount,
  mountedCount, total, live}>, anchor, nav}` where `sequenceIndex` /
  `lastUltraIndex` are **ID-only** (ordered message ids, a
  per-message `collapsible` boolean, + per-sequence
  key/member-ids/total/live — never message/part objects, so no new
  retention, §3/§4.7; the boolean is what lets assignment distinguish
  a lone collapsible blocker from an exited non-collapsible member), updated by `membership` and `modeEnter`;
  anchor/nav `{memberId, rowKey, prevId, nextId, anchoredInUltra}` or null (prev/next = adjacent **message** ids in oldest-first message order in every mode, captured at update time, ID-only). Initial state: mode = the
  stored setting, empty maps/sets/indexes, anchor/nav null. Events:
  `membership(nextIndex)`, `toggle(key)`, `showMore(key)`,
  `stagingTick(key)`, `cellMounted(key)` / `cellUnmounted(key)`,
  `modeEnter(nextIndex)` / `modeExit(toMode)`,
  `anchorUpdate(memberId, rowKey, prevId, nextId)` /
  `navUpdate(memberId, rowKey, prevId, nextId)` (neighbors captured by
  the caller from the current list, in every mode)
  (valid in every mode), `sessionReset(mode)`. Event effects:
  toggle expanding creates the entry from `sequenceIndex` if absent,
  sets `windowAnchor` from the live flag (first expansion only;
  retained otherwise), clamps target, and synchronously mounts
  `min(20, target, total)` **only if the cell is mounted** (otherwise
  mountedCount stays 0 until `cellMounted`); toggle collapsing resets
  `mountedCount` to 0. `cellMounted` on a collapsed sequence only
  records the cell (mountedCount stays 0, no pre-staging); on an
  expanded sequence it synchronously mounts `min(20, target, total)`
  then staging ticks (once per frame, requestAnimationFrame, gated
  on expanded + ultra + cell mounted; scheduling derived from state,
  deduplicated per key) mount the rest. Duplicate `cellMounted` /
  `cellUnmounted` events are no-ops. Normal `cellUnmounted(key)`
  removes the key from `mountedCells` and zeroes `mountedCount`
  (unknown/migrated old keys no-op). Pruning removes dissolved
  keys from `mountedCells` too — dissolve→reform with the same key
  requires a fresh `cellMounted` before staging (tested).
  Repeated `membership` with an unchanged index is a no-op (no
  staging bypass). Initial population: the screen dispatches
  `membership(currentIndex)` once on mount/session reset before any
  toggle. "Newly mounting" on merge is relative to the winner's cell:
  members previously mounted only in the loser's cell count as newly
  mounting. `modeEnter`
  clears `mountedCells`/mounted counts, reconciles membership against
  `lastUltraIndex` (assignment → present-member anchor/nav
  mapping → absent-member fallback → pruning, that order everywhere). `modeExit(toMode)` records
  `lastUltraIndex`, zeroes mounted counts, **clears `mountedCells`**
  (symmetric with `modeEnter`; `cellUnmounted` is also valid in every
  mode as a backstop), sets mode, and maps
  anchor/nav `rowKey` from `seq:{id}` to `msg:{oldest member}`
  (memberId retained, §6). `modeEnter` mapping/fallback recomputes
  `prevId`/`nextId` from `nextIndex`. Round-trip test: anchor on a
  non-oldest member, assert rowKey/counter in both modes. `membership`
  applies the same reconciliation order (assignment → present-member
  mapping → absent-member fallback → pruning), mounting only if mode =
  ultra and cell mounted; mounted-cell identity does not migrate on key change (above). `showMore(key)` is gated on expanded + ultra + cell
  mounted + `mountedCount = target < total`, else no-op; it raises
  target by 20 (capped at total) and synchronously mounts up to +20.
  `stagingTick(key)` mounts the §4.4 increment if gated on, else
  no-op. Mode is normalized at every entry point: initial state,
  `sessionReset(mode)`, and `modeExit(toMode)` store `"ultra"` iff the
  given mode is ultra, else `"other"`. `modeExit` is a no-op unless current mode is ultra **and**
  normalized `toMode` is `"other"` (reducer test). Initial
  `membership` dispatch happens only when mode = ultra (otherwise the
  index is built on `modeEnter`). Index updates: `sequenceIndex` by
  `membership`/`modeEnter`; `lastUltraIndex` by `modeExit` only.
  Invalid/unknown keys are no-ops. Events while mode ≠ ultra
  are no-ops except `modeEnter`, `anchorUpdate`/`navUpdate`,
  `cellUnmounted`, and `sessionReset`. Dispatch protocol:
  `modeEnter`/`modeExit` dispatch only on ultra-boundary crossings
  (`modeEnter` while already ultra is a no-op; non-ultra→non-ultra
  switches dispatch nothing and `state.mode` tracks only
  ultra-vs-not, stored as `"ultra"` or `"other"`); `membership`
  dispatches on index change while ultra; session change dispatches
  `sessionReset` then `membership`.
  Wiring order is pinned: the screen dispatches
  `membership`/`modeEnter`/`sessionReset` synchronously during render
  (render-phase state adjustment) before ultra cells mount.
  `mountedCells` holds **confirmed** React mounts only. The case
  split is **pre-transition cell existence**, not key equality: if
  the resulting run's key was in `mountedCells` before the transition
  (same-key split, older-winner merge, and newer-winner merge onto
  the older sequence's already-mounted cell — React does not remount
  it, so no `cellMounted` will fire), the confirmed mount is retained
  and the transition-subset rule below applies, with "newly mounting"
  counted against the subset previously mounted in **that** cell
  (members mounted only in the winner's cell count as newly
  mounting). If the resulting key's cell was not mounted (paging
  prepend, oldest exit to a new key, mode re-entry), `mountedCount`
  resets to 0 until `cellMounted(newKey)` confirms it (mounting at
  most 20, then staging). AC9 asserts `mountedCount` immediately
  after the event and after `cellMounted` for paging prepend, oldest
  exit, same-key split, older-winner merge, newer-winner merge
  (older cell mounted, no remount event), and mode re-entry. There is
  no pending set: `cellMounted` for an unknown key is a no-op, and
  `modeEnter` clears `mountedCells` outright (render-phase dispatch
  guarantees cells mount after it). Merge mountedCount follows the
  pre-transition cell-existence rule above. `sessionReset(mode)` clears
  everything and sets mode. All state resets on app restart, session-screen unmount,
  and session-id change. Window
  count is retained across collapse/re-expand, but remounting is
  capped at +20 member bubbles per commit (the rest mount in
  subsequent commits) so re-expansion never spikes past the AC9
  bound. Window state is **screen-level** (keyed by sequence key, like
  expansion), never component-local, so FlatList virtualization
  unmount does not reset it; on cell remount the same staged rule
  applies (mounted count restarts at ≤20 and stages up to the target,
  +20 per commit, cancellable by collapse/mode switch/key change).
  The mounted subset is always the **anchor-end** `mountedCount`
  members (newest for tail, oldest for head), so within the
  guaranteed scope (tail-anchored, live member newest) the live
  member is mounted throughout staging. Invariant after every event:
  `mountedCount = 0` when collapsed or cell-unmounted, else
  `0 ≤ mountedCount ≤ min(targetWindowCount, total)` (shrink below
  mounted clamps mountedCount down to that bound). On a **confirmed-
  mounted** membership transition (resulting key's cell already
  mounted), **expanded entries only** (collapsed/no-entry stays 0),
  the reducer — not a cell effect — computes the largest anchor-end
  subset of size ≤ `min(targetWindowCount, total)` whose **newly
  mounting** members number at most 20 and sets `mountedCount` to
  that subset's size (collapsed-merge and target-capped-merge
  fixtures in AC9); staging ticks then raise it by ≤20. This rule
  applies only to sequences whose membership/key changed — unrelated
  membership events never advance staging. Sequences whose resulting cell was not mounted sit at
  `mountedCount = 0` until `cellMounted` (above), so no carried
  count ever mounts wholesale.
  AC9 tests merge (both winners), split, paging prepend, oldest
  exit, shrink-below-mounted, and mode re-entry transitions. State
  distinguishes `targetWindowCount` (retained) from
  `mountedCount` (current commit). One **reconcile step** runs after
  every membership/state change: state entries are created at first
  expansion (never at formation); initial target is 20 and reconcile
  floors it at 20: `target = min(max(target, 20), max(total, 20))`
  capped at total for mounting — a sequence expanded at 2 steps and
  grown to 34 windows 20 with 14 remaining, never a permanent
  2-member window. Above 20, a target clamped down by a shrunk total
  does not regrow when total regrows — only "Show more steps" raises
  it, by 20, capped at total; staging mounts
  `min(20, min(target,total) − mountedCount)` per commit whenever
  `mountedCount < min(target, total)` (including top-up after a
  mounted member exits, never overshooting target); excess unmounts
  from the anchor-opposite end whenever `mountedCount > target`.
  "Show more steps" is visible only when
  `mountedCount = target < total`, remaining = total − mountedCount;
  during staging it is hidden. Opening a completed member's chip windows its non-failed
  cards via `visibleToolCards` as today; opening the **live** member's
  chip mounts its cards unwindowed, which is shipped behavior for the
  streaming message in every mode and is not changed here.
- Collapsing returns to the summary row; member chip expansion state is
  retained in the existing set, so re-expanding restores it.

**Invariant:** in Ultra Compact, every `MessageBubble` — final answer,
lone step, error bubble, expanded member — renders with Messages Only
semantics. Implementation: `activityPresentation("ultra", count)`
returns `"chip"` explicitly (today it would fall through to `"direct"`,
i.e. Full rendering), and the session screen never passes `"ultra"`
into a bubble. There is no surface in ultra that renders direct cards
except an expanded member chip, exactly as in Messages Only.

### 4.5 Live streaming and turn boundaries

"Live" for a sequence row means: any member is streaming by the
shipped definition (`!message.time.completed`) **or** any member has a
running tool. Both cases show the same live copy, indicator, and
accessibility label; expanded members render as Messages Only either
way (a completed member with a running tool shows its chip's live
title, as shipped). A stale historical message that never completed —
including one in the middle of a historical sequence — therefore makes
its row permanently live, exactly as it renders live in every mode
today; ultra inherits that rather than inventing a second definition.

- While the agent works, new step messages append to the tail run; the
  live row's counts update in place. The SSE status bar
  (`StatusIndicator`), permission/question prompts, and banners live
  outside the list and are unchanged.
- When the streaming message produces visible text, it stops being
  collapsible and renders as a normal bubble below the sequence row —
  the reporter's "final Assistant message" appearing. Text only grows
  during streaming, so this happens at most once per message; a
  whitespace-only first chunk does not trigger it (§4.1.1).
- **Run-of-2 exit:** if the exiting message leaves a run of 1, that
  remaining member un-collapses into its Messages Only bubble (there is
  no sequence row anymore). Symmetrically, **1→2 entry** at turn start
  collapses two bubbles into one row. Both are ordinary row-count
  changes handled by the §6 anchor/height machinery; with auto-follow
  pinned, the newest edge stays pinned (AC7 tolerance), and a reader
  scrolled up keeps their anchor row stationary (AC8 tolerance).
- If the streaming message errors (tool failure or run-level error), it
  likewise exits and renders with its full error surface; the
  preceding run stays collapsed above it (or un-collapses per run-of-2
  above). An error is never inside a collapsed row, at any moment,
  including transiently: formation runs on the same parts snapshot
  the render uses.
- **Live row expansion:** the live row is tappable like a completed one
  (chevron shown, f3a); expanded, its header reads the live copy
  (`{running title} · {steps} steps · {actions} actions so far ⌄`) and
  members render as Messages Only, the live member's chip updating in
  place (mounted when the row was expanded while live — tail-anchored
  window, §4.4; a head-anchored row that later becomes live keeps its
  window and the live member may be behind "Show more steps").
  Members appending while expanded appear at the end; a member
  exiting (text/error) while expanded leaves the expanded list and
  renders as its own bubble below, per the rules above.
- Auto-follow/scroll pinning treats the sequence row as one row; count
  updates change its height only when the sub-line appears/disappears
  (lines never wrap, §4.3), which the content-addressed height version
  (§6) absorbs as an ordinary measured-height change.

### 4.6 Settings, persistence, analytics

- `ChatDisplayMode` gains `"ultra"`; both valid-value lists
  (`settings-merge.ts`, `settings.tsx`) and the picker gain it as the
  fourth option, ordered Full Activity / Compact / Messages Only /
  Ultra Compact (increasing density).
- Picker copy (en; all five catalogs gain the keys, catalog-parity test
  enforces): label **"Ultra Compact"**, description
  **"Your messages and answers; empty steps in one row"** (not "final
  answers only" — intermediate text, lone steps, and errors still
  show, §3 option D).
- `resolveChatDisplay` behavior is otherwise unchanged: no default
  changes, no hint changes, stored `"ultra"` wins like any valid value.
  Downgrade note: an older app version reading stored `"ultra"` treats
  it as invalid and falls back to `full` + hint (existing invalid-value
  branch) — preference loss only, no data loss; accepted.
- New row copy is localized like the shipped group copy
  (`chat.activityGroup.*`), added to all five catalogs (parity test
  enforces key presence; plural forms use i18next plural suffixes
  `_one`/`_other` etc. per locale, ru/ar included — parity alone does
  not prove plural correctness, so AC1 includes a ru/ar plural render
  check). Keys, with interpolation params:
  `chat.sequenceRow.steps`, `chat.sequenceRow.actions` (covers
  "1 action"), `chat.sequenceRow.actionsSoFar` (live incl. zero),
  `chat.sequenceRow.noActions`, `chat.sequenceRow.showMoreSteps`
  (count = **remaining** members — governs the remaining-count
  phrase, not the fixed "steps" label). Every `chat.sequenceRow.*` count key (including `stepsSoFar`,
  `a11yShowMore`, `showMoreSteps`) takes numeric `count` for plural
  selection only and interpolates `{{formattedCount}}`
  (`Intl.NumberFormat` grouping, e.g. "1,024") — never a formatted
  string as `count`, never `{{count}}` in a template. Category
  sub-line counts reuse shipped keys raw (ungrouped), as shipped. Duration reuses shipped
  `formatGroupDuration` output unchanged (digits + `s`/`m` units as
  shipped; no new duration-unit keys, AC2-safe).
  `chat.sequenceRow.stepsSoFar` (`{{formattedCount}}`, plural, live label),
  `chat.sequenceRow.a11yCollapsed` / `a11yExpanded` (state words),
  `chat.sequenceRow.a11yWorking`, and
  `chat.sequenceRow.a11yShowMore` (`{{formattedCount}}`, plural), and
  `chat.sequenceRow.a11yOrder` (localized **ordered placeholder
  list**, e.g. `["lead","steps","actions","state"]`, plus
  `chat.sequenceRow.a11yJoin` separator; live fills lead =
  `a11yWorking`, steps = `stepsSoFar`, actions empty (**live takes
  precedence**: actions stays empty even at zero actions);
  completed zero-action fills actions = `noActions`; composition drops empty segments then
  joins the rest with `a11yJoin` — no separator ownership ambiguity).
  Every locale's list is validated to contain each segment name
  exactly once, with empty-lead and empty-actions composition tests;
  AC1 derives expected labels from these segment rules. Retrieval is
  i18next array form (`t(key, {returnObjects: true})`); catalog
  parity treats the array as one key and a dedicated test validates
  segment names per locale. `formattedCount` uses
  `Intl.NumberFormat(appLanguage)` — Arabic output uses ar-EG digit
  grouping as produced by that locale (asserted verbatim in AC1).
  Accessibility labels are **composed** from the plural keys plus the
  state word through `a11yOrder` — a single i18next key cannot
  pluralize two nouns in ru/ar, and neither punctuation nor order is
  hardcoded English.
  The row also sets `accessibilityState={{expanded}}`. AC1's ru/ar
  check asserts full composed labels and Arabic visible live copy
  at 2 steps/0 actions, for mixed combos (2 steps/1
  action, 5/5, ar live 2 steps/0 actions, show-more remaining
  1/2/5). Visible primary-line separators (`·`) are hardcoded
  punctuation, same as the shipped group row. "Working…" reuses the
  existing activity-group key; category sub-line strings reuse the
  existing activity-group keys; picker keys follow the existing
  `settings.chat.display.modes.ultra.label` / `.description` pattern.
  There is no "Tap to collapse" copy (wireframes f2/f6 show header
  plus category sub-line only).
- Changing to/from Ultra fires the existing
  `chat_display_mode_changed` event with `{from, to}` including
  `"ultra"`; no new event. Mode applies to open sessions without
  restart, as today.

### 4.7 What does not change

Full, Compact, and Messages Only render exactly as today
(regression-gated by unmodified suites/snapshots, AC2). Session data, SSE handling, store retention
(#331 caps), Select-text sheet output, message navigation semantics for
non-ultra modes, and the demo screen (no mode passed → `full`) are
untouched. No native code, permission, or `applicationId` change.

## 5. Wireframes

SVG source in `docs/wireframes/ultra-compact-360/` (hand-built,
text-diffable; PNG renders are for Notion/chat only, never committed).
Real copy throughout; one state per frame.

- **f1-ultra-collapsed.svg** — a completed turn in Ultra Compact: user
  bubble ("Fix the failing test and open a PR"), one sequence row
  ("✓ 14 steps · 87 actions · 3m 12s ›" / "9 edits · 21 commands ·
  43 reads · thinking"), final assistant bubble with its Messages Only
  chip. Why: the reporter's requested end state — ask, one row, answer.
- **f2-ultra-expanded.svg** — a separate 3-step example expanded: slim
  header ("3 steps · 21 actions · 2m 05s ⌄", member chips 6+11+4=21)
  then member bubbles as Messages Only with full chrome (model tag,
  Select text, chip, tokens footer). Why: collapsed content stays
  inspectable with zero new rendering.
- **f3a-ultra-live.svg** — live sequence row at the tail ("Running
  tests… · 5 steps · 23 actions so far"), status bar unchanged. Why:
  the streaming transition is where a row could hide progress.
- **f3b-ultra-error-split.svg** — a completed sequence split by an
  error bubble showing its full error block outside any collapsed row,
  with a second collapsed sequence below it. Why: failure must never
  be inside a collapsed row (§4.1.3).
- **f5-lone-and-zero.svg** — a lone collapsible step rendered as its
  Messages Only bubble (no sequence row) and, below, a zero-activity
  run row ("✓ 3 steps · no actions ›"). Why: the two boundary copies
  §4.2/§4.3 define.
- **f6-expanded-live.svg** — live sequence row expanded: live header
  copy, member bubbles, live member chip. Why: §4.5 live-expanded
  state.
- **f7-expanded-window.svg** — >20-step live sequence expanded,
  tail-anchored: header, "Show more steps (14 more)" between header
  and first mounted member, mounted members, live member last. Why:
  §4.4 window placement.
- **f4-picker.svg** — Settings → Chat display picker sheet with four
  options inside the sheet, Ultra Compact selected. Existing options'
  labels/descriptions are the shipped en catalog strings
  (`settings.chat.display.modes.*` in `src/lib/i18n/en.json`, verified
  against the catalog); Ultra's are from §4.6. Why: the only new
  settings surface.

Frames are schematic for bubble chrome and primary-line truncation
(f7's title ellipsizes under §4.3 at 1×): timestamps (all frames),
tokens footers (where absent), and member-chip category sub-lines
(f2/f6) are omitted in the drawings but
render exactly as Messages Only (§4.4) — implementers must not treat
the frames as exact rendering. A >20-member expanded frame (f7)
shows the tail-anchored window with "Show more steps" between header
and first mounted member (§4.4 placement).
Overlays: the picker sheet (f4) is the only overlay; there are no
dialogs. Error states: f3b plus §4.5. Empty state: a session with no
sequences renders exactly as Messages Only (no frame needed — it is
f3 of the #320 set). Platform: Android-first as the app ships; iOS uses
the same RN components, no divergence. Loading state: none — formation
is synchronous over already-loaded rows.

## 6. Implementation shape (for the build dispatch, not this PR)

- Pure module `src/lib/chat-sequence-collapse.ts` (no RN imports,
  `node --test` like `chat-activity-group.ts`):
  `collapseSequences(rowsOldestFirst, droppedById, cache) → DisplayRow[]`
  where each input row already carries its parts (the `buildMessageRows`
  wrapper), `DisplayRow` is `{kind: "message", row}` or
  `{kind: "sequence", key, members, summary}`, and `cache` is a
  caller-owned Map (pruned to live keys each build, like `rowCache`)
  that makes unchanged sequence rows referentially stable (§4.2).
  Summary aggregates per-member `summarizeActivity` results (extended
  with `firstStart`/`lastEnd`/`runningStart`, §4.3), memoized by
  parts-array identity. Collapsibility predicate exported for tests.
  Only invoked when mode is `ultra`; other modes keep today's row
  array untouched. The screen reverses display rows for the inverted
  list exactly as it reverses message rows today.
- This is the first feature that changes **row count/identity** in the
  transcript, so the #262 machinery is the main risk surface (§7).
  Every id-keyed consumer and its sequence behavior:
  `keyExtractor` and `layoutIds` use the display-row key, namespaced
  both ways (`seq:{oldestId}` / `msg:{messageId}`) **in all modes**
  (non-ultra rows are `msg:{id}` — a key-format change covered by
  AC2's exemption) so a message id can never collide with a sequence
  key and anchor/nav `rowKey` means the same thing in every mode; the measured-height cache and the
  onLayout height-recording callback key by display-row key **plus a
  content-addressed state version**: collapsed/expanded, the exact
  mounted member-id list, eventual show-more-present boolean (expanded rows
  only; collapsed rows have no control and exclude it; `target <
  total`, not raw total and not staging-transient visibility —
  appends beyond the window with eventual presence unchanged do not
  invalidate), sub-line presence,
  and per-**mounted**-member structural signature (chip presence,
  chip sub-line presence, stub-row presence, completion/footer
  presence, expanded-chip state, chip internal show-more presence,
  reasoning-block expanded/Load presence, stub-row ids, card-window
  count, expanded-card ids
  with status/output-presence, and rendered-line buckets **only for
  content currently rendered** (reasoning only when chip **and**
  reasoning block are expanded,
  tool input/output when the card is expanded, title when the chip
  row is visible — hidden streaming reasoning never churns the
  version) — bucket = estimated line count at
  current width/font scale, so growth that adds a line invalidates
  and sub-line growth does not; not raw parts identity, so streaming
  tokens do not churn the version), font scale, and viewport width.
  Unmounted members never contribute. Height-version and estimate
  computation are exported pure helpers
  (`sequenceHeightVersion(...)`, `estimateSequenceRowHeightPx(...)`)
  so AC9 asserts them directly. Component-local inputs to the
  signature (card expansion, reasoning-block expansion, chip-internal
  windows) reach the screen via a deduplicated
  `onMemberSignature(messageId, signature)` callback from
  `MessageBubble`/`ActivityGroup` — **one report on mount is
  mandatory even when equal to the default**, then on change
  (deduplicated) — stored screen-level keyed `msg:{id}`; the default
  signature before first report is all-collapsed/initial-window.
  Settled, per row kind: collapsed sequence/plain row — measured
  height records immediately (no member signatures); expanded
  sequence — records once staging settles and all mounted members
  have reported. `onMemberSignature` fires from a layout effect, so
  reports precede the paint that follows the content change. Pending
  measurements are keyed by height version + mounted list and
  discarded if either changes before recording — but recording never
  depends on a further `onLayout`: when staging and signature reports
  settle (or the version changes) and no measurement exists for the
  current version + mounted list, the screen explicitly measures the
  mounted expanded cell and member wrappers via refs. AC9 fixture:
  card expansion / status-only change / same-height slide with no
  second `onLayout` still records a measured height after settle.
  Header/show-more heights in intra-cell offsets are the measured
  values when available, else the §6 estimate constants (44pt
  show-more; header = padding + lines × line height at capped
  scale, same constants as the collapsed-row estimate); a signature change triggers a
  layout-table rebuild with anchor compensation. Signatures reset to
  default on member unmount, sequence collapse, window slide-out,
  mode exit, and session change, and prune with sequence state — a
  reset card expansion never retains its old signature after remount
  (asserted). AC8's measurement point is after staging **and**
  signature reports settle. AC9 asserts the wiring (card expansion
  changes the version and rebuilds), not only the pure helper.
  Any height-relevant change changes the version and invalidates to
  the estimate until re-measured; a stale measurement from different
  content never drives offsets. Measured heights are recorded and
  used only once staging has settled **and** signature reports have
  arrived for all mounted members (a measurement taken under the
  default signature is held pending, never stored under the wrong
  version; intermediate mounted lists never drive offsets; asserted
  in AC9). Live/completed is deliberately **not** a
  version component; a mounted member completing changes its
  structural signature (footer presence) and does invalidate — the
  AC7 tolerance is measured on the reference point (§8 AC8), and the
  anchored member's own completion is the final-message exit, not a
  silent swap. "Off-screen member" in AC9 means mounted-but-not-
  visible (virtualization window); unmounted members never
  contribute. Estimates are content-derived only —
  collapsed sequence = max(44pt, padding + (1 or 2 lines by sub-line
  presence) × line height × min(fontScale, 1.3)) (44pt floor,
  §4.3; primary and sub-line are both single-line ellipsis, so the
  line count is exact at any font scale/locale); expanded sequence = header height (same 1-or-2-line formula as the
  collapsed row, sub-line included when present) +
  Σ `estimateMessageRowHeightPx` (raw font scale for members) over
  the anchor-end `min(target,total)` member subset
  (not mounted count — staging therefore never changes the estimate
  or shifts offsets; measured height replaces it once staging
  settles)
  (called with Messages Only semantics, each member's chip-expansion
  state, and its card window) + Show-more control height when
  present (eventual `target < total`; show-more is single-line,
  fixed 44pt height in the estimate), recomputed on toggle/window/chip change, never from
  measured heights. Orphan measured-height entries are pruned when
  their key/version ceases to exist. `navigableIds` lists display-row keys (a sequence
  is one navigable stop, landing on the row). Mode-switch remapping
  works **both directions**: into ultra, anchor/nav-current message id
  → containing display row; out of ultra, `seq:{id}` → `msg:{oldest member}`; the nav counter counts display rows in ultra and
  messages otherwise. Paging that prepends a member changes the
  sequence key: expansion state, anchor, and nav-current migrate to
  the new key when the new sequence contains the old key's oldest
  member (overlap migration; a sequence survives oldest-member
  deletion iff ≥1 member remains, else it is deleted and the §6
  fallback applies; empty list → anchor/nav null; pruning runs after
  fallback resolution so fallback targets are never pruned first);
  height entries do not migrate (estimate
  until re-measured); window target preserved (§4.4). Split/merge (any
  membership-change cause: member exit/entry, `droppedCount` toggling
  either way, intervening message removed or inserted) — two separate
  inheritances. **Expansion/window** (window anchor = head/tail,
  §4.4): the resulting run containing the old sequence's oldest
  member inherits expansion/window-anchor/window-target; any other
  resulting run starts collapsed. Merge of two sequences: if exactly
  one was expanded, the merged run inherits that one's
  expansion/window state; if both were expanded, the older sequence's
  window state wins — stated exception: if the newer was
  expanded-while-live (tail-anchored) and the older head-anchored,
  the live member may end up behind "Show more steps" after merge.
  Oldest-member exit: the remaining run (new key) inherits
  expansion/window state (overlap = all remaining members).
  `anchoredInUltra` transitions (anchor and nav identically):
  `anchorUpdate`/`navUpdate` set it to (mode = ultra at update);
  `modeExit` leaves it unchanged; `modeEnter` present-member mapping
  sets it true; absent-member fallback consumption sets it true
  (position now derived from ultra order); scrolling/nav in a
  non-ultra mode fires update events, setting it false.
  **Scroll anchor and nav-current** (distinct from window anchor) are
  derived as: scrolling to / navigating onto a collapsed sequence row
  records its oldest member; an expanded row records the mounted
  member at the reference offset (header/show-more area records the
  oldest mounted member); a plain bubble records itself. On mode
  re-entry, an anchor member present in `nextIndex` maps directly to
  its containing row before any deletion fallback runs (fallback only
  for members absent from `nextIndex`).
  state of the form `{memberId, rowKey}` — member identity is never
  discarded by mode-switch mapping (switching out of ultra displays
  the oldest member but the stored anchor keeps its memberId; the nav
  **counter** always derives from the displayed row/member, the stored
  memberId only restores position on return to ultra).
  Migration always targets the display row containing the anchored/nav
  member, regardless of the expansion winner; if that member exited
  the sequence but still exists as its own bubble, the anchor follows
  it to that bubble (containing-row rule wins); if the member or the
  whole sequence was deleted (revert/reload), fallback scans
  **old-order neighbors by member identity** (increasing distance in
  the previous message order, newer first at each distance — never
  numeric row index, which paging prepends invalidate; for a member with `anchoredInUltra = false`, fallback is limited to
  its captured `prevId`/`nextId` neighbors, then the newest-row
  fallback below; `anchoredInUltra = true` scans the old order) and maps the first survivor to its containing
  display row; memberId resets to that survivor. Re-entry test:
  anchored member and both neighbors deleted while away → newest-row
  fallback. If no
  old-order survivor exists but the new list is non-empty, fallback
  is the newest display row (anchor/nav reset to its oldest member,
  scroll to newest edge); empty list → null. **Pruning:**
  expansion/window/anchor entries for keys that no longer exist after
  a formation pass are deleted in that pass (after migrations above
  are applied), so a dissolved sequence that later reforms starts
  collapsed with default window — no spontaneous re-expansion.
  **Compound diffs** (prepend + split + merge in one pass, re-entry,
  SSE batch): matching is by **member id**, never object identity (a
  reload with fresh objects preserves state). Assignment before winner
  selection: each previous **stateful** sequence (expanded, or
  collapsed with retained anchor/target) maps to exactly one next run
  by scanning its previous members in order: deleted members and
  members that exited by becoming non-collapsible (text/error/stub)
  are skipped; a still-collapsible lone member **blocks** inheritance
  (maps to no run — middle-exit case); the first member contained in
  a next sequence identifies the candidate run. Oldest-member exit
  therefore maps to the remaining run; oldest deletion likewise;
  inserted breaker after the oldest maps to the run after the breaker
  only if the oldest itself exited/was deleted. The live-tail
  "exception" (§6 merge) never changes winner selection — the older
  expanded predecessor still wins; it excepts only the
  live-member-mounted guarantee. Tests: oldest exit, oldest deletion,
  middle exit with lone oldest, inserted breaker, prepend-plus-split,
  and the A-B-C-D pair (B exited + A lone collapsible → C–D collapsed;
  A+B exited → C–D inherits) with identical ordered ids. Winner order for
  a next run: expanded predecessors first (older wins among them), then collapsed retained
  predecessors (older wins; retained anchor/target migrate, run stays
  collapsed). A next run with no mapped predecessor starts collapsed
  with default state. Split/merge inheritance for collapsed retained
  state follows the same assignment (tested). This subsumes the split/merge rules
  above (split: only the run with the prev oldest member inherits;
  merge older-collapsed/newer-expanded: the newer expansion wins).
  Tests cover both. The exhaustive
  `Record<ChatDisplayMode, …>` labels object in `settings.tsx` gains
  the `ultra` entry (compile error otherwise — by design).
- Components: `SequenceRow` (summary + expanded member list reusing
  `MessageBubble` with `displayMode="messages"`), wired in
  `app/session/[id].tsx` renderItem by display-row kind. Expansion set
  reducer owns sequence expansion/window state (`seq:{id}`); the
  chip set owns only `msg:{id}` keys (§4.4).
- Slices: (1) pure collapse module + tests; (2) setting value, picker,
  i18n ×5, analytics; (3) SequenceRow + list wiring + anchor/navigation;
  (4) ship (release notes, close #360 with version). One PR or stacked
  PRs at the build lead's discretion; each merge needs checks finished
  green on the reviewed head.

## 7. Risks vs the #320 modes

| Risk | Why ultra is different | Mitigation in this design |
|---|---|---|
| Error hidden inside a collapsed sequence | #320 groups within one message and renders error blocks under the row; ultra spans messages, so a naive aggregate could bury a failure | §4.1.3: any failure makes the message non-collapsible and splits the run; formation and render use the same snapshot (§4.5); AC4 tests error at head/middle/tail/live |
| Hydration affordance stranded (#331) | A stub/dropped-parts Load action inside a collapsed row is unreachable without expanding, and invisible | §4.1.1/2/4: stubs, placeholders, dropped counts all block collapsing; AC5 |
| #262 list-metric cascade | #320 explicitly avoided row-identity change; ultra changes row count, keys, heights, navigation | §6 display-row layer with stable keys, content-derived estimates, anchor mapping; AC8 regression suite (list-layout, navigation) + long-session scroll proof |
| Intermediate question buried | A text-less step cannot ask anything, but narration text stays visible by design; the residual risk is users expecting final-only (option D) | Text always breaks runs (§4.1.1); option D rejected with reasoning recorded |
| Live-row churn | Counts update per tool event; height/sub-line changes could jitter scroll pinning | Same live-row pattern as #320 group row; height cache deadband; AC7 streaming proof |
| Expansion mount spike | Expanding a 100-step sequence could mount 100 bubbles inside one cell, defeating virtualization; #320 expansion mounts one message's cards, windowed | Collapsed mounts zero cards; expanded mounts members in windows of 20 (§4.4); AC9 asserts the bound |
| Mode proliferation / picker confusion | Four density options; Messages Only vs Ultra Compact distinction is subtle | Descriptions state the difference in outcome terms (§4.6); defaults and hint unchanged so nobody is moved |
| Downgrade preference loss | Older build sees unknown `"ultra"` | Existing invalid-value fallback to Full + hint; documented §4.6, no data loss |
| Aggregation miscounts | Reasoning-per-member, duration bounds, category sums across messages are new arithmetic | Pure module, table-driven unit tests (AC3); reuse `summarizeActivity`/`formatGroupDuration`, no parallel counters |

## 8. Acceptance criteria (implementation dispatch)

- **AC1** Ultra Compact selectable in Settings → Chat display (fourth
  option, copy §4.6); picker **and** sequence-row copy present in all
  five locales (parity test) with a ru/ar plural-form render check; persists across restart; applies to open
  sessions without restart; `chat_display_mode_changed` fires with
  `to: "ultra"`. In ultra, final-answer, lone-step, and error bubbles
  render with Messages Only semantics (chip, not direct cards) — §4.4
  invariant, asserted in test.
- **AC2** Full / Compact / Messages Only behavior unchanged: existing
  test suites pass unmodified except additive cases, and existing
  snapshots/copy for those modes are unmodified in the diff except
  additive `ActivitySummary` fields (§4.3) and key-format assertions
  (`msg:{id}` chip + display-row keys in all modes, §4.4/§6).
- **AC3** Sequence formation unit tests cover: run ≥2 collapses, run of
  1 does not, user/text/error/stub/dropped breaks, zero-activity
  members, negative duration span (start-only/end-only parts),
  key-collision case (message id equal to a `seq:` key), cache
  invalidation on dropped-count toggle with unchanged parts
  identity (sequence exit and plain message), whitespace-only text,
  whitespace-only reasoning (counts as
  activity), reasoning-only members, aggregation (steps, actions,
  categories, duration full/partial/absent, zero-action copy,
  empty-sub-line omission), key stability across tail growth, and
  referential identity: unchanged sequence rows **and** message
  wrappers are `===` across a recomputation where only another
  message's parts changed.
- **AC4** Errors never hidden: failed tool or run-level error at the
  head, middle, and tail of a would-be sequence renders its full error
  surface outside any collapsed row, in collapsed and expanded states,
  including a live message that errors mid-stream.
- **AC5** Messages with stub text, non-stub truncated text, file
  placeholder, image, dropped parts, or (at activity count 0)
  truncated reasoning never collapse; their Load affordances stay
  reachable without expansion. Conversely, truncated reasoning at
  activity ≥1 (including empty-text truncated reasoning with
  tool-only activity) and truncated tool parts do collapse, and
  their Load
  rows are reachable via sequence expansion + member chip expansion;
  non-image file with url + truncated does not block.
- **AC6** Expanded sequence renders members exactly as Messages Only;
  member chips expand/collapse via existing state; collapsing and
  re-expanding preserves member expansion; Select text on a member
  returns the same text as in Messages Only.
- **AC7** Live tail: sequence row shows running tool + counts updating
  in place; final text message exits the sequence and renders as a
  bubble; run-of-2 exit and 1→2 entry transitions render correctly;
  live row expands and members append/exit while expanded, including
  a >20-step live sequence where the live member is mounted and
  updating without any "Show more steps" tap (append slides the tail
  window, mounted count stays at target), a head-anchored >20 sequence
  gaining a streaming member without re-anchoring (live member behind
  "Show more steps", summary row still live), a middle member exiting
  while expanded (split; newer run starts collapsed), and an expanded
  >20
  sequence completing without re-anchoring its window, stale-live
  middle member and retained-head re-expansion exclusions (§4.4);
  status bar
  and prompts unchanged. Emulator proof on a ≥20-step session:
  screenshot pair (collapsed live, final answer) and, with auto-follow
  pinned, the newest-edge offset stays within 2px of pinned across
  count updates and the final-message exit.
- **AC8** List invariants: #262 regression suites (list-layout,
  message-navigation) pass with display rows; mode switch with the
  scroll anchor inside a sequence keeps the
  reference point (nav preserves identity/counter only) — the
  anchored member's top edge when that member is mounted (list-row
  present and cell mounted) both before and after the transition,
  otherwise the mapped display row's top edge; ultra exit reference
  is the oldest member's bubble top (the row the reader lands on),
  and the 2px claim applies to that reference — within 2px across
  mode switch,
  re-expansion, cell-remount staging, tail-anchored "Show more
  steps", live-append slide, and paging extension (target-based estimate
  + anchor compensation; measured after staging settles) and the nav
  counter consistent, in both
  switch directions (ultra → Messages Only lands on the oldest
  member). Precedence: scroll compensation follows **only the scroll anchor**;
  nav-current preserves identity/counter, not pixel position.
  Auto-follow pinning overrides anchor compensation while the newest
  edge is pinned. Mechanism: the existing #262 compensation
  (`anchorOffsetDelta` over the layout table in `app/session/[id].tsx`)
  generalized to display-row keys — compensation carries the
  prev-key → next-key reference pair (a single-key lookup is null on
  every cross-kind remap) — **plus intra-cell member offset**
  (header + show-more control + preceding mounted member heights, so
  tail show-more and live-append slide, which move the member inside
  the cell, are compensated too; the within-row reference applies
  whenever either side's row is a sequence — including same-key
  length growth below the anchored member on staging settle / live
  append / estimate→measured swap, where key and intra-cell top are
  unchanged — while plain→plain keeps the #262 row-offset delta) —
  on every layout-table rebuild
  (mode switch, staging settle, measured-replaces-estimate, slide,
  paging), scroll offset shifts by exactly the reference point's
  offset delta (inverted-list sign as shipped). Mode switch uses
  this same compensation only — no additional scroll-to — with the
  ultra-exit reference defined above. If the anchored
  member slides out of the mounted window, enters a collapsed split
  run, or is not yet staged after merge, the reference falls back to
  the display row's top edge for that transition. Intra-cell member
  offsets come from a per-mounted-member measured-height cache keyed
  `msg:{id}` + the member's structural signature (§6), pruned with
  the sequence state, estimate (`estimateMessageRowHeightPx`) only
  until first measurement; a member height is settled once measured
  under its current signature. Proof: layout-level
  unit tests per transition plus emulator proof for mode switch and
  live-append slide. anchor on a non-oldest member across split, member exit,
  and sequence deletion; membership change while switched out of
  Ultra reconciled on re-entry (split/merge/prune); compound
  prepend+delete anchor fallback; merge with a live
  member (§6 exception); session-id change resets state; scrolled-up anchor stays within 2px across 1→2 entry,
  run-of-2 exit, and paging extension of a sequence, and an expanded
  sequence stays expanded after paging extension; message
  navigation treats a sequence as one stop; paging older history
  across a sequence boundary does not duplicate or drop rows.
- **AC9** Mount bounds: collapsed sequence mounts zero tool cards
  (asserted in test); expanding a ≥100-step sequence mounts at most 20
  member bubbles initially, +20 per "Show more steps" tap, and
  re-expanding a previously windowed sequence remounts at most +20
  per commit, including after FlatList cell unmount/remount, paging
  extension, merge, and split transitions, and after
  a mode-switch cycle (asserted in test); height-version invalidation
  on font-scale/width change asserted (append cases below);
  hidden reasoning growth (chip collapsed, and chip expanded with
  reasoning block collapsed) leaves the height version unchanged
  (asserted); exit-from-window top-up and paging-extension reconcile
  (asserted); head-anchored append beyond the window with eventual show-more
  presence and mounted set unchanged leaves the height version
  unchanged, while appends crossing the target (show-more appears)
  and tail-anchored slide appends invalidate it (asserted);
  off-screen (mounted, not visible) member completion invalidates
  it (asserted); dissolve→reform (with an intermediate formation pass while
  dissolved) starts collapsed, and in split→merge→split the
  non-oldest run starts collapsed while the oldest run keeps its
  inherited expansion (asserted with initial states named);
  live member chip behavior unchanged from shipped.
- **AC10** Defaults/hint unchanged: fresh install `compact`, upgrade
  `full` + hint once, stored `"ultra"` respected; no hint re-arm.
- **AC11** Accessibility: summary row is a button with the §4.3 label,
  ≥44pt target, chevron + text (not color-only) state indication;
  dark and light themes both render the row legibly (screenshot
  pair); at 2× font scale on 360dp (~284dp inner width, §4.3):
  completed en f1 counts+duration fully visible, completed ru/ar
  large-count counts fully visible (duration may drop), live title
  ellipsizes with counts fully visible (screenshots + layout
  assertion).
- **AC12** Session data untouched: no store/SSE/retention change in the
  diff (ID-only indexes only, §4.4); switching modes repeatedly is
  idempotent in visible state, assuming no membership/chip changes
  while away, measured after staging settles. The reducer owns
  sequence expansion/window state; the chip set owns only `msg:` keys
  — no second source of truth. Card expansion, reasoning-block
  expansion, and chip-internal card windows remain component-local
  (as shipped) and are explicitly excluded from AC6/AC12 preservation:
  collapsing a sequence, window sliding, cell remount, or mode
  switching may reset them.

## 9. Approval and next step

Approval per product-prd fast path: independent design review PASS on
this doc + wireframes, posted to #360 with "building starts in 24h
unless you object", 24h silence = approval (design PR #370 merged
89ff15e). Implementation followed as the Stage 3 dispatch on #360;
this issue closes when the feature ships in a release, with the version
named, mirroring #320.
