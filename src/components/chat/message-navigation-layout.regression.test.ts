// Docked-strip layout guard for issue #214.
//
// Follow the existing source-level RN regression pattern: node:test cannot
// render native layouts. This guard fails on the floating-controls layout
// PR #215 shipped (controls drawn over message text, QA-rejected
// 2026-10-01) and on the paddingRight:76 gutter remediation: the strip
// must live in-flow below the list, never overlap content, and reuse the
// auto-follow threshold instead of duplicating it. Changed-head
// device/keyboard acceptance is still required.
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { MessageNavigation } from "../../lib/message-navigation.ts"
import { shouldAutoScroll, shouldShowScrollButton, transcriptSignature } from "../../lib/auto-scroll.ts"
import {
  anchorOffsetDelta,
  buildLayoutTable,
  buildMessageRows,
  FALLBACK_MESSAGE_HEIGHT_PX,
  indexAtOffset,
  layoutForIndex,
  recordMeasuredHeight,
} from "../../lib/list-layout.ts"

const source = readFileSync(new URL("../../../app/session/[id].tsx", import.meta.url), "utf8")
const sessionsSource = readFileSync(new URL("../../../app/(tabs)/index.tsx", import.meta.url), "utf8")

test("navigation strip is docked in-flow below the list, above StatusIndicator", () => {
  const strip = source.indexOf("[s.navStrip")
  assert.ok(strip >= 0, "docked navigation strip must exist")
  const listStart = source.indexOf("<FlatList")
  const status = source.indexOf("<StatusIndicator")
  assert.ok(listStart >= 0 && status >= 0, "list and StatusIndicator must exist")
  assert.ok(listStart < strip && strip < status, "strip must sit between the message list and StatusIndicator")
})

test("no floating navigation controls and no content gutter", () => {
  assert.doesNotMatch(source, /scrollBtn/, "floating Latest button (scrollBtn) must be removed")
  assert.doesNotMatch(source, /scrollControls/, "floating control stack must be removed")
  const messageList = source.match(/messageList:\s*\{([^}]+)\}/)?.[1] ?? ""
  assert.doesNotMatch(
    messageList,
    /paddingRight:\s*76|paddingLeft:\s*76/,
    "PR #215 gutter must not narrow messages",
  )
  assert.doesNotMatch(source, /contentOffset\.y\s*>\s*200/, "strip visibility must reuse shouldShowScrollButton, not a hardcoded 200")
  assert.match(source, /shouldShowScrollButton\(contentOffset\.y\)/, "strip visibility must reuse the auto-follow threshold")
})

test("strip is 56pt with a hairline top border and 44pt hit targets", () => {
  const strip = source.match(/navStrip:\s*\{([^}]+)\}/)?.[1] ?? ""
  assert.match(strip, /height:\s*56/, "strip must be 56pt tall")
  assert.match(strip, /borderTopWidth:\s*1/, "strip must have a hairline top border")
  const pill = source.match(/navPill:\s*\{([^}]+)\}/)?.[1] ?? ""
  const height = Number(pill.match(/minHeight:\s*(\d+)/)?.[1])
  assert.ok(height >= 44, "navigation pills must keep 44pt hit targets")
  assert.match(source, /navLatest:/, "Latest must be its own filled pill")
})

test("strip labels come from the string catalog, not hardcoded English", () => {
  for (const key of ["session.nav.previous", "session.nav.next", "session.nav.latest", "session.nav.counter"]) {
    assert.ok(source.includes(`"${key}"`), `strip must use i18n key ${key}`)
  }
  assert.match(source, /accessibilityLabel=\{t\("session\.nav\.\w+Label"\)\}/, "strip buttons must expose TalkBack labels")
})

test("error banners expose the full error with a Copy action (AF-4)", () => {
  assert.match(source, /session\.banners\.lastError/, "reconnect banner must show the last error line")
  assert.match(source, /session\.banners\.errorNextAction/, "session-error banner must show the next action")
  assert.ok(source.includes('"session.actions.copy"'), "both error banners must offer Copy")
  assert.doesNotMatch(source, /numberOfLines=\{3\}/, "session error must not be clamped to 3 lines")
})

// --- #262: VirtualizedList nested-update bounds ---------------------------
//
// Stage 1 harness scenario adapted to the repo's node --test pattern: the
// real list-layout helpers, MessageNavigation, and auto-scroll policy run
// a streaming transcript (tokens + scroll + seek taps) against a window
// model of VirtualizedList's bail rule — `_updateCellsToRender` setStates
// only when first/last or the render mask changes, and runs synchronously
// from layout/scroll callbacks. With stable id-cached metrics the nested
// depth per token stays ≤2; the oscillating-metrics control crosses
// React's 50-update guard, proving the scenario can catch the regression.

describe("#262 list wiring guards (session screen)", () => {
  test("FlatList props are stable: module keyExtractor, memoized callbacks, getItemLayout, no MVCP", () => {
    // Round 2: maintainVisibleContentPosition is removed — its
    // pending-scroll freeze and native anchor shifts feed the window
    // update. Insert-jump compensation is the anchor layout effect.
    assert.doesNotMatch(
      source,
      /maintainVisibleContentPosition=\{/,
      "MVCP must not be passed (round 2 breaker)",
    )
    assert.doesNotMatch(source, /const MVCP =/, "the MVCP module object must be gone")
    assert.match(source, /anchorReferenceDelta\(/, "anchor compensation must compute the table delta")
    assert.match(source, /indexAtOffset\(/, "the anchor row must come from the metrics table")
    assert.match(source, /keyExtractor=\{messageKeyExtractor\}/, "keyExtractor must be module-level")
    assert.match(source, /getItemLayout=\{getItemLayout\}/, "list must receive the stable metrics source")
    assert.match(source, /renderItem=\{renderMessage\}/, "renderItem must be a memoized callback")
    assert.match(source, /onLayout=\{handleListLayout\}/, "list onLayout must be a memoized callback")
    assert.match(
      source,
      /onScrollToIndexFailed=\{handleScrollToIndexFailed\}/,
      "onScrollToIndexFailed fallback must stay wired as a stable callback",
    )
    assert.match(source, /ListFooterComponent=\{listFooter\}/, "footer identity must not change per render")
    assert.match(source, /buildMessageRows\(/, "messageData must reuse row wrappers per message id")
  })

  test("round 2 breakers: ref-guarded nav index, layout-effect sync, scroll-driven seek, narrowed stores", () => {
    assert.match(
      source,
      /currentNavIndexRef\.current !== next/,
      "nav index must dispatch only on an actual change",
    )
    assert.doesNotMatch(
      source,
      /setCurrentNavIndex\(\(prev\)/,
      "the functional-updater shape renders per scroll event and must be gone",
    )
    assert.match(
      source,
      /useLayoutEffect\(\(\) => \{\s*nav\.sync\(navigableIds\)/,
      "nav.sync must run in a layout effect, never during render",
    )
    assert.doesNotMatch(source, /navRetry/, "the 100ms seek polling timer must be gone")
    assert.doesNotMatch(
      source,
      /setTimeout\(seekMessage/,
      "seek attempts must be scroll/layout/table-event driven, not timer driven",
    )
    assert.match(
      source,
      /if \(nav\.target\) scheduleSeek\(\)/,
      "scroll events must re-drive a pending seek",
    )
    assert.doesNotMatch(source, /useSessions\(\)/, "whole-store sessions subscription must be narrowed")
    assert.doesNotMatch(source, /useCatalog\(\)/, "whole-store catalog subscription must be narrowed")
    assert.doesNotMatch(source, /useConnections\(\)/, "whole-store connections subscription must be narrowed")
    assert.doesNotMatch(source, /useAuth\(\)/, "whole-store auth subscription must be narrowed")
    assert.match(source, /dragSuppressed:/, "auto-follow must receive the drag-suppression signal")
    assert.match(
      source,
      /lastDragAtRef\.current = Date\.now\(\)/,
      "drag start must stamp the suppression window",
    )
  })

  test("seek is deferred out of MessageCell onLayout and heights are epsilon-guarded", () => {
    assert.match(source, /if \(nav\.target === displayKey\) scheduleSeek\(\)/, "layout must schedule, not run, the seek")
    assert.doesNotMatch(
      source,
      /nav\.target === displayKey\) seekMessage\(\)/,
      "a synchronous seek inside onLayout re-enters the window update mid-commit",
    )
    assert.match(source, /requestAnimationFrame\(\(\) => \{\s*seekRaf\.current = null\s*seekMessage\(\)/, "seek must run coalesced after layout commit")
    assert.match(source, /recordHeight\(heightKeyRef\.current\.get\(displayKey\) \?\? displayKey, event\.nativeEvent\.layout\.height\)/, "cell heights feed the display-key + height-version cache (#360)")
  })

  test("scroll-button setter is ref-guarded and streaming follow is non-animated", () => {
    assert.match(source, /showScrollButtonRef\.current !== show/, "setter must dispatch only on an actual flip")
    assert.match(source, /if \(auto\) scrollToBottom\(false\)/, "token-driven follow must not animate")
    assert.match(
      source,
      /onPress=\{\(\) => scrollToBottom\(true\)\}/,
      "the explicit Latest tap keeps its animation",
    )
  })

  test("sessions-tab list uses the same stable keyExtractor/renderItem shape", () => {
    assert.match(sessionsSource, /keyExtractor=\{rowKeyExtractor\}/, "sessions keyExtractor must be module-level")
    assert.match(sessionsSource, /renderItem=\{renderRow\}/, "sessions renderItem must be a memoized callback")
    assert.match(sessionsSource, /const renderRow = useCallback\(/, "renderRow must be memoized")
  })

  test("header structure is untouched (owned by the #325 sibling fix)", () => {
    assert.match(source, /navigation\.setOptions\(\{/, "header options effect stays as-is")
    assert.match(source, /headerRight: \(\) => \(/, "headerRight shape stays as-is")
  })
})

describe("#262 streaming scenario: bounded nested updates per token", () => {
  const VISIBLE = 700
  const OVERSCAN = VISIBLE * 2

  function windowFor(lengths: number[], offsets: number[], offset: number) {
    let first = lengths.length - 1
    let last = 0
    for (let i = 0; i < lengths.length; i++) {
      if (offsets[i] + lengths[i] > offset - OVERSCAN) {
        first = i
        break
      }
    }
    for (let i = lengths.length - 1; i >= 0; i--) {
      if (offsets[i] < offset + VISIBLE + OVERSCAN) {
        last = i
        break
      }
    }
    return { first, last }
  }

  // Models _updateCellsToRender: recompute the window; setState (depth+1)
  // only when first/last changes; layout feedback runs between passes.
  // Returns the nested depth at which the update bails (50 = guard trip).
  function settleDepth(
    metrics: () => { lengths: number[]; offsets: number[] },
    offset: number,
    feedback: (depth: number) => void,
  ): number {
    let state = { first: -1, last: -1 }
    let depth = 0
    while (depth < 50) {
      const m = metrics()
      const next = windowFor(m.lengths, m.offsets, offset)
      if (next.first === state.first && next.last === state.last) return depth
      state = next
      depth += 1
      feedback(depth)
    }
    return depth
  }

  test("oscillating metrics cross the 50-update guard; stable id-cached metrics bail", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `m${i}`)
    const trueHeights = new Map(ids.map((id) => [id, 100]))
    const cache = new Map(trueHeights)
    const table = buildLayoutTable(ids, cache, 16)
    // Park the render-window edge 3px before a cell boundary deep in the
    // list, so a ±6px shift of every later offset flips the window.
    const boundary = table.offsets[40]
    const offset = boundary - VISIBLE - OVERSCAN + 3

    // Stable source: layout jitter of ±0.3px is epsilon-guarded away.
    let jitter = 0.3
    const stableDepth = settleDepth(
      () => buildLayoutTable(ids, cache, 16),
      offset,
      () => {
        jitter = -jitter
        recordMeasuredHeight(cache, "m0", 100 + jitter)
      },
    )
    assert.ok(stableDepth <= 2, `stable metrics must bail within 2 nested updates, got ${stableDepth}`)

    // Oscillating source: index-keyed measured feedback flips the first
    // cell's height every pass, shifting all prefix offsets.
    const oscillating = new Map(trueHeights)
    let flip = -6
    const oscillatingDepth = settleDepth(
      () => buildLayoutTable(ids, oscillating, 16),
      offset,
      () => {
        flip = -flip
        oscillating.set("m0", 100 + flip)
      },
    )
    assert.equal(oscillatingDepth, 50, "oscillating metrics must trip the guard (scenario sensitivity)")
  })

  test("120 streamed tokens + scroll + seek taps: no guard trip, bounded work per token", () => {
    // Transcript ground truth, oldest -> newest, fractional heights like
    // markdown text + image aspect heights on the S/T devices.
    const trueHeights = new Map<string, number>()
    const messages: Array<{ id: string; role: "user" | "assistant" }> = []
    const partsById: Record<string, Array<{ text: string }>> = {}
    for (let i = 0; i < 120; i++) {
      const id = `m${i}`
      const frac = i % 4 === 0 ? 0.3636 : i % 4 === 1 ? 0.7272 : i % 4 === 2 ? 0.1818 : 0.5454
      trueHeights.set(id, 60 + ((i * 37) % 240) + frac)
      messages.push({ id, role: i % 2 === 0 ? "user" : "assistant" })
      partsById[id] = [{ text: "x".repeat(20) }]
    }

    const rowCache = new Map()
    const heightCache = new Map<string, number>()
    const nav = new MessageNavigation()
    nav.height = VISIBLE
    let offset = 0
    let table = buildLayoutTable([], heightCache, 16)
    let ids: string[] = []
    // Before the first mount the empty table still backs getItemLayout
    // with a positive estimate length.
    assert.ok(table.estimate > 0, "empty table yields a positive estimate")
    assert.ok(layoutForIndex(table, 0).length > 0, "empty-table lookup yields a positive length")

    const driverCalls: string[] = []
    const driver = {
      scrollToOffset(params: { offset: number; animated: boolean }) {
        driverCalls.push("offset")
        offset = Math.max(0, params.offset)
        mountWindow()
      },
      scrollToIndex(params: { index: number; viewPosition: number; animated: boolean }) {
        driverCalls.push("index")
        const frame = layoutForIndex(table, params.index)
        offset = Math.max(0, frame.offset - params.viewPosition * (VISIBLE - frame.length))
        mountWindow()
      },
    }

    let pendingSeek = false
    // Simulated cell onLayout: records frame + height, schedules the seek.
    // It must never call the driver synchronously (#262 item 5).
    function cellLayout(id: string, y: number, height: number) {
      nav.frames.set(id, { y, height })
      recordMeasuredHeight(heightCache, id, height)
      if (nav.target === id) pendingSeek = true
    }

    function mountWindow() {
      table = buildLayoutTable(ids, heightCache, 16)
      const { first, last } = windowFor(table.lengths, table.offsets, offset)
      const mounted = new Set<string>()
      for (let i = first; i <= last; i++) {
        mounted.add(ids[i])
        cellLayout(ids[i], table.offsets[i], trueHeights.get(ids[i])!)
      }
      for (const id of [...nav.frames.keys()]) {
        if (!mounted.has(id)) nav.frames.delete(id)
      }
      // Deferred layout-table rebuild lands after the commit.
      table = buildLayoutTable(ids, heightCache, 16)
      const settled = windowFor(table.lengths, table.offsets, offset)
      for (let i = settled.first; i <= settled.last; i++) {
        nav.frames.set(ids[i], { y: table.offsets[i], height: trueHeights.get(ids[i])! })
      }
    }

    function runSeek() {
      let attempt = 0
      while (nav.seek(driver, attempt++)) {
        assert.ok(attempt <= 25, "seek retry loop must terminate")
      }
    }

    function flushSeek() {
      if (!pendingSeek) return
      pendingSeek = false
      runSeek()
    }

    function tapPrevious() {
      const before = driverCalls.length
      if (nav.move(1) === undefined) return false
      runSeek()
      flushSeek()
      assert.ok(driverCalls.length > before, "tap seek runs through the driver")
      return true
    }

    let removedId: string | undefined
    let noPartsRow: ReturnType<typeof buildMessageRows>[number] | undefined
    let prevRows: ReturnType<typeof buildMessageRows> = []
    let prevSignature: string | null = null
    let showDispatches = 0
    let scrollEvents = 0
    let showRef = false
    let maxDepth = 0
    let jitter = 0.3

    for (let tok = 0; tok < 120; tok++) {
      // Streaming token: the newest message grows (new message + parts).
      const newestId = messages[messages.length - 1].id
      trueHeights.set(newestId, trueHeights.get(newestId)! + 14)
      messages[messages.length - 1] = { ...messages[messages.length - 1] }
      partsById[newestId] = [{ text: "x".repeat(20 + tok * 12) }]
      if (tok === 30 || tok === 60) {
        // Markdown image aspect resolves: a visible cell grows at once.
        const id = messages[messages.length - 12].id
        trueHeights.set(id, trueHeights.get(id)! + 180)
      }
      if (tok === 40) {
        // Older page lands (prepend): every index shifts.
        const older = Array.from({ length: 40 }, (_, i) => ({ id: `old${i}`, role: "assistant" as const }))
        for (const m of older) {
          trueHeights.set(m.id, 90.37)
          partsById[m.id] = [{ text: "y" }]
        }
        messages.unshift(...older)
      }
      if (tok % 10 === 9) {
        // New assistant turn shifts every index by one.
        const id = `turn${tok}`
        trueHeights.set(id, 96.37)
        partsById[id] = [{ text: "z".repeat(40) }]
        messages.push({ id, role: "assistant" })
      }
      if (tok === 45) {
        // A quiet message is deleted mid-stream.
        removedId = messages[5].id
        messages.splice(5, 1)
      }
      if (tok === 46) {
        // A message whose parts have not loaded yet joins mid-list.
        trueHeights.set("noparts", 80.37)
        messages.splice(10, 0, { id: "noparts", role: "user" })
      }
      if (tok === 49) {
        // A cell whose layout height is degenerate (sub-0.5dp).
        trueHeights.set("degenerate", 0.3)
        partsById["degenerate"] = [{ text: "d" }]
        messages.splice(8, 0, { id: "degenerate", role: "assistant" })
      }

      const rows = buildMessageRows(messages, partsById, rowCache, () => true)
      // Wrapper reuse: at most the streaming row (plus brand-new rows)
      // may be fresh; every pre-existing quiet row keeps identity.
      if (prevRows.length > 0) {
        const prevById = new Map(prevRows.map((r) => [r.message.id, r]))
        let fresh = 0
        for (const row of rows) {
          const prev = prevById.get(row.message.id)
          if (prev && prev !== row) fresh += 1
        }
        assert.ok(fresh <= 1, `token ${tok}: ${fresh} pre-existing rows churned, expected ≤1 (streaming row)`)
      }
      if (tok === 45) {
        // The deletion prunes the wrapper cache in the same rebuild.
        assert.equal(rowCache.has(removedId), false, "removed message leaves the wrapper cache")
        assert.ok(!rows.some((r) => r.message.id === removedId), "removed message leaves the rows")
      }
      if (tok === 46) noPartsRow = rows.find((r) => r.message.id === "noparts")
      if (tok === 47) {
        // Missing parts share one stable empty array, so the wrapper
        // still reuses across tokens like any quiet row.
        assert.equal(
          rows.find((r) => r.message.id === "noparts"),
          noPartsRow,
          "missing-parts row keeps its wrapper across tokens",
        )
      }
      prevRows = rows
      ids = rows.map((r) => r.message.id)
      nav.sync(ids)
      mountWindow()

      // Scroll program: follow at bottom, read history, fling, drag.
      if (tok >= 20 && tok < 30) offset = 2600
      if (tok >= 30 && tok < 60) offset += 121.36
      if (tok >= 60 && tok < 90 && tok % 3 === 0) offset += 7.27
      scrollEvents += 1
      nav.observe(offset, VISIBLE)
      const show = shouldShowScrollButton(offset)
      if (showRef !== show) {
        showRef = show
        showDispatches += 1
      }

      // Nested-update depth for this token under stable metrics + jitter.
      const depth = settleDepth(
        () => buildLayoutTable(ids, heightCache, 16),
        offset,
        () => {
          jitter = -jitter
          recordMeasuredHeight(heightCache, ids[0], trueHeights.get(ids[0])! + jitter)
        },
      )
      maxDepth = Math.max(maxDepth, depth)
      assert.ok(depth < 50, `token ${tok}: nested depth ${depth} must stay below the 50-update guard`)
      assert.ok(depth <= 2, `token ${tok}: nested depth ${depth} must be ≤2 with stable metrics`)

      if (tok === 48) {
        // Deadband edges through real layout events on a quiet mounted
        // cell: a 1px move is jitter, a 2px move is a real change.
        const quietId = ids.find((id) => id !== ids[0] && heightCache.has(id))!
        const cached = heightCache.get(quietId)!
        const y = table.offsets[ids.indexOf(quietId)]
        cellLayout(quietId, y, cached + 1)
        table = buildLayoutTable(ids, heightCache, 16)
        assert.equal(
          table.lengths[ids.indexOf(quietId)],
          cached,
          "a 1px layout move stays inside the deadband",
        )
        cellLayout(quietId, y, cached + 2)
        table = buildLayoutTable(ids, heightCache, 16)
        assert.equal(
          table.lengths[ids.indexOf(quietId)],
          cached + 2,
          "a 2px layout move is a real height change",
        )
      }

      if (tok === 49) {
        // Degenerate layout events (NaN, zero, sub-0.5dp) are not
        // measurements: the cell keeps the estimate length and the
        // table stays strictly increasing.
        const degIndex = ids.indexOf("degenerate")
        const degY = table.offsets[degIndex]
        cellLayout("degenerate", degY, Number.NaN)
        cellLayout("degenerate", degY, 0)
        cellLayout("degenerate", degY, 0.3)
        assert.equal(heightCache.has("degenerate"), false, "degenerate heights never enter the cache")
        table = buildLayoutTable(ids, heightCache, 16)
        // Round 2: the estimate is the CONSTANT fallback, never derived
        // from measured heights — an average-based estimate shifted
        // every unmeasured offset on each new measurement (drift).
        assert.equal(table.estimate, FALLBACK_MESSAGE_HEIGHT_PX, "estimate is the constant fallback")
        assert.equal(table.lengths[degIndex], table.estimate, "unmeasured cell uses the estimate length")
        // No drift: measuring another row must not move any unmeasured
        // row's offset.
        const unmeasuredBefore = ids
          .map((id, i) => ({ id, offset: table.offsets[i] }))
          .filter(({ id }) => !heightCache.has(id))
        const freshId = unmeasuredBefore[0]?.id
        if (freshId) {
          recordMeasuredHeight(heightCache, freshId, 333)
          const rebuilt = buildLayoutTable(ids, heightCache, 16)
          assert.equal(rebuilt.estimate, FALLBACK_MESSAGE_HEIGHT_PX, "estimate stays constant after measurements")
          for (const { id, offset } of unmeasuredBefore) {
            if (id === freshId) continue
            const idx = ids.indexOf(id)
            // Rows after the newly measured one shift by exactly its
            // one-time length change; rows before it do not move.
            const freshIdx = ids.indexOf(freshId)
            const expectedShift = idx > freshIdx ? 333 - FALLBACK_MESSAGE_HEIGHT_PX : 0
            assert.equal(
              rebuilt.offsets[idx] - offset,
              expectedShift,
              `unmeasured row ${id} offset moves only by the one-time measured change ahead of it`,
            )
          }
        }
        for (let i = 0; i < table.lengths.length; i++) {
          assert.ok(table.lengths[i] > 0, `length ${i} must be > 0`)
          if (i > 0) assert.ok(table.offsets[i] > table.offsets[i - 1], `offsets must strictly increase at ${i}`)
        }
        // getItemLayout past the end stays monotonic.
        const last = layoutForIndex(table, ids.length - 1)
        const beyond = layoutForIndex(table, ids.length)
        const further = layoutForIndex(table, ids.length + 3)
        assert.ok(beyond.offset > last.offset, "out-of-range offset stays monotonic")
        assert.ok(further.offset > beyond.offset, "further out-of-range offsets keep increasing")
      }

      // Auto-follow: only while already at the bottom.
      const signature = transcriptSignature(rows.length, partsById[newestId][0].text.length)
      const auto = shouldAutoScroll({ offsetY: offset, previousSignature: prevSignature, currentSignature: signature })
      prevSignature = signature
      if (offset <= 200) {
        if (auto) offset = 0
      } else {
        assert.equal(auto, false, `token ${tok}: scrolled-up reader must not be yanked to the bottom`)
      }

      // Seek taps: one mid-stream, then a rapid Previous walk (#214).
      if (tok === 50) {
        assert.ok(tapPrevious(), "mid-stream Previous tap must move")
        assert.equal(nav.target, undefined, "seek must settle on the target frame")
      }
      if (tok >= 70 && tok < 90) {
        // Combined timeline (#262 round 2, FTL v6 shape): a deletion and
        // a turn insert land mid-walk while seeks are in flight and
        // image heights resolve — the walk must still settle per tap.
        if (tok === 75) {
          messages.splice(20, 1)
          const rowsAfterDelete = buildMessageRows(messages, partsById, rowCache, () => true)
          ids = rowsAfterDelete.map((r) => r.message.id)
          nav.sync(ids)
          mountWindow()
        }
        if (tok === 80) {
          trueHeights.set("walkturn", 140.37)
          partsById["walkturn"] = [{ text: "w".repeat(60) }]
          messages.push({ id: "walkturn", role: "assistant" })
          const imgId = messages[messages.length - 15].id
          trueHeights.set(imgId, trueHeights.get(imgId)! + 220)
          const rowsAfterTurn = buildMessageRows(messages, partsById, rowCache, () => true)
          ids = rowsAfterTurn.map((r) => r.message.id)
          nav.sync(ids)
          mountWindow()
        }
        tapPrevious()
        assert.equal(nav.target, undefined, `token ${tok}: rapid Previous walk must settle each tap`)
      }
      flushSeek()
    }

    assert.ok(maxDepth <= 2, `max nested depth ${maxDepth} across 120 tokens must be ≤2`)
    assert.ok(
      showDispatches <= 4,
      `ref-guarded setter dispatched ${showDispatches}× over ${scrollEvents} scroll events (threshold crossings only)`,
    )
    // Final position: the Previous walk landed on a real navigable row.
    assert.ok(nav.current() >= 0, "navigation anchor must resolve after the walk")
  })

  test("the deferred seek settles the target on its measured frame", () => {
    const nav = new MessageNavigation()
    nav.sync(["new", "mid", "old"])
    nav.height = 100
    nav.frames.set("new", { y: 0, height: 100 })
    nav.frames.set("mid", { y: 100, height: 100 })
    const calls: string[] = []
    const driver = {
      scrollToOffset() {
        calls.push("offset")
      },
      scrollToIndex() {
        calls.push("index")
      },
    }
    assert.equal(nav.move(1), 1)
    assert.equal(nav.move(1), 2)
    // The target's frame lands via onLayout: record + schedule only.
    // (The synchronous-scroll guard itself is the source test above.)
    let pendingSeek = false
    nav.frames.set("old", { y: 200, height: 500 })
    if (nav.target === "old") pendingSeek = true
    // After the layout commit the coalesced seek runs and settles.
    if (pendingSeek) nav.seek(driver, 0)
    assert.deepEqual(calls, ["offset"], "deferred seek scrolls straight to the measured destination")
    assert.equal(nav.target, undefined, "seek completes on the real frame")
    assert.equal(nav.current(), 2, "anchor lands on the target message")
  })

  test("anchor compensation holds a scrolled-up reader across inserts, growth, and deletion", () => {
    // Inverted list order (newest first). Reader parked mid-history.
    const heights = new Map<string, number>([
      ["n0", 100],
      ["n1", 200],
      ["n2", 150],
      ["n3", 300],
      ["n4", 120],
    ])
    let ids = ["n0", "n1", "n2", "n3", "n4"]
    let table = buildLayoutTable(ids, heights, 16)
    let offset = table.offsets[2] + 40 // inside n2
    const anchorIndex = indexAtOffset(table, offset)
    assert.equal(ids[anchorIndex], "n2", "anchor is the row at the viewport's newest edge")
    const anchorId = ids[anchorIndex]
    const anchorViewportPos = table.offsets[anchorIndex] - offset

    // A turn inserts at index 0 and the streaming row grows: the
    // anchor's table offset moves; compensation shifts the scroll
    // offset by the same delta, so the anchor stays put on screen.
    heights.set("n0", 260)
    heights.set("new", 90)
    const nextIds = ["new", ...ids]
    const nextTable = buildLayoutTable(nextIds, heights, 16)
    const delta = anchorOffsetDelta(ids, table, nextIds, nextTable, anchorId)
    assert.equal(delta, 90 + 160, "delta is the inserted length plus the growth ahead of the anchor")
    offset += delta!
    assert.equal(
      nextTable.offsets[nextIds.indexOf(anchorId)] - offset,
      anchorViewportPos,
      "compensated reader sees the anchor at the same viewport position",
    )
    ids = nextIds
    table = nextTable

    // Growth BEHIND the anchor (older rows) must not move the reader.
    heights.set("n4", 400)
    const grownTable = buildLayoutTable(ids, heights, 16)
    assert.equal(anchorOffsetDelta(ids, table, ids, grownTable, anchorId), 0, "older growth does not shift the anchor")
    table = grownTable

    // The anchor row itself is deleted: no delta, caller re-anchors.
    const afterDelete = ids.filter((id) => id !== anchorId)
    const deleteTable = buildLayoutTable(afterDelete, heights, 16)
    assert.equal(
      anchorOffsetDelta(ids, table, afterDelete, deleteTable, anchorId),
      null,
      "deleted anchor yields no compensation delta",
    )
    const reanchored = indexAtOffset(deleteTable, offset)
    assert.ok(afterDelete[reanchored], "re-anchor resolves to a surviving row")
  })

  test("scroll-event-driven seek terminates: attempts come from scroll events, capped at 20", () => {
    const nav = new MessageNavigation()
    const ids = Array.from({ length: 80 }, (_, i) => `s${i}`)
    nav.sync(ids)
    nav.height = 700
    nav.offset = 0
    // Only the first window is mounted; the target is far older.
    for (let i = 0; i < 8; i++) nav.frames.set(ids[i], { y: i * 120, height: 120 })
    assert.equal(nav.current(), 5, "visible anchor derives from mounted frames")
    let index = -1
    for (let i = 0; i < 30; i++) index = nav.move(1) ?? index
    assert.equal(index, 35, "walk targets a far row")
    const target = nav.target!
    // Driver: each scroll mounts the window around the new offset and
    // fires a scroll event, which (round 2 wiring) drives the next
    // seek attempt — no timer involved.
    let attempts = 0
    let scrollEvents = 0
    let pendingDrive = false
    const driver = {
      scrollToOffset(params: { offset: number; animated: boolean }) {
        nav.offset = Math.max(0, params.offset)
        scrollEvents += 1
        mountAround(nav.offset)
      },
      scrollToIndex(params: { index: number; viewPosition: number; animated: boolean }) {
        nav.offset = Math.max(0, params.index * 120 - 580)
        scrollEvents += 1
        mountAround(nav.offset)
      },
    }
    function mountAround(off: number) {
      const first = Math.max(0, Math.floor(off / 120) - 2)
      for (let i = first; i < Math.min(ids.length, first + 12); i++) {
        nav.frames.set(ids[i], { y: i * 120, height: 120 })
      }
      // Round 2 wiring coalesces the re-drive through scheduleSeek's
      // RAF: the scroll event schedules, never recurses synchronously.
      if (nav.target) pendingDrive = true
    }
    // Initial attempt from the tap; subsequent attempts only from the
    // scroll events the driver fires (flushed like the RAF would).
    nav.seek(driver, attempts++)
    while (pendingDrive) {
      pendingDrive = false
      if (nav.target) nav.seek(driver, attempts++)
      assert.ok(attempts <= 21, "scroll-driven seek must terminate")
    }
    assert.ok(attempts <= 21, `seek attempts ${attempts} must respect the cap`)
    assert.equal(nav.target, undefined, "scroll-driven seek settles on the target")
    assert.equal(nav.current(), 35, "anchor lands on the far target")
    assert.ok(scrollEvents > 0, "seek advanced through scroll events")
  })
})

// --- #357 recurrence: unfocused screens generate no mount moves --------
//
// OPENCODE-MOBILE-7 recurred on 0.4.33 after the clipping fix: the
// producer was transition retention (screens animation-cancel leak)
// plus global-store churn on unfocused screens (docs/transcript-list.md
// invariant 4, reversed). These source assertions pin the app-side
// gates and the native patches so neither can silently regress.

test("#357: transcript rows render only when the store is bound to the route id", () => {
  assert.match(source, /const sessionBound = currentSession\?\.id === id/, "route/store binding gate must exist")
  assert.match(
    source,
    /const isLoading = storeLoading \|\| !sessionBound/,
    "loading overlay must cover the route/store mismatch",
  )
  assert.match(source, /sessionBound\s*\n?\s*\? buildMessageRows/, "messageData must be gated on sessionBound")
  assert.match(source, /: EMPTY_ROWS/, "mismatch must render stable empty data, not the other session's rows")
})

test("#357: sessions list freezes its rows snapshot while unfocused", () => {
  assert.match(sessionsSource, /const isFocused = useIsFocused\(\)/, "sessions list must track focus")
  assert.match(
    sessionsSource,
    /if \(isFocused\) setRows\(liveRows\)/,
    "fresh rows must apply only while focused",
  )
  assert.match(sessionsSource, /<FlatList data=\{rows\}/, "list must render the frozen snapshot, not live rows")
})

test("#357: every list is explicit removeClippedSubviews={false}", () => {
  const lists: Array<[string, string]> = [
    ["../../../app/session/[id].tsx", "transcript"],
    ["../../../app/(tabs)/index.tsx", "sessions"],
    ["../../../app/(tabs)/connections.tsx", "connections"],
    ["./DirectoryBrowserSheet.tsx", "DirectoryBrowserSheet"],
    ["./DirectorySwitcher.tsx", "DirectorySwitcher"],
    ["./VariantPicker.tsx", "VariantPicker"],
    ["./ModelPicker.tsx", "ModelPicker"],
  ]
  for (const [path, name] of lists) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.match(text, /removeClippedSubviews=\{false\}/, `${name} list must disable clipping detach`)
    assert.doesNotMatch(text, /removeClippedSubviews=\{true\}/, `${name} list must not re-enable clipping`)
  }
})

test("#357: native transition-retention patches are present and pinned", () => {
  const rnPatch = readFileSync(new URL("../../../patches/react-native+0.81.5.patch", import.meta.url), "utf8")
  assert.match(rnPatch, /SurfaceMountingManager\.java/, "RN patch must target SurfaceMountingManager")
  assert.match(
    rnPatch,
    /\+.*\(\(ViewGroup\) viewParent\)\.endViewTransition\(view\);/,
    "addViewAt guard must end the view transition before removeView",
  )
  const screensPatch = readFileSync(
    new URL("../../../patches/react-native-screens+4.16.0.patch", import.meta.url),
    "utf8",
  )
  assert.match(screensPatch, /ScreenAnimationDelegate\.kt/, "screens patch must target ScreenAnimationDelegate")
  assert.match(
    screensPatch,
    /\+.*wrapper\.screen\.endRemovalTransition\(\)/,
    "onAnimationCancel must end the removal transition",
  )
})

test("#360 AC8/AC11: cross-kind anchor compensation, reducer identity, intrinsic segment measure", () => {
  // AC8: compensation carries the prev-key -> next-key reference pair;
  // the single-key anchorOffsetDelta lookup is null on cross-kind
  // transitions and must not be the screen's compensation path.
  assert.match(source, /anchorReferenceDelta\(/, "compensation uses prev/next reference pair")
  assert.doesNotMatch(source, /anchorOffsetDelta\(/, "single-key delta cannot compensate cross-kind remaps")
  // Same-key sequence growth below the anchored member must compensate
  // too: the pair comes from the pure builder (within-row reference
  // whenever either side is a sequence), never gated on a key /
  // intra-cell / cell-nullness transition in the screen.
  assert.match(source, /anchorReferencePair\(/, "compensation pair built by the pure helper")
  assert.doesNotMatch(source, /const transition =/, "within-row reference must not be transition-gated")
  assert.match(source, /type: "anchorUpdate"/, "scroll anchor identity dispatched to reducer")
  assert.match(source, /type: "navUpdate"/, "nav identity dispatched to reducer")
  assert.match(source, /onMemberLayout=\{onSequenceMemberLayout\}/, "member heights feed intra-cell offsets")
  // AC11: counts/duration widths come only from the offscreen intrinsic
  // measure copies, never the laid-out (already shrunk) visible texts.
  const rowSource = readFileSync(new URL("./SequenceRow.tsx", import.meta.url), "utf8")
  assert.match(rowSource, /measureText/, "intrinsic measure copies present")
  assert.equal(rowSource.match(/setCountsWidth\(/g)?.length, 1, "counts width set only by measure copy")
  assert.equal(rowSource.match(/setDurationWidth\(/g)?.length, 1, "duration width set only by measure copy")
  assert.match(rowSource, /indicatorWidth:/, "indicator segment budgeted in row layout")
})
