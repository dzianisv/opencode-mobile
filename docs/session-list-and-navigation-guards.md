# Session list + navigation crash guards

Two shipped-build fatals traced to missing guards at seams; this doc records
the invariants so they are not reintroduced. Triage: #379 comment 8173899585.

## Session list is always an array (OPENCODE-MOBILE-1P)

`loadSessionList` (`src/lib/session-list.ts`) prefers
`GET /experimental/session` and falls back to legacy `GET /session` only on
404. The experimental path is shaped by `normalizeSessions`, which guards
non-array input. The legacy transport returns the server JSON verbatim (and
`undefined` on an empty 200 body), so an old/proxied server answering with an
envelope or error object used to put a non-array into the sessions store; the
sessions screen then fataled for-of-ing it at render, in a crash loop.

Invariant: `loadSessionList` resolves to an array on every path. A legacy
non-array resolves to `[]`; a legacy array passes through unshaped (no
re-sort/re-limit — the legacy server already applied the query params).
Sibling seams `selectChildren`/`summarizeChildren`
(`src/lib/session-children.ts`) already guard the same way.

## Notification taps cannot push-over-push (OPENCODE-MOBILE-E)

`app/_layout.tsx` dedupes notification taps: a tap within 1s of the previous
notification push is ignored. Two taps delivered 96ms apart pushed two session
screens while the first transition was in flight and crashed the native
header re-attach (#325 class). A deliberate tap after the window navigates
normally.

## Native header subviews are detached before re-add (#325)

`ScreenStackHeaderConfig.onUpdate` (react-native-screens) re-adds header
`configSubviews` to the toolbar with no parent check. A subview whose detach
was transition-deferred (parent retained, absent from the child array) or
still parented to the previous screen's toolbar throws
child-already-has-parent — reachable via fragment attach
(`onAttachedToWindow`), which JS header guards cannot influence.

`patches/react-native-screens+4.16.0.patch` therefore carries two hunks:

1. `ScreenAnimationDelegate.onAnimationCancel` ends the removal transition
   (#357), so a cancelled exit animation cannot leak retained-parent state.
2. `ScreenStackHeaderConfig.onUpdate` ends any view transition and removes
   the subview from its existing parent before `toolbar.addView(view)`
   (#325 / OPENCODE-MOBILE-E) — same pattern as the react-native
   `SurfaceMountingManager` patch.

Regenerating this patch with `patch-package` requires BOTH hunks present in
`node_modules`; regenerating from an unpatched tree silently drops hunk 1.
Verify `grep -c '^diff --git' patches/react-native-screens+4.16.0.patch`
prints `2` after any regeneration.

Closure of #325 still needs a shipped-build watch with zero -6 and zero -E
(same terminal frame) on the fixed version; these guards do not close it.
