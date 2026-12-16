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
| OPENCODE-MOBILE-7 (#357) | `SurfaceMountingManager.addViewAt` → `ReactClippingViewManager.addView` → `ViewGroup.addViewInner`: "The specified child already has a parent" (Fabric mount item, child inserted at index 0/1 of a plain `ReactViewGroup`) | session select + async load burst + further touches, ~1.5–8s after select; fired on 0.4.16/0.4.17/0.4.27/0.4.32 |
| OPENCODE-MOBILE-B | `ReactViewGroup.updateClippingToRect`: "Invalid clipping state" | same clipping bookkeeping family |

-6 and -7 are distinct mechanisms (prop update vs mount item; the #328
header guard cannot influence `addViewAt`). They share only the family:
Fabric view-hierarchy inconsistency concentrated in the session-entry
window, where async store resolution races the native screen transition.

### The -7 mechanism (hypothesis, mechanism-eliminated, not repro-proven)

Shipped RN 0.81.5 `SurfaceMountingManager.addViewAt` already guards an
already-parented child: it `removeView`s the child from its old parent
before inserting. The crash happening anyway means that removal was a
no-op — the child's `mParent` was set but the child was absent from the
old parent's child array (Android `removeView` returns silently then).
Two producers of that state were present on every firing version:

1. **Clipping detach/reattach** — `removeClippedSubviews` defaults to
   `true` on Android and no list in the repo set it explicitly, so the
   inverted transcript's content container ran the
   `allChildren`/`removeViewInLayout`/`addViewInLayout` state machine
   over cells whose heights churn as pages/SSE land.
2. **View-transition retention** — react-native-screens'
   `startRemovalTransition` marks descendants of a popping screen as
   transitioning; removed views keep `mParent` until the transition
   ends. Stacked session screens stay mounted under a pushed one and
   re-render from the same global `messages`, so two inverted lists
   churn cells with the same keys during push/pop.

Amplifiers in the same window: the `isLoading ? spinner : <FlatList>`
swap fully unmounted/remounted the list on every cold select (and SSE
flips `isLoading` back), and duplicate `message.id` keys were possible
by construction (no dedupe in `parseMessages`/`buildMessageRows`) — a
classic same-native-view-two-parents source. The fix removes all four
producers/amplifiers; proof is the extended header-race harness
(Phase 5) plus the shipped-build Sentry watch for -7/-B. At ~6 events
in 6 weeks the crash is not deterministically reproducible, so a clean
harness run bounds but does not prove; the watch closes the issue.

## Invariants

1. **No clipping detach on transition-churning lists.**
   `removeClippedSubviews={false}` on the transcript list and the
   sessions list (table below). Mount cost is bounded by
   `windowSize={7}` / `maxToRenderPerBatch={5}` (#331/#345); clipping
   only detached already-mounted cells, so disabling it does not mount
   more rows. Do not re-enable it to chase scroll perf without
   re-opening #357's evidence.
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
4. **Stacked screens re-render from the global store.** An underlying
   session screen is not frozen; invariants 1–3 are what make that
   safe during push/pop. Do not add per-screen list remounts
   (`key=` on session id, conditional list rendering) to "fix" stale
   rows — that reintroduces mount-batch churn in the transition window.
5. **Window/metrics stability (#262/#331/#345) still holds:** row
   wrappers keep identity per message id, measured heights are cached
   by id with the epsilon deadband, `getItemLayout` offsets are
   monotonic prefix sums, no `maintainVisibleContentPosition`. See
   `src/lib/list-layout.ts`, `docs/byte-bound-retention.md`.

## Sibling sweep (2026-12-16, origin/main `d486b82`)

Command:

```
git grep -nE 'removeClippedSubviews|keyExtractor|windowSize|maxToRenderPerBatch|initialNumToRender|updateCellsBatchingPeriod|CellRendererComponent|inverted$|inverted[[:space:]]|<(FlatList|SectionList|VirtualizedList|BottomSheetFlatList|BottomSheetSectionList)' origin/main -- app src ':!*.test.*'
```

32 hits, 7 lists, 0 explicit `removeClippedSubviews` before this fix.
Per-list decision:

| List | Shape | Decision |
|---|---|---|
| Transcript (`app/session/[id].tsx`) | inverted, custom cell, window-bounded, height churn from SSE/pages, loading swap, stacked-screen re-render | `removeClippedSubviews={false}` + loading overlay + id dedupe (this fix) |
| Sessions (`app/(tabs)/index.tsx`) | full-screen, stays mounted under pushed session screen, re-renders from global store during push/pop; not inverted, no loading swap (empty-component spinner) | `removeClippedSubviews={false}` (same clipping + transition-retention shape, minus inversion) |
| Connections (`app/(tabs)/connections.tsx`) | small, static, keys `item.id` unique | keep Android default; no transition churn |
| DirectoryBrowserSheet (`BottomSheetFlatList`) | sheet-local, fresh mount per open, keys absolute path unique | keep default |
| DirectorySwitcher (`BottomSheetFlatList`) | sheet-local; dir-less rows keyed `default-${i}` (index-unique) | keep default |
| ModelPicker (`BottomSheetSectionList`) | sheet-local, static while open, keys `providerID/modelID` | keep default |
| VariantPicker (`BottomSheetFlatList`) | sheet-local; null-id options all keyed `"auto"` — collision if >1 | keep default; key fixed to `auto-${i}` for null ids |

A new list that is inverted, full-screen across a navigation
transition, or fed by a global store during transitions takes
`removeClippedSubviews={false}` and a row in this table in the same PR.
