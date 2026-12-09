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
