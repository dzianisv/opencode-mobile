// AC-mapped tests for the compact chat grouping summary (issue #320).
// New file justified by genuinely new behavior: the parts -> group summary
// derivation (counts, duration, running title, failure state) and the
// mode/threshold presentation rule did not exist before this feature.
// AC1 (one group for many tools), AC3 (running title), AC4 (failure state,
// single + multi), AC5 (thresholds).
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  activityPresentation,
  categorizeTool,
  formatGroupDuration,
  summarizeActivity,
  visibleToolCards,
  type ActivityPartLike,
} from "./chat-activity-group.ts"

function tool(
  name: string,
  status: "pending" | "running" | "completed" | "error",
  extra: Partial<ActivityPartLike> = {},
): ActivityPartLike {
  return { type: "tool", tool: name, state: { status, title: `${name} title` }, ...extra }
}

function timed(part: ActivityPartLike, start: number, end?: number): ActivityPartLike {
  return { ...part, state: { ...part.state, time: { start, end } } }
}

test("AC1: 30 tool parts summarize to one group count", () => {
  const parts = Array.from({ length: 30 }, () => tool("read", "completed"))
  const summary = summarizeActivity(parts)
  assert.equal(summary.count, 30)
  assert.equal(summary.reads, 30)
  assert.equal(activityPresentation("compact", summary.count), "group")
  assert.equal(activityPresentation("messages", summary.count), "chip")
})

test("reasoning counts once however many reasoning parts exist", () => {
  const parts: ActivityPartLike[] = [
    { type: "reasoning", text: "thinking one" },
    { type: "reasoning", text: "thinking two" },
    tool("bash", "completed"),
  ]
  const summary = summarizeActivity(parts)
  assert.equal(summary.count, 2)
  assert.equal(summary.hasReasoning, true)
})

test("empty reasoning and file attachments are not activity", () => {
  const parts: ActivityPartLike[] = [
    { type: "reasoning", text: "" },
    { type: "file", text: undefined },
    { type: "text", text: "hello" },
    { type: "step-start" },
    tool("edit", "completed"),
  ]
  const summary = summarizeActivity(parts)
  assert.equal(summary.count, 1)
  assert.equal(summary.hasReasoning, false)
  assert.equal(summary.edits, 1)
})

test("categories: edit/write/patch -> edits, bash/shell -> commands, read/search/list -> reads, rest unnamed", () => {
  assert.equal(categorizeTool("edit"), "edits")
  assert.equal(categorizeTool("write"), "edits")
  assert.equal(categorizeTool("apply_patch"), "edits")
  assert.equal(categorizeTool("bash"), "commands")
  assert.equal(categorizeTool("shell"), "commands")
  assert.equal(categorizeTool("read"), "reads")
  assert.equal(categorizeTool("grep"), "reads")
  assert.equal(categorizeTool("list"), "reads")
  assert.equal(categorizeTool("task"), null)
  assert.equal(categorizeTool(undefined), null)

  const summary = summarizeActivity([
    tool("edit", "completed"),
    tool("write", "completed"),
    tool("bash", "completed"),
    tool("read", "completed"),
    tool("task", "completed"),
  ])
  assert.equal(summary.count, 5)
  assert.equal(summary.edits, 2)
  assert.equal(summary.commands, 1)
  assert.equal(summary.reads, 1)
  assert.equal(summary.unnamed, 1)
})

test("duration formats: 0.5s under a second, 41s, 1m 04s at a minute", () => {
  assert.equal(formatGroupDuration(500), "0.5s")
  assert.equal(formatGroupDuration(0), "0.0s")
  assert.equal(formatGroupDuration(41_000), "41s")
  assert.equal(formatGroupDuration(59_900), "59s")
  assert.equal(formatGroupDuration(64_000), "1m 04s")
  assert.equal(formatGroupDuration(125_000), "2m 05s")
})

test("duration is last end minus first start across activity parts", () => {
  const summary = summarizeActivity([
    timed(tool("read", "completed"), 1_000, 3_000),
    timed(tool("bash", "completed"), 2_000, 42_000),
  ])
  assert.equal(summary.durationMs, 41_000)
  assert.equal(summary.duration, "41s")
})

test("missing timing omits the duration", () => {
  const noTimes = summarizeActivity([tool("read", "completed"), tool("bash", "completed")])
  assert.equal(noTimes.durationMs, null)
  assert.equal(noTimes.duration, null)

  const startOnly = summarizeActivity([timed(tool("read", "running"), 1_000)])
  assert.equal(startOnly.duration, null)
})

test("AC3: running title is the latest-started running tool", () => {
  const summary = summarizeActivity([
    timed(tool("read", "running"), 1_000),
    timed(tool("bash", "running"), 5_000),
    timed(tool("edit", "completed"), 9_000, 9_500),
  ])
  assert.equal(summary.running, true)
  assert.equal(summary.runningTitle, "bash title")
})

test("AC3: no running tool -> no running title (component shows Working… while streaming)", () => {
  const summary = summarizeActivity([tool("read", "pending"), tool("bash", "completed")])
  assert.equal(summary.running, false)
  assert.equal(summary.runningTitle, null)
})

test("AC4: single failure carries title, full error, and parsed exit code", () => {
  const summary = summarizeActivity([
    tool("read", "completed"),
    {
      type: "tool",
      tool: "bash",
      state: {
        status: "error",
        title: "Run npm test",
        error: { message: 'FAIL src/auth/session.test.ts — snapshot mismatch (exit code 1)' },
        time: { start: 0, end: 52_000 },
      },
    },
  ])
  assert.equal(summary.failures.length, 1)
  assert.equal(summary.failures[0].title, "Run npm test")
  assert.equal(summary.failures[0].exitCode, 1)
  assert.match(summary.failures[0].error, /snapshot mismatch/)
})

test("AC4: multi-failure keeps every failure in part order", () => {
  const fail = (title: string): ActivityPartLike => ({
    type: "tool",
    tool: "bash",
    state: { status: "error", title, error: { message: `${title} broke` } },
  })
  const summary = summarizeActivity([fail("Run npm test"), tool("read", "completed"), fail("Run npm run e2e"), fail("Lint")])
  assert.deepEqual(
    summary.failures.map((f) => f.title),
    ["Run npm test", "Run npm run e2e", "Lint"],
  )
  assert.equal(summary.failures[0].exitCode, null)
})

test("AC4c: expanded window always mounts a failed card beyond the 20-card batch", () => {
  // 25 completed tools, tool #24 failed: the expanded state mounts the
  // first batch of 20 non-failed cards plus the failed card, so its banner
  // carries the failure (no standalone blocks render expanded).
  const parts: ActivityPartLike[] = Array.from({ length: 25 }, (_, i) =>
    i === 23
      ? { type: "tool", tool: "bash", state: { status: "error", title: "tool 24", error: { message: "boom" } } }
      : { type: "tool", tool: "read", state: { status: "completed", title: `tool ${i + 1}` } },
  )
  const summary = summarizeActivity(parts)
  assert.equal(summary.failures.length, 1)

  const { visible, hiddenCount } = visibleToolCards(parts, 1, 20)
  const visibleTitles = visible.map((p) => p.state?.title)
  assert.ok(visibleTitles.includes("tool 24"), "failed card mounts expanded")
  // Part order preserved: the failed card sits after tool 20, before the
  // still-hidden non-failed cards 21-23 and 25.
  assert.equal(visibleTitles[20], "tool 24")
  assert.equal(visible.length, 21)
  assert.equal(hiddenCount, 4)
  // Every summary failure is represented by a mounted card — none hidden.
  for (const failure of summary.failures) assert.ok(visibleTitles.includes(failure.title))
})

test("AC4c/#345: non-failed cards stay batch-bounded and failures do not consume the batch", () => {
  const ok = (n: number): ActivityPartLike => ({
    type: "tool",
    tool: "read",
    state: { status: "completed", title: `tool ${n}` },
  })
  const parts = Array.from({ length: 25 }, (_, i) => ok(i + 1))

  const first = visibleToolCards(parts, 1, 20)
  assert.equal(first.visible.length, 20)
  assert.equal(first.hiddenCount, 5)

  const second = visibleToolCards(parts, 2, 20)
  assert.equal(second.visible.length, 25)
  assert.equal(second.hiddenCount, 0)

  // A failure inside the batch does not shrink it: 21 tools with tool 1
  // failed still mounts all 20 non-failed cards in the first window.
  const withEarlyFailure: ActivityPartLike[] = [
    { type: "tool", tool: "bash", state: { status: "error", title: "tool 1", error: { message: "boom" } } },
    ...Array.from({ length: 20 }, (_, i) => ok(i + 2)),
  ]
  const early = visibleToolCards(withEarlyFailure, 1, 20)
  assert.equal(early.visible.length, 21)
  assert.equal(early.hiddenCount, 0)
})

test("AC5: thresholds per mode", () => {
  assert.equal(activityPresentation("full", 0), "none")
  assert.equal(activityPresentation("full", 1), "direct")
  assert.equal(activityPresentation("full", 30), "direct")
  assert.equal(activityPresentation("compact", 0), "none")
  assert.equal(activityPresentation("compact", 1), "direct")
  assert.equal(activityPresentation("compact", 2), "direct")
  assert.equal(activityPresentation("compact", 3), "group")
  assert.equal(activityPresentation("messages", 0), "none")
  assert.equal(activityPresentation("messages", 1), "chip")
  assert.equal(activityPresentation("messages", 2), "chip")
})

// --- Ultra Compact sequence collapse (issue #360, AC1/AC3-AC5/AC8/AC9/AC11)
// Extends this existing suite per the no-new-test-file rule; the pure
// module under test is chat-sequence-collapse.ts.
import {
  anchoredMemberAtIntraOffset,
  buildSequenceIndex,
  collapseSequences,
  composeSequenceA11yLabel,
  estimateSequenceRowHeightPx,
  initialSequenceState,
  isCollapsibleMessage,
  isValidA11yOrder,
  messageDisplayRows,
  messageNeighbors,
  mountedSequenceMembers,
  sequenceHeightVersion,
  sequenceMemberTopOffset,
  sequenceRowLayout,
  sequenceStateReducer,
  showMoreState,
  summarizeSequence,
  withMemberSignature,
  type SequencePartLike,
  type SequenceState,
} from "./chat-sequence-collapse.ts"
import { anchorReferenceDelta, anchorReferencePair, buildLayoutTable } from "./list-layout.ts"

type SeqRow = {
  message: { id: string; role: string; time: { completed?: number }; error?: { message: string } }
  parts: SequencePartLike[]
}
function seqMsg(id: string, parts: SequencePartLike[] = [tool("read", "completed")], extra: Partial<SeqRow["message"]> = {}): SeqRow {
  return { message: { id, role: "assistant", time: { completed: 1 }, ...extra }, parts }
}
function userMsg(id: string): SeqRow {
  return { message: { id, role: "user", time: { completed: 1 } }, parts: [{ type: "text", text: "ask" }] }
}
function textMsg(id: string): SeqRow {
  return seqMsg(id, [{ type: "text", text: "answer" }])
}
function indexFor(rows: SeqRow[], dropped: Record<string, number> = {}) {
  return buildSequenceIndex(collapseSequences(rows, dropped, new Map()), rows, dropped)
}
function ultraState(rows: SeqRow[]): SequenceState {
  return sequenceStateReducer(initialSequenceState("ultra"), { type: "membership", nextIndex: indexFor(rows) })
}

test("AC3 #360: run of >=2 collapses, lone step and text/user breaks do not", () => {
  const rows = [userMsg("u"), seqMsg("a"), seqMsg("b"), seqMsg("c"), textMsg("t"), seqMsg("lone"), userMsg("u2")]
  const display = collapseSequences(rows, {}, new Map())
  assert.deepEqual(display.map((row) => row.key), ["msg:u", "seq:a", "msg:t", "msg:lone", "msg:u2"])
  const sequence = display[1]
  assert.equal(sequence.kind, "sequence")
  if (sequence.kind === "sequence") assert.equal(sequence.summary.steps, 3)
})

test("AC4/AC5 #360: errors and hydration affordances never collapse; safe truncations do", () => {
  const cases: [string, SeqRow, boolean][] = [
    ["failed tool", seqMsg("x", [tool("bash", "error")]), false],
    ["run error", seqMsg("x", [tool("read", "completed")], { error: { message: "boom" } }), false],
    ["stub text", seqMsg("x", [{ type: "text", text: "", truncated: { stub: true } } as SequencePartLike]), false],
    ["truncated text", seqMsg("x", [{ type: "text", text: "hi", truncated: {} } as SequencePartLike]), false],
    ["whitespace text", seqMsg("x", [{ type: "text", text: "  \n" }, tool("read", "completed")]), true],
    ["image", seqMsg("x", [{ type: "file", mime: "image/png", url: "file:///a.png" } as SequencePartLike]), false],
    ["file placeholder", seqMsg("x", [{ type: "file", truncated: {} } as SequencePartLike]), false],
    ["non-image file with url + truncated", seqMsg("x", [{ type: "file", mime: "text/plain", url: "file:///a.txt", truncated: {} } as SequencePartLike, tool("read", "completed")]), true],
    ["image without url or truncated", seqMsg("x", [{ type: "file", mime: "image/png" } as SequencePartLike, tool("read", "completed")]), true],
    ["truncated reasoning at activity 0", seqMsg("x", [{ type: "reasoning", text: "", truncated: {} } as SequencePartLike]), false],
    ["truncated reasoning at activity >=1", seqMsg("x", [{ type: "reasoning", text: "", truncated: {} } as SequencePartLike, tool("read", "completed")]), true],
    ["truncated tool", seqMsg("x", [{ ...tool("read", "completed"), truncated: {} } as SequencePartLike]), true],
    ["whitespace reasoning counts as activity", seqMsg("x", [{ type: "reasoning", text: " " }]), true],
    ["zero activity", seqMsg("x", []), true],
    ["unrendered part types", seqMsg("x", [{ type: "snapshot" }, { type: "step-finish" }, tool("read", "completed")]), true],
  ]
  for (const [name, row, expected] of cases) {
    assert.equal(isCollapsibleMessage(row.message, row.parts, 0), expected, name)
  }
  assert.equal(isCollapsibleMessage(seqMsg("x").message, seqMsg("x").parts, 1), false, "dropped parts")
  // Error at head/middle/tail splits the run; the error bubble stays outside.
  for (const rows of [
    [seqMsg("e", [tool("bash", "error")]), seqMsg("a"), seqMsg("b")],
    [seqMsg("a"), seqMsg("e", [tool("bash", "error")]), seqMsg("b"), seqMsg("c")],
    [seqMsg("a"), seqMsg("b"), seqMsg("e", [tool("bash", "error")])],
  ]) {
    const display = collapseSequences(rows, {}, new Map())
    assert.ok(display.some((row) => row.key === "msg:e"), "error renders as its own bubble")
    assert.ok(display.every((row) => row.kind !== "sequence" || !row.members.some((m) => m.message.id === "e")))
  }
})

test("AC3 #360: aggregation counts reasoning once per member; duration bounds are independent", () => {
  const summary = summarizeSequence([
    seqMsg("a", [
      { type: "reasoning", text: "one" },
      { type: "reasoning", text: "two" },
      timed(tool("edit", "completed"), 0, 1000),
    ]),
    seqMsg("b", [{ type: "reasoning", text: "three" }, timed(tool("bash", "completed"), 500, 192000), tool("task", "completed")]),
  ])
  assert.equal(summary.steps, 2)
  assert.equal(summary.actions, 5)
  assert.equal(summary.edits, 1)
  assert.equal(summary.commands, 1)
  assert.equal(summary.unnamed, 1)
  assert.equal(summary.reasoningMembers, 2)
  assert.equal(summary.duration, "3m 12s")
  assert.equal(summary.hasSubline, true)

  const zero = summarizeSequence([seqMsg("a", []), seqMsg("b", [])])
  assert.equal(zero.actions, 0)
  assert.equal(zero.hasSubline, false)
  assert.equal(zero.duration, null)

  const negative = summarizeSequence([
    seqMsg("a", [timed(tool("read", "completed"), 5000)]),
    seqMsg("b", [{ type: "tool", tool: "read", state: { status: "completed", time: { end: 1000 } } }]),
  ])
  assert.equal(negative.firstStart, 5000)
  assert.equal(negative.lastEnd, 1000)
  assert.equal(negative.duration, null)
})

test("AC3 #360: display rows are referentially stable; dropped-count toggle exits the sequence", () => {
  const cache = new Map<string, unknown>()
  const rows = [userMsg("u"), seqMsg("a"), seqMsg("b"), textMsg("t")]
  const first = collapseSequences(rows, {}, cache)
  const changedTail = [...rows.slice(0, 3), textMsg("t")]
  const second = collapseSequences(changedTail, {}, cache)
  assert.equal(second[0], first[0], "unchanged message wrapper is ===")
  assert.equal(second[1], first[1], "unchanged sequence row is ===")
  const dropped = collapseSequences(rows, { b: 1 }, cache)
  assert.deepEqual(dropped.map((row) => row.key), ["msg:u", "msg:a", "msg:b", "msg:t"])
  const plainDropped = collapseSequences(rows, { t: 2 }, cache)
  assert.notEqual(plainDropped[2], first[2], "plain wrapper invalidates on dropped toggle")
  // Key collision: a message id equal to a sequence key cannot collide.
  const collision = collapseSequences([userMsg("seq:a"), seqMsg("a"), seqMsg("b")], {}, new Map())
  assert.deepEqual(collision.map((row) => row.key), ["msg:seq:a", "seq:a"])
})

test("AC1/AC7 #360: ultra chips like Messages Only; live summary names the latest running tool", () => {
  assert.equal(activityPresentation("ultra", 0), "none")
  assert.equal(activityPresentation("ultra", 1), "chip")
  assert.equal(activityPresentation("ultra", 30), "chip")
  const live = summarizeSequence([
    seqMsg("a", [timed(tool("bash", "running"), 100)]),
    seqMsg("b", [timed(tool("read", "running"), 100)], { time: {} }),
  ])
  assert.equal(live.live, true)
  assert.equal(live.runningTitle, "read title", "tie goes to the later member")
})

test("AC9 #360: expanding 100 steps mounts 20, show-more +20, re-expand remounts at most 20", () => {
  const rows = Array.from({ length: 100 }, (_, i) => seqMsg(`a${i}`))
  let state = ultraState(rows)
  state = sequenceStateReducer(state, { type: "cellMounted", key: "seq:a0" })
  state = sequenceStateReducer(state, { type: "toggle", key: "seq:a0" })
  let entry = state.sequences.get("seq:a0")!
  assert.equal(entry.mountedCount, 20)
  assert.deepEqual(showMoreState(entry), { visible: true, remaining: 80 })
  state = sequenceStateReducer(state, { type: "showMore", key: "seq:a0" })
  entry = state.sequences.get("seq:a0")!
  assert.equal(entry.mountedCount, 40)
  state = sequenceStateReducer(state, { type: "toggle", key: "seq:a0" })
  assert.equal(state.sequences.get("seq:a0")!.mountedCount, 0)
  state = sequenceStateReducer(state, { type: "toggle", key: "seq:a0" })
  assert.equal(state.sequences.get("seq:a0")!.mountedCount, 20, "window target retained, remount capped")
  state = sequenceStateReducer(state, { type: "stagingTick", key: "seq:a0" })
  assert.equal(state.sequences.get("seq:a0")!.mountedCount, 40)
  // Live sequences window from the tail: the live member is mounted.
  const liveRows = [...rows.slice(0, 99), seqMsg("a99", [tool("bash", "running")], { time: {} })]
  let liveState = ultraState(liveRows)
  liveState = sequenceStateReducer(liveState, { type: "cellMounted", key: "seq:a0" })
  liveState = sequenceStateReducer(liveState, { type: "toggle", key: "seq:a0" })
  const liveEntry = liveState.sequences.get("seq:a0")!
  assert.equal(liveEntry.windowAnchor, "tail")
  assert.equal(mountedSequenceMembers(liveRows, liveEntry).at(-1)?.message.id, "a99")
})

test("AC8/AC9 #360: split/merge inheritance and assignment blocking", () => {
  const rows = [seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d"), seqMsg("e")]
  let state = ultraState(rows)
  state = sequenceStateReducer(state, { type: "cellMounted", key: "seq:a" })
  state = sequenceStateReducer(state, { type: "toggle", key: "seq:a" })
  const split = sequenceStateReducer(state, {
    type: "membership",
    nextIndex: indexFor([seqMsg("a"), seqMsg("b"), textMsg("c"), seqMsg("d"), seqMsg("e")]),
  })
  assert.equal(split.sequences.get("seq:a")?.expanded, true, "oldest run inherits")
  assert.equal(split.sequences.has("seq:d"), false, "newer run starts collapsed")

  // A-B-C-D assignment pair: B exited + A lone collapsible blocks C-D;
  // A+B exited lets C-D inherit.
  const abcd = [seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d")]
  let pair = ultraState(abcd)
  pair = sequenceStateReducer(pair, { type: "cellMounted", key: "seq:a" })
  pair = sequenceStateReducer(pair, { type: "toggle", key: "seq:a" })
  const blocked = sequenceStateReducer(pair, {
    type: "membership",
    nextIndex: indexFor([seqMsg("a"), textMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(blocked.sequences.has("seq:c"), false)
  const inherited = sequenceStateReducer(pair, {
    type: "membership",
    nextIndex: indexFor([textMsg("a"), textMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(inherited.sequences.get("seq:c")?.expanded, true)

  // Merge: only the newer sequence expanded -> merged run inherits it.
  let merge = ultraState([seqMsg("a"), seqMsg("b"), textMsg("x"), seqMsg("c"), seqMsg("d")])
  merge = sequenceStateReducer(merge, { type: "cellMounted", key: "seq:c" })
  merge = sequenceStateReducer(merge, { type: "toggle", key: "seq:c" })
  const merged = sequenceStateReducer(merge, { type: "membership", nextIndex: indexFor(abcd) })
  assert.equal(merged.sequences.get("seq:a")?.expanded, true)
})

test("AC8/AC9 #360: paging prepend, oldest exit, mode re-entry, dissolve-reform, anchor fallback", () => {
  let state = ultraState([seqMsg("b"), seqMsg("c"), seqMsg("d")])
  state = sequenceStateReducer(state, { type: "cellMounted", key: "seq:b" })
  state = sequenceStateReducer(state, { type: "toggle", key: "seq:b" })
  const prepended = sequenceStateReducer(state, {
    type: "membership",
    nextIndex: indexFor([seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(prepended.sequences.get("seq:a")?.expanded, true, "expansion migrates by overlap")
  assert.equal(prepended.sequences.get("seq:a")?.mountedCount, 0, "new key cell not yet mounted")
  const remounted = sequenceStateReducer(prepended, { type: "cellMounted", key: "seq:a" })
  assert.equal(remounted.sequences.get("seq:a")?.mountedCount, 4)

  const oldestExit = sequenceStateReducer(state, {
    type: "membership",
    nextIndex: indexFor([textMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(oldestExit.sequences.get("seq:c")?.expanded, true, "remaining run inherits on oldest exit")
  assert.equal(oldestExit.sequences.get("seq:c")?.mountedCount, 0, "new key cell not yet mounted")

  // Mode round-trip retains expansion/target; mounted restages from <=20.
  let roundTrip = sequenceStateReducer(state, { type: "modeExit", toMode: "messages" })
  assert.equal(roundTrip.mode, "other")
  roundTrip = sequenceStateReducer(roundTrip, {
    type: "membership",
    nextIndex: indexFor([seqMsg("b"), seqMsg("c")]),
  })
  roundTrip = sequenceStateReducer(roundTrip, {
    type: "modeEnter",
    nextIndex: indexFor([seqMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(roundTrip.sequences.get("seq:b")?.expanded, true)
  assert.equal(roundTrip.sequences.get("seq:b")?.mountedCount, 0)

  // Dissolve -> reform starts collapsed (pruning).
  let dissolved = sequenceStateReducer(state, {
    type: "membership",
    nextIndex: indexFor([textMsg("b"), textMsg("c"), textMsg("d")]),
  })
  dissolved = sequenceStateReducer(dissolved, {
    type: "membership",
    nextIndex: indexFor([seqMsg("b"), seqMsg("c"), seqMsg("d")]),
  })
  assert.equal(dissolved.sequences.has("seq:b"), false)

  // Anchor member + neighbors deleted -> newest-row fallback.
  let anchored = ultraState([seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d"), seqMsg("e")])
  anchored = sequenceStateReducer(anchored, {
    type: "anchorUpdate",
    memberId: "c",
    rowKey: "seq:a",
    prevId: "b",
    nextId: "d",
  })
  anchored = sequenceStateReducer(anchored, { type: "membership", nextIndex: indexFor([userMsg("z"), textMsg("y")]) })
  assert.equal(anchored.anchor?.memberId, "y")
  assert.equal(anchored.anchor?.rowKey, "msg:y")
})

test("AC9/AC11 #360: height version, estimate, row layout, a11y composition", () => {
  const collapsed = sequenceHeightVersion({
    expanded: false,
    mountedMemberIds: ["a"],
    eventualShowMore: true,
    hasSubline: true,
    memberSignatures: { "msg:a": "x" },
    fontScale: 2,
    width: 360,
  })
  assert.equal(
    collapsed,
    sequenceHeightVersion({
      expanded: false,
      mountedMemberIds: [],
      eventualShowMore: false,
      hasSubline: true,
      fontScale: 2,
      width: 360,
    }),
    "collapsed version excludes mounted members/signatures/show-more",
  )
  const expanded = { expanded: true, mountedMemberIds: ["a", "b"], eventualShowMore: true, hasSubline: false, fontScale: 1, width: 360 }
  assert.notEqual(sequenceHeightVersion(expanded), sequenceHeightVersion({ ...expanded, fontScale: 1.2 }))
  assert.notEqual(sequenceHeightVersion(expanded), sequenceHeightVersion({ ...expanded, width: 320 }))
  // F2: signatures are stored keyed msg:{id} by the screen; the version
  // must look up that key space (a raw-id record must NOT invalidate,
  // the real record built by withMemberSignature must).
  const recorded = withMemberSignature({}, "a", "card-open")
  assert.deepEqual(recorded, { "msg:a": "card-open" })
  assert.equal(withMemberSignature(recorded, "a", "card-open"), recorded, "deduped report")
  assert.notEqual(sequenceHeightVersion(expanded), sequenceHeightVersion({ ...expanded, memberSignatures: recorded }))
  assert.equal(
    sequenceHeightVersion(expanded),
    sequenceHeightVersion({ ...expanded, memberSignatures: { a: "card-open" } }),
    "raw-id keys are not the stored key space",
  )
  // Expanded members scale raw: fontScale 2 vs 3 must differ; collapsed
  // header text caps at 1.3 so its version must not.
  assert.notEqual(
    sequenceHeightVersion({ ...expanded, fontScale: 2 }),
    sequenceHeightVersion({ ...expanded, fontScale: 3 }),
  )
  assert.equal(
    sequenceHeightVersion({ ...expanded, expanded: false, fontScale: 2 }),
    sequenceHeightVersion({ ...expanded, expanded: false, fontScale: 3 }),
  )
  assert.equal(estimateSequenceRowHeightPx({ expanded: false, hasSubline: false, fontScale: 1 }), 44)
  assert.ok(
    estimateSequenceRowHeightPx({ expanded: true, hasSubline: true, fontScale: 1, memberEstimates: [100, 100], eventualShowMore: true }) >
      estimateSequenceRowHeightPx({ expanded: false, hasSubline: true, fontScale: 1 }),
  )
  // AC11 fixtures: 328dp row, 304dp inside padding, check indicator
  // 16 budgeted. en counts+duration fit; ru/ar large counts stay fully
  // visible with duration dropped (counts + chrome <= inner width).
  const row = { innerWidth: 304, indicatorWidth: 16, live: false }
  assert.equal(sequenceRowLayout({ ...row, countsWidth: 180, durationWidth: 60 }).showDuration, true)
  assert.equal(sequenceRowLayout({ ...row, countsWidth: 240, durationWidth: 75 }).showDuration, false)
  assert.ok(240 + 16 + 8 + 8 + 16 <= 304, "ru/ar counts fully visible once duration drops")
  // Indicator budget decides borderline rows: expanded header (no
  // indicator) keeps a duration the collapsed row must drop.
  assert.equal(sequenceRowLayout({ ...row, countsWidth: 200, durationWidth: 60 }).showDuration, false)
  assert.equal(
    sequenceRowLayout({ ...row, indicatorWidth: 0, countsWidth: 200, durationWidth: 60 }).showDuration,
    true,
  )
  const live = sequenceRowLayout({ innerWidth: 304, countsWidth: 180, durationWidth: 60, live: true, indicatorWidth: 20 })
  assert.equal(live.showDuration, false)
  assert.equal(live.titleMaxWidth, 66, "live title ellipsizes, counts keep intrinsic width")

  assert.equal(isValidA11yOrder(["lead", "steps", "actions", "state"]), true)
  assert.equal(isValidA11yOrder(["steps", "steps", "actions", "state"]), false)
  assert.equal(
    composeSequenceA11yLabel(["lead", "steps", "actions", "state"], ", ", {
      lead: "",
      steps: "14 steps",
      actions: "87 actions",
      state: "collapsed",
    }),
    "14 steps, 87 actions, collapsed",
  )
  assert.equal(
    composeSequenceA11yLabel(["lead", "steps", "actions", "state"], ", ", {
      lead: "Working",
      steps: "5 steps so far",
      actions: "",
      state: "expanded",
    }),
    "Working, 5 steps so far, expanded",
  )
})

test("AC8 #360: anchor compensation follows the member across cross-kind transitions", () => {
  const tableFor = (
    displayOldestFirst: ReturnType<typeof collapseSequences>,
    heights: Record<string, number>,
  ) => {
    const rows = [...displayOldestFirst].reverse()
    const ids = rows.map((row) => row.key)
    return { ids, table: buildLayoutTable(ids, new Map(Object.entries(heights)), 16) }
  }
  const rows = [userMsg("u"), seqMsg("a"), seqMsg("b"), textMsg("t")]
  const plain = tableFor(messageDisplayRows(rows), { "msg:u": 50, "msg:a": 80, "msg:b": 80, "msg:t": 100 })
  const ultraCollapsed = tableFor(collapseSequences(rows, {}, new Map()), {
    "msg:u": 50,
    "seq:a": 60,
    "msg:t": 100,
  })
  // Enter ultra, anchor on non-oldest member b: prev key msg:b is absent
  // from the next table and seq:a absent from prev — the pair delta is
  // non-null and aligns b's top edge to the collapsed row's top edge.
  assert.equal(
    anchorReferenceDelta(
      plain.ids,
      plain.table,
      ultraCollapsed.ids,
      ultraCollapsed.table,
      { rowKey: "msg:b", withinRow: 80 },
      { rowKey: "seq:a", withinRow: 60 },
    ),
    -20,
  )
  // Enter ultra expanded: b mounted, intra-cell top 60 header + 80 (a);
  // within-row 220 - 140 = 80, reference unmoved.
  const cell = {
    headerHeight: 60,
    showMoreAboveHeight: 0,
    mountedMemberIds: ["a", "b"],
    memberHeights: { "msg:a": 80, "msg:b": 80 },
  }
  assert.equal(sequenceMemberTopOffset(cell, "b"), 140)
  assert.equal(sequenceMemberTopOffset(cell, "z"), null)
  const ultraExpanded = tableFor(collapseSequences(rows, {}, new Map()), {
    "msg:u": 50,
    "seq:a": 220,
    "msg:t": 100,
  })
  assert.equal(
    anchorReferenceDelta(
      plain.ids,
      plain.table,
      ultraExpanded.ids,
      ultraExpanded.table,
      { rowKey: "msg:b", withinRow: 80 },
      { rowKey: "seq:a", withinRow: 220 - sequenceMemberTopOffset(cell, "b")! },
    ),
    0,
  )
  // Exit ultra: reference is the oldest member's bubble top (msg:a).
  assert.equal(
    anchorReferenceDelta(
      ultraExpanded.ids,
      ultraExpanded.table,
      plain.ids,
      plain.table,
      { rowKey: "seq:a", withinRow: 80 },
      { rowKey: "msg:a", withinRow: 80 },
    ),
    80,
  )
  // Paging prepend migrates seq:b -> seq:a; member c's reference is
  // unmoved (prepended member grows cell and intra offset equally).
  const beforePrepend = tableFor(collapseSequences([seqMsg("b"), seqMsg("c"), seqMsg("d"), textMsg("t")], {}, new Map()), {
    "seq:b": 300,
    "msg:t": 100,
  })
  const afterPrepend = tableFor(
    collapseSequences([seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d"), textMsg("t")], {}, new Map()),
    { "seq:a": 380, "msg:t": 100 },
  )
  assert.equal(
    anchorReferenceDelta(
      beforePrepend.ids,
      beforePrepend.table,
      afterPrepend.ids,
      afterPrepend.table,
      { rowKey: "seq:b", withinRow: 300 - 140 },
      { rowKey: "seq:a", withinRow: 380 - 220 },
    ),
    0,
  )
  // Split: c exits as text, anchor member d lands in collapsed seq:d.
  const beforeSplit = tableFor(
    collapseSequences([seqMsg("a"), seqMsg("b"), seqMsg("c"), seqMsg("d"), seqMsg("e"), textMsg("t")], {}, new Map()),
    { "seq:a": 460, "msg:t": 100 },
  )
  const afterSplit = tableFor(
    collapseSequences([seqMsg("a"), seqMsg("b"), textMsg("c"), seqMsg("d"), seqMsg("e"), textMsg("t")], {}, new Map()),
    { "seq:a": 60, "msg:c": 80, "seq:d": 60, "msg:t": 100 },
  )
  assert.equal(
    anchorReferenceDelta(
      beforeSplit.ids,
      beforeSplit.table,
      afterSplit.ids,
      afterSplit.table,
      { rowKey: "seq:a", withinRow: 460 - 300 },
      { rowKey: "seq:d", withinRow: 60 },
    ),
    -100,
  )
  // Live-append slide / tail show-more move the member inside the cell:
  // intra-cell capture and offset delta, same row key both sides.
  const tailCell = {
    headerHeight: 60,
    showMoreAboveHeight: 60,
    mountedMemberIds: ["b", "c"],
    memberHeights: { "msg:b": 80, "msg:c": 80 },
  }
  assert.equal(anchoredMemberAtIntraOffset(tailCell, 50), "b", "header/show-more area -> oldest mounted")
  assert.equal(anchoredMemberAtIntraOffset(tailCell, 150), "b")
  assert.equal(anchoredMemberAtIntraOffset(tailCell, 999), "c")
  const slidePrev = { ids: ["seq:a"], table: buildLayoutTable(["seq:a"], new Map([["seq:a", 340]]), 16) }
  const slideNext = { ids: ["seq:a"], table: buildLayoutTable(["seq:a"], new Map([["seq:a", 340]]), 16) }
  assert.equal(
    anchorReferenceDelta(
      slidePrev.ids,
      slidePrev.table,
      slideNext.ids,
      slideNext.table,
      { rowKey: "seq:a", withinRow: 340 - sequenceMemberTopOffset(tailCell, "c")! },
      { rowKey: "seq:a", withinRow: 340 - 120 },
    ),
    80,
    "slide unmounts b above c: compensation keeps c stationary",
  )
  assert.deepEqual(messageNeighbors(["u", "a", "b", "t"], "b"), { prevId: "a", nextId: "t" })
  assert.deepEqual(messageNeighbors(["u", "a"], "u"), { prevId: null, nextId: "a" })
  // Same-key sequence growth below the anchored member (head-window
  // staging settle, live append below the anchor, show-more appearing
  // below, estimate -> measured swap): key, intra-cell top, and cell
  // presence are unchanged, but the reference point moved by the full
  // length growth — the pair the screen builds must carry it, or the
  // member drifts by the growth (probe: 220 -> 300, intraTop 140).
  const growthPair = anchorReferencePair(
    { rowKey: "seq:a", kind: "sequence", rowLength: 220, intraTop: 140 },
    { rowKey: "seq:a", kind: "sequence", rowLength: 300, intraTop: 140 },
  )
  assert.deepEqual(growthPair, {
    prev: { rowKey: "seq:a", withinRow: 80 },
    next: { rowKey: "seq:a", withinRow: 160 },
  })
  assert.equal(
    anchorReferenceDelta(
      ["seq:a"],
      buildLayoutTable(["seq:a"], new Map([["seq:a", 220]]), 16),
      ["seq:a"],
      buildLayoutTable(["seq:a"], new Map([["seq:a", 300]]), 16),
      growthPair.prev,
      growthPair.next,
    ),
    80,
    "same-key growth below the anchor compensates by exactly the growth",
  )
  // Collapsed sequence length change (subline appearing): reference is
  // the row top edge on both sides, delta is the length change.
  const collapsedPair = anchorReferencePair(
    { rowKey: "seq:a", kind: "sequence", rowLength: 60, intraTop: null },
    { rowKey: "seq:a", kind: "sequence", rowLength: 84, intraTop: null },
  )
  assert.deepEqual(collapsedPair, {
    prev: { rowKey: "seq:a", withinRow: 60 },
    next: { rowKey: "seq:a", withinRow: 84 },
  })
  // Plain -> plain keeps withinRow 0 (#262): streaming growth of the
  // anchored bubble itself does not shift the reader.
  const plainPair = anchorReferencePair(
    { rowKey: "msg:b", kind: "message", rowLength: 80, intraTop: null },
    { rowKey: "msg:b", kind: "message", rowLength: 160, intraTop: null },
  )
  assert.deepEqual(plainPair, {
    prev: { rowKey: "msg:b", withinRow: 0 },
    next: { rowKey: "msg:b", withinRow: 0 },
  })
  assert.equal(
    anchorReferenceDelta(
      ["msg:b"],
      buildLayoutTable(["msg:b"], new Map([["msg:b", 80]]), 16),
      ["msg:b"],
      buildLayoutTable(["msg:b"], new Map([["msg:b", 160]]), 16),
      plainPair.prev,
      plainPair.next,
    ),
    0,
    "plain anchored-row growth stays the #262 row-offset delta",
  )
  // Cross-kind through the pair builder matches the hand-computed
  // references above (plain side carries its full length).
  assert.deepEqual(
    anchorReferencePair(
      { rowKey: "msg:b", kind: "message", rowLength: 80, intraTop: null },
      { rowKey: "seq:a", kind: "sequence", rowLength: 60, intraTop: null },
    ),
    { prev: { rowKey: "msg:b", withinRow: 80 }, next: { rowKey: "seq:a", withinRow: 60 } },
  )
})
