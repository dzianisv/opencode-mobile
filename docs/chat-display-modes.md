# Chat display modes

How tool activity renders in a session (issues #320, #360). Wireframes:
`docs/wireframes/compact-chat-320/` (f1–f14) and
`docs/wireframes/ultra-compact-360/`. Design: `docs/ultra-compact-chat.md`.

## Modes

The `chatDisplayMode` setting (Settings → Chat → Chat display) controls how
an assistant message's activity — its reasoning plus tool calls — renders.
The mode is global (all sessions) and display-only: session data, SSE, and
the "Select text" sheet output never change with the mode.

- **Full Activity** (`full`) — the original rendering: reasoning block above
  the text, one card per tool call below it.
- **Compact** (`compact`) — with 3 or more activity parts, reasoning + tool
  calls fold into one activity group row under the text. Collapsed, the row
  shows `"{N} actions · {duration}"` and a category sub-line
  (`"{e} edits · {c} commands · {r} reads · thinking"`, zero categories
  omitted). Tap expands to the same reasoning block and tool cards Full
  shows, in the same order. With 1–2 activity parts the cards render
  directly, as in Full.
- **Messages Only** (`messages`) — activity always collapses to a slim chip
  (`"✓ {N} actions · {duration} ›"`), including 1–2 activity parts. Tap
  expands the group in place; collapsing returns to the chip. A message
  with zero activity parts shows no chip in any mode.
- **Ultra Compact** (`ultra`, #360) — runs of ≥2 consecutive assistant
  messages with no visible output (no text/file, no failure, no hydration
  affordance) collapse into one sequence summary row
  (`"✓ {steps} steps · {actions} actions · {duration} ›"` plus the
  category sub-line). Tap expands to the member messages exactly as
  Messages Only renders them, windowed at 20 mounted members. Lone steps,
  intermediate text, and errors always stay visible; an error splits the
  sequence. Every bubble in ultra renders with Messages Only semantics.
  Formation/aggregation/window state are pure in
  `src/lib/chat-sequence-collapse.ts`; rendering in
  `src/components/chat/SequenceRow.tsx`.

While a message streams, the group row/chip names the currently running
tool (the latest-started one when several run), or "Working…" when no tool
is running yet, and the count updates in place. The SSE status bar
(`StatusIndicator`) is outside the list and unchanged in every mode.

Grouping is render-level inside `MessageBubble` for Full/Compact/Messages
Only. Ultra Compact is the first mode that changes row count/identity:
display rows are namespaced (`msg:{id}` / `seq:{oldestId}`) in all modes,
sequence expansion/window state lives in the screen-level
`sequenceStateReducer`, and measured heights key by display-row key plus
a content-addressed version for sequences (#262 machinery generalized,
see `docs/ultra-compact-chat.md` §6). Chip expansion is keyed `msg:{id}`
in a screen-level in-memory set shared across modes; everything resets on
app restart and collapsed is always the initial state.

Byte-bound composition (#331): grouping never changes what is retained or
which hydration affordances exist. In grouped modes the expanded group
renders reasoning per part and tool cards with the same stub/truncation
Load actions as Full (`StubRow`, Load full), threaded through
`ActivityGroup` props; file placeholders and the dropped-parts row stay
outside the group. Mount bounds compose the same way: expanded groups
window non-failed tool cards (`visibleToolCards`, #345) while failed
cards always mount (errors are never hidden, below), and the store's
per-message part cap bounds the total either way.

## Group summary rules

Derived by the pure function in `src/lib/chat-activity-group.ts`
(`summarizeActivity`):

- Activity parts = reasoning (counts once, however many reasoning parts)
  + tool parts. File image attachments are not activity: they stay visible
  in all modes and are excluded from the count. The eight part types with
  no renderer (snapshot, patch, step-start, step-finish, subtask, retry,
  compaction, agent) stay invisible and uncounted.
- Tool categories for the sub-line: edit/write/patch → edits, bash/shell →
  commands, read/search/list → reads; everything else counts toward N but
  is not named (at most 3 named categories + "thinking").
- Duration = last part end − first part start, omitted when timing is
  missing. Format: under 1s `"0.5s"`, 1–59s `"41s"`, 60s+ `"1m 04s"`.

## Errors are never hidden

- A group containing failed tool parts shows a red failure state:
  `"{k} failed · {N} actions · {duration}"`. The sub-line lists the failed
  tools' titles (first two, then `"+{k−2} more"`); a single failure adds
  its exit/error summary (`"Run npm test — exit code 1"`).
- In the **collapsed** state, directly under the row/chip, each failed tool
  renders its own full error block — plain line ("Run npm test failed"),
  the complete technical detail including exit code, and "Tap to expand ·
  Copy" (tap expands the group; Copy copies the whole error). Blocks stack
  in part order with no cap. No mode can hide a failure.
- In the **expanded** state the standalone error blocks are not rendered:
  each failed tool's own card carries its error banner and detail, so the
  failure stays visible exactly once. Collapsing restores the blocks.
- In Full mode, and Compact with 1–2 activity parts, the failed card's
  existing collapsed-card error banner is the visible failure surface,
  exactly as before this feature.
- Run-level errors (`message.error` — provider failure, aborted stream)
  render below the activity area exactly as before in all modes. Grouping
  never touches them.

## Defaults, persistence, and the one-time hint

One DEFAULTS object cannot produce two defaults, so `load()` resolves the
mode explicitly (`resolveChatDisplay` in `src/lib/settings-merge.ts`):

- No stored settings (fresh install) → `compact`, persisted immediately;
  fresh installs never see the hint.
- Stored settings without a `chatDisplayMode` key (existing install
  upgrading) → `full` (no surprise change), and the one-time hint is armed:
  `chatDisplayMode = "full"` and `chatDisplayHintSeen = false` persist
  immediately at load.
- Stored `chatDisplayMode` → that value wins; the hint shows only while a
  stored `chatDisplayHintSeen === false` arms it.

The hint is a banner above the message list on the first session-screen
open after upgrade: "Try Compact" (sets Compact, fires the analytics
event, dismisses), "Keep Full" (dismisses), ✕ (dismisses). Any dismissal
persists `chatDisplayHintSeen = true`; the hint never shows again.

Changing the mode fires the PostHog event `chat_display_mode_changed`
with `{from, to}` including `"ultra"` (`AnalyticsEvent.ChatDisplayModeChanged`
in `src/lib/analytics.ts`, consent-gated like every event). The change
takes effect on open sessions without a restart. Defaults and the hint
are unchanged by #360; a stored `"ultra"` wins like any valid value, and
an older build reading it falls back to Full + hint (preference loss
only).

## Out of scope

Chronological interleaving of text and activity (parts render grouped by
type today), rendering the eight invisible part types, per-session mode
override, and an in-session header toggle.
