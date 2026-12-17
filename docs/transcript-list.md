# Transcript list mount invariants

How the session transcript list (`app/session/[id].tsx`) and its sibling
lists may mount, churn, and unmount without corrupting the native view
hierarchy (issue #357, Sentry OPENCODE-MOBILE-7; family: #325 /
OPENCODE-MOBILE-6, OPENCODE-MOBILE-B). This page exists because the
invariants below previously lived only as scattered code comments
(#262/#331/#345) and the -7 sibling was recorded in prose and dropped
until #357 — a missing design page was the design gap.

## The crash family

| Sentry issue | Throw site | Entry path |
|---|---|---|
| OPENCODE-MOBILE-6 (#325) | `ScreenStackHeaderConfig.onUpdate` re-adding header subviews (Fabric prop update) | session entry, header steps during push transition |
| OPENCODE-MOBILE-7 (#357) | `SurfaceMountingManager.addViewAt` → `ReactClippingViewManager.addView` → `ViewGroup.addViewInner`: "The specified child already has a parent" (Fabric mount item, child inserted at index 0/1 of a plain `ReactViewGroup`) | session select + async load burst + further touches, ~1.5–8s after select; fired on 0.4.16/0.4.17/0.4.27/0.4.32, and again on 0.4.33 (2026-12-17, pop→push ~200ms apart, crash ~6.8s after the second select with no intervening touch) |
| OPENCODE-MOBILE-B | `ReactViewGroup.updateClippingToRect`: "Invalid clipping state" | same clipping bookkeeping family |

-6 and -7 are distinct mechanisms (prop update vs mount item; the #328
header guard cannot influence `addViewAt`). They share only the family:
Fabric view-hierarchy inconsistency concentrated in the session-entry
window, where async store resolution races the native screen transition.

### The -7 mechanism (corrected 2026-12-17 after the 0.4.33 recurrence)

Shipped RN 0.81.5 `SurfaceMountingManager.addViewAt` already guards an
already-parented child: it `removeView`s the child from its old parent
before inserting. The crash happening anyway means that removal was a
no-op — the child's `mParent` was set but the child was absent from the
old parent's child array (Android `removeView` returns silently then).

The first fix (PR #358) blamed clipping detach/reattach and disabled
`removeClippedSubviews` on the transcript and sessions lists. The
0.4.33 recurrence disproved clipping as the (only) producer: the insert
parent had clipping OFF (`ReactClippingViewManager.addView` routes
clipping parents via `addViewInLayout`; the stack shows the plain
`ViewGroup.addViewInner` path, and `ReactClippingViewManager` is the
base class of `ReactViewManager` — every plain View). Clipping was a
parallel producer of the same state, not the surviving one.

The surviving producer is **transition retention + an animation-cancel
leak + global-store churn**, source-verified against RN 0.81.5 /
react-native-screens 4.16.0:

1. **Transition retention.** Android `removeViewInternal` on a
   `startViewTransition`'d child parks it in disappearing children and
   defers `mParent = null` to `endViewTransition`. That is exactly the
   mParent-set-but-absent-from-array state that defeats `addViewAt`'s
   `removeView` guard.
2. **Animation-cancel leak.** screens'
   `ScreenStackViewManager.removeViewAt` always calls
   `startRemovalTransition()` (recursive over descendants), but
   `endRemovalTransition()` ran only on animation end;
   `ScreenAnimationDelegate.onAnimationCancel` was a no-op (`Unit`).
   A pop interrupted by a push ~200ms later — the recurrence timeline —
   cancels the fragment animation and leaks the transitioning state.
3. **Global-store churn on unfocused screens.** Async commits land
   seconds later with no touch (selectSession commit, SSE updates,
   catalog load on focus, a late tabs `loadSessions` resolve flipping
   the shared `isLoading` and reordering rows) and generate Fabric
   mount moves. Both the session screen (global
   `messages`/`currentSession`, no focus/route-id gate) and the
   underlying tabs list rendered from the global store during/after
   transitions — the old invariant 4 blessed this churn. Moves against
   transition-retained views are what crash.

Ruled out on the recurrence build: Fabric view recycling is off, the
BottomSheetModal portal has zero usages, and there are no
Animated/layout animations in `app`/`src`.

Amplifiers removed by the first fix and still load-bearing: the
`isLoading ? spinner : <FlatList>` swap (now an opaque overlay,
invariant 2) and duplicate `message.id` keys (now deduped,
invariant 3). The recurrence fix removes the three producers above:
two patch-package patches (below) plus invariant 4 reversed. Proof is
the extended header-race harness (Phases 5–6) plus the shipped-build
Sentry watch for -7/-B. At ~7 events in 6 weeks the crash is not
deterministically reproducible, so a clean harness run bounds but does
not prove; the watch closes the issue, and the v0.4.34 rollout step-up
stays held until it does.

### Native patches (patch-package, applied on postinstall)

| Patch | Change | Why |
|---|---|---|
| `patches/react-native+0.81.5.patch` | `SurfaceMountingManager.addViewAt`: in the already-has-parent guard, `((ViewGroup) viewParent).endViewTransition(view)` before `removeView(view)` | Ends any transition retaining the view so the deferred detach clears `mParent`; the guard RN already intends then actually works. This is the class-level backstop: any retained view re-inserted by a Fabric mount item detaches cleanly instead of crashing. |
| `patches/react-native-screens+4.16.0.patch` | `ScreenAnimationDelegate.onAnimationCancel` → `wrapper.screen.endRemovalTransition()` (was `Unit`) | Mirrors the `onAnimationEnd` cleanup so a cancelled exit animation cannot leak removal-transition state. `endRemovalTransition` is idempotent (guarded by `isBeingRemoved`), so it is safe if `onAnimationEnd` also fires. |

**Upgrade maintenance:** both patches are pinned to exact installed
versions (patch filenames must match `package-lock.json`). On any
react-native or react-native-screens upgrade, re-check whether upstream
fixed the guard/cancel path; if not, regenerate the patch against the
new version (`npx patch-package <pkg>` after re-applying the edit in
`node_modules`) in the same PR as the upgrade — a silently dropped
patch re-opens #357. `postinstall` runs `patch-package`, so a patch
that no longer applies fails the install loudly rather than shipping
unpatched.

## Invariants

1. **No clipping detach on any list.** `removeClippedSubviews={false}`
   on every list in the app (table below) — clipping detach/reattach
   is a parallel producer of the mParent-set-but-absent state, and the
   sweep is closed so no list reintroduces it. Mount cost is bounded
   by `windowSize={7}` / `maxToRenderPerBatch={5}` (#331/#345) on the
   transcript; clipping only detached already-mounted cells, so
   disabling it does not mount more rows. Do not re-enable it to chase
   scroll perf without re-opening #357's evidence.
2. **The transcript list never unmounts on a loading toggle.** It stays
   mounted for the screen's lifetime; `isLoading` shows an opaque
   overlay (container background, so the previous session's rows are
   never visible behind the spinner) and hides the empty state. Any
   future loading/placeholder state follows the same rule: overlay,
   never swap.
3. **Cell keys are unique by construction.** `message.id` is the key
   (`messageKeyExtractor`). `parseMessages` dedupes a fetched page by
   id (last occurrence wins for info/parts, first-occurrence position);
   `buildMessageRows` skips any later duplicate id (first wins) so no
   producer — fetch, page merge, SSE — can emit duplicate keys.
4. **Unfocused screens must not generate mount moves** (reversed
   2026-12-17; the previous wording — "stacked screens re-render from
   the global store" — blessed the churn that produced the recurrence).
   The session screen renders `messageData` only when the global store
   is bound to its route id (`currentSession?.id === id`); a mismatch
   renders empty data under the opaque loading overlay, so a stacked
   transcript neither churns cells nor shows the previous session's
   rows. The sessions list freezes its rows snapshot while unfocused
   (`useIsFocused`) and applies fresh rows on focus, where it already
   refetches. Still no per-screen list remounts (`key=` on session id,
   conditional list rendering) — the gate is on data, not on mount.
5. **Window/metrics stability (#262/#331/#345) still holds:** row
   wrappers keep identity per message id, measured heights are cached
   by id with the epsilon deadband, `getItemLayout` offsets are
   monotonic prefix sums, no `maintainVisibleContentPosition`. See
   `src/lib/list-layout.ts`, `docs/byte-bound-retention.md`.

## Sibling sweep (2026-12-16, origin/main `d486b82`; closed 2026-12-17)

Command:

```
git grep -nE 'removeClippedSubviews|keyExtractor|windowSize|maxToRenderPerBatch|initialNumToRender|updateCellsBatchingPeriod|CellRendererComponent|inverted$|inverted[[:space:]]|<(FlatList|SectionList|VirtualizedList|BottomSheetFlatList|BottomSheetSectionList)' origin/main -- app src ':!*.test.*'
```

32 hits, 7 lists, 0 explicit `removeClippedSubviews` before the first
fix. The recurrence closed the sweep: every list is now explicit
`false`, so the Android default (true) survives nowhere. Per-list
decision:

| List | Shape | Decision |
|---|---|---|
| Transcript (`app/session/[id].tsx`) | inverted, custom cell, window-bounded, height churn from SSE/pages, stacked under pushed screens | `removeClippedSubviews={false}` + loading overlay + id dedupe + route/store binding gate (invariant 4) |
| Sessions (`app/(tabs)/index.tsx`) | full-screen, stays mounted under pushed session screen; not inverted, no loading swap (empty-component spinner) | `removeClippedSubviews={false}` + rows frozen while unfocused (invariant 4) |
| Connections (`app/(tabs)/connections.tsx`) | small, static, keys `item.id` unique | `removeClippedSubviews={false}` (sweep closure 2026-12-17) |
| DirectoryBrowserSheet (`BottomSheetFlatList`) | sheet-local, fresh mount per open, keys absolute path unique | `removeClippedSubviews={false}` (sweep closure) |
| DirectorySwitcher (`BottomSheetFlatList`) | sheet-local; dir-less rows keyed `default-${i}` (index-unique) | `removeClippedSubviews={false}` (sweep closure) |
| ModelPicker (`BottomSheetSectionList`) | sheet-local, static while open, keys `providerID/modelID` | `removeClippedSubviews={false}` explicit (sweep closure) |
| VariantPicker (`BottomSheetFlatList`) | sheet-local; null-id options keyed `auto-${i}` | `removeClippedSubviews={false}` (sweep closure); key fixed in the first fix |

A new list takes `removeClippedSubviews={false}` and a row in this
table in the same PR — no exceptions for small or sheet-local lists;
the recurrence showed the "no transition churn" judgement is exactly
where the surviving producer hid.
