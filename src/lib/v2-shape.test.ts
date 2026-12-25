import { test } from "node:test"
import assert from "node:assert/strict"
import {
  formAnswerFromFields,
  pendingRequestInfo,
  rememberForm,
  toMessageWithParts,
  toProviderCatalog,
  toQuestionRequest,
  toSession,
  V2EventTranslator,
  type V2FormField,
  type V2Message,
  type V2ModelInfo,
  type V2RawEvent,
  type V2SessionInfo,
} from "./v2-shape.ts"
import type { Message } from "./sdk.ts"
import { mergeIncomingMessage } from "./message-merge.ts"
import { sessionCost } from "./session-cost.ts"

// Fixtures mirror the live v2 server capture (docs/v2-api-map.md): a prompt
// runs as execution -> steps -> text/reasoning/tool events -> idle.

const ev = (type: string, data: Record<string, unknown>): V2RawEvent => ({
  id: `evt-${type}`,
  created: 1000,
  type,
  data,
})

test("toSession maps v2 location/time/revert into the app shape", () => {
  const info: V2SessionInfo = {
    id: "ses_1",
    projectID: "proj1",
    title: "Hello",
    location: { directory: "/srv/proj" },
    time: { created: 10, updated: 20 },
    revert: { messageID: "msg_9" },
    parentID: "ses_0",
  }
  assert.deepEqual(toSession(info), {
    id: "ses_1",
    slug: "",
    projectID: "proj1",
    directory: "/srv/proj",
    parentID: "ses_0",
    title: "Hello",
    version: "",
    time: { created: 10, updated: 20, archived: undefined },
    revert: { messageID: "msg_9", partID: undefined },
  })
})

test("toMessageWithParts reshapes user/assistant and drops timeline markers", () => {
  const messages: V2Message[] = [
    {
      id: "msg_u1",
      sessionID: "ses_1",
      type: "user",
      time: { created: 1 },
      text: "hi",
      files: [{ data: "YWJj", mime: "image/png", name: "a.png" }],
    },
    {
      id: "msg_i1",
      type: "idle",
      time: { created: 2 },
      outcome: "succeeded",
    },
    {
      id: "msg_a1",
      sessionID: "ses_1",
      type: "assistant",
      time: { created: 3, completed: 4 },
      agent: "build",
      model: { id: "m1", providerID: "p1" },
      finish: "stop",
      cost: 0.5,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [
        { type: "reasoning", text: "thinking..." },
        {
          type: "tool",
          id: "call1",
          name: "write",
          state: {
            status: "completed",
            input: { path: "/x" },
            content: [{ type: "text", text: "done" }],
            metadata: { title: "/x" },
          },
          time: { created: 5, completed: 6 },
        },
        { type: "text", text: "final answer" },
      ],
    },
  ]
  const out = toMessageWithParts(messages)
  assert.equal(out.length, 2, "idle marker dropped")

  const user = out[0]
  assert.equal(user.info.role, "user")
  assert.deepEqual(user.parts.map((p) => p.type), ["text", "file"])
  assert.equal(user.parts[1].url, "data:image/png;base64,YWJj")

  const assistant = out[1]
  assert.equal(assistant.info.role, "assistant")
  assert.equal(assistant.info.modelID, "m1")
  assert.equal(assistant.info.providerID, "p1")
  assert.equal(assistant.info.finish, "stop")
  assert.deepEqual(assistant.parts.map((p) => p.type), ["reasoning", "tool", "text"])
  const tool = assistant.parts[1]
  assert.equal(tool.tool, "write")
  assert.equal(tool.state?.status, "completed")
  assert.equal(tool.state?.output, "done")
  assert.equal(tool.state?.title, "/x")
})

test("error tool state surfaces a message the ToolCallCard can render", () => {
  const out = toMessageWithParts([
    {
      id: "msg_a1",
      sessionID: "s",
      type: "assistant",
      time: { created: 1 },
      content: [
        {
          type: "tool",
          id: "c1",
          name: "bash",
          state: { status: "error", input: { command: "false" }, error: { data: { message: "exit 1" } } },
        },
      ],
    },
  ])
  const state = out[0].parts[0].state
  assert.equal(state?.status, "error")
  assert.equal(state?.error?.message, "exit 1")
})

test("translator replays a live execution flow into v1-style events", () => {
  const t = new V2EventTranslator()
  const stream: V2RawEvent[] = [
    { type: "server.connected", data: {} },
    ev("session.execution.started", { sessionID: "ses_1" }),
    ev("session.step.started", {
      sessionID: "ses_1",
      agent: "build",
      model: { id: "m1", providerID: "p1" },
      assistantMessageID: "msg_a1",
      started: 100,
    }),
    ev("session.reasoning.started", { sessionID: "ses_1", assistantMessageID: "msg_a1", ordinal: 0 }),
    ev("session.reasoning.delta", { sessionID: "ses_1", assistantMessageID: "msg_a1", ordinal: 0, delta: "thi" }),
    ev("session.reasoning.ended", { sessionID: "ses_1", assistantMessageID: "msg_a1", ordinal: 0, text: "thinking" }),
    ev("session.tool.input.started", { sessionID: "ses_1", assistantMessageID: "msg_a1", id: "c1", name: "write" }),
    ev("session.tool.input.delta", { sessionID: "ses_1", assistantMessageID: "msg_a1", id: "c1", delta: '{"path":' }),
    ev("session.tool.input.ended", { sessionID: "ses_1", assistantMessageID: "msg_a1", id: "c1", text: '{"path":"/x"}' }),
    ev("session.tool.called", { sessionID: "ses_1", assistantMessageID: "msg_a1", id: "c1", input: { path: "/x" } }),
    ev("session.tool.success", {
      sessionID: "ses_1",
      assistantMessageID: "msg_a1",
      id: "c1",
      content: [{ type: "text", text: "Created /x" }],
      metadata: { title: "/x" },
    }),
    ev("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_a1", finish: "tool-calls", cost: 0, tokens: { input: 1, output: 2 } }),
    ev("session.text.started", { sessionID: "ses_1", assistantMessageID: "msg_a2", ordinal: 0 }),
    ev("session.text.delta", { sessionID: "ses_1", assistantMessageID: "msg_a2", ordinal: 0, delta: "3+3=" }),
    ev("session.text.delta", { sessionID: "ses_1", assistantMessageID: "msg_a2", ordinal: 0, delta: "6" }),
    ev("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a2", ordinal: 0, text: "3+3=6" }),
    ev("session.usage.updated", { sessionID: "ses_1", cost: 1, tokens: { input: 9, output: 4 } }),
    ev("session.execution.succeeded", { sessionID: "ses_1" }),
  ]

  const out = stream.flatMap((e) => t.translate(e))
  const types = out.map((e) => e.type)

  assert.equal(types[0], "session.status")
  assert.deepEqual((out[0].properties.status as { type: string }).type, "busy")

  // Assistant messages synthesized per step
  const messageUpdates = out.filter((e) => e.type === "message.updated")
  assert.deepEqual(
    messageUpdates.map((e) => (e.properties.info as { id: string }).id),
    ["msg_a1", "msg_a1", "msg_a2"],
  )

  // Reasoning accumulates and the ended event carries the authoritative text
  const reasoning = out
    .filter((e) => e.type === "message.part.updated")
    .map((e) => e.properties.part as { type: string; text?: string })
    .filter((p) => p.type === "reasoning")
  assert.deepEqual(reasoning.map((p) => p.text), ["", "thi", "thinking"])

  // Tool part: running while streaming input, completed with parsed input + output
  const toolParts = out
    .filter((e) => e.type === "message.part.updated")
    .map((e) => e.properties.part as { type: string; state?: { status: string; input?: unknown; output?: string; title?: string } })
    .filter((p) => p.type === "tool")
  assert.equal(toolParts[0].state?.status, "running")
  assert.equal(toolParts[toolParts.length - 1].state?.status, "completed")
  assert.deepEqual(toolParts[toolParts.length - 1].state?.input, { path: "/x" })
  assert.equal(toolParts[toolParts.length - 1].state?.output, "Created /x")
  assert.equal(toolParts[toolParts.length - 1].state?.title, "/x")

  // Text deltas accumulate into the full text
  const textParts = out
    .filter((e) => e.type === "message.part.updated")
    .map((e) => e.properties.part as { type: string; text?: string })
    .filter((p) => p.type === "text")
  assert.deepEqual(textParts.map((p) => p.text), ["", "3+3=", "3+3=6", "3+3=6"])

  // Cumulative session usage routes as session-level usage, never stamped
  // onto a message (#343); per-message usage comes from step.ended alone.
  const usage = out.filter((e) => e.type === "session.usage")
  assert.equal(usage.length, 1)
  assert.equal(usage[0].properties.cost, 1)
  assert.equal((usage[0].properties.tokens as { input: number }).input, 9)
  const lastUpdate = messageUpdates[messageUpdates.length - 1].properties.info as { cost?: number; tokens?: { input: number } }
  assert.equal(lastUpdate.cost, undefined)
  assert.equal(lastUpdate.tokens, undefined)

  // Execution end -> idle status
  const last = out[out.length - 1]
  assert.equal(last.type, "session.status")
  assert.deepEqual((last.properties.status as { type: string }).type, "idle")
})

test("execution.failed emits session.error before the idle status", () => {
  const t = new V2EventTranslator()
  const out = t.translate(ev("session.execution.failed", { sessionID: "s1", error: { data: { message: "boom" } } }))
  assert.deepEqual(out.map((e) => e.type), ["session.error", "session.status"])
  assert.deepEqual((out[0].properties.error as { message: string }).message, "boom")
})

test("execution.failed handles the live provider error shape {type, message}", () => {
  // Verified against a v2 server: selecting a nonexistent model produced
  // session.execution.failed with data.error = {type, message}.
  const t = new V2EventTranslator()
  const out = t.translate(
    ev("session.execution.failed", {
      sessionID: "s1",
      error: { type: "provider.no-route", message: "Model unavailable: openrouter/definitely-not-a-real-model" },
    }),
  )
  assert.deepEqual(out.map((e) => e.type), ["session.error", "session.status"])
  assert.deepEqual((out[0].properties.error as { message: string }).message, "Model unavailable: openrouter/definitely-not-a-real-model")
})

test("inbox enqueue resolves the optimistic temp message with a real user message", () => {
  const t = new V2EventTranslator()
  const out = t.translate(
    ev("session.inbox.enqueued", {
      sessionID: "s1",
      inboxID: "msg_u1",
      item: { type: "user", payload: { text: "hello", files: [{ data: "YWJj", mime: "image/png", name: "a.png" }] } },
    }),
  )
  assert.deepEqual(out.map((e) => e.type), ["message.updated", "message.part.updated", "message.part.updated"])
  const info = out[0].properties.info as { id: string; role: string }
  assert.deepEqual([info.id, info.role], ["msg_u1", "user"])
  const filePart = out[2].properties.part as { type: string; url?: string }
  assert.deepEqual([filePart.type, filePart.url], ["file", "data:image/png;base64,YWJj"])
})

test("permission and form events feed the pending registry and the prompt UI shapes", () => {
  const t = new V2EventTranslator()
  const perm = t.translate(
    ev("permission.asked", { id: "per_1", sessionID: "s1", action: "bash", resources: ["ls"], source: { type: "tool", messageID: "msg_a1", id: "c1" } }),
  )
  assert.equal(perm[0].type, "permission.asked")
  const props = perm[0].properties as { permission: string; patterns: string[]; tool?: { callID: string } }
  assert.deepEqual([props.permission, props.patterns], ["bash", ["ls"]])
  assert.equal(props.tool?.callID, "c1")
  assert.equal(pendingRequestInfo("per_1")?.sessionID, "s1")

  // Live-verified envelope: v2 nests the form under `data.form`, unlike
  // permission.asked (whose payload is the flat Permission.Request). Captured
  // from a v2.0.16 server: evt_0d4be7612002H8CTkutJnzghGX. Reading the fields
  // off `data` directly drops the event and no prompt ever renders.
  const form = t.translate(
    ev("form.created", {
      form: {
        id: "frm_1",
        sessionID: "s1",
        title: "Questions",
        metadata: { kind: "question" },
        fields: [
          { key: "mode", type: "multiselect", title: "Mode", options: [{ value: "fast", label: "Fast" }, { value: "slow", label: "Slow" }] },
          { key: "note", type: "string", title: "Note" },
        ],
      },
    }),
  )
  assert.equal(form[0].type, "question.asked")
  const q = (form[0].properties as { questions: Array<{ multiple: boolean; custom: boolean }> }).questions
  assert.equal(q[0].multiple, true)
  assert.equal(q[1].custom, true)
  assert.equal(pendingRequestInfo("frm_1")?.sessionID, "s1")

  const gone = t.translate(ev("form.replied", { id: "frm_1", sessionID: "s1" }))
  assert.equal(gone[0].type, "question.replied")
  assert.equal(pendingRequestInfo("frm_1"), undefined)
})

test("form.created also maps when the payload is flat", () => {
  const t = new V2EventTranslator()
  const out = t.translate(
    ev("form.created", { id: "frm_2", sessionID: "s2", title: "Questions", fields: [{ key: "q0", type: "string", title: "Answer" }] }),
  )
  assert.equal(out[0].type, "question.asked")
  assert.equal(pendingRequestInfo("frm_2")?.sessionID, "s2")
})

test("formAnswerFromFields maps QuestionPrompt labels back to keyed values", () => {
  const fields: V2FormField[] = [
    { key: "mode", type: "multiselect", options: [{ value: "fast", label: "Fast" }, { value: "slow", label: "Slow" }] },
    { key: "note", type: "string" },
    { key: "ok", type: "boolean" },
    { key: "count", type: "integer" },
  ]
  rememberForm({ id: "frm_x", sessionID: "s", title: "t", fields })
  const answer = formAnswerFromFields(pendingRequestInfo("frm_x")?.fields, [["Fast", "Slow"], ["free text"], ["Yes"], ["7"]])
  assert.deepEqual(answer, { mode: ["fast", "slow"], note: "free text", ok: true, count: 7 })
})

test("toQuestionRequest skips external fields and keeps answer alignment", () => {
  const req = toQuestionRequest({
    id: "frm_1",
    sessionID: "s",
    title: "t",
    fields: [
      { key: "hidden", type: "external" },
      { key: "name", type: "string", title: "Name" },
    ],
  })
  assert.equal(req.questions.length, 1)
  assert.equal(req.questions[0].header, "Name")
})

test("toProviderCatalog rebuilds the v1 provider/model shape", () => {
  const models: V2ModelInfo[] = [
    {
      id: "prov/model-a",
      modelID: "model-a",
      providerID: "prov",
      name: "Model A",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [{ id: "none" }, { id: "high", settings: { reasoning: { effort: "high" } } }],
      cost: [{ input: 1, output: 2 }],
      status: "active",
      enabled: true,
      limit: { context: 100, output: 50 },
    },
  ]
  const catalog = toProviderCatalog([{ id: "prov", name: "Prov" }], models, models[0])
  assert.equal(catalog.all.length, 1)
  assert.equal(catalog.connected.includes("prov"), true)
  const m = catalog.all[0].models["prov/model-a"]
  assert.equal(m.attachment, true)
  assert.equal(m.tool_call, true)
  assert.equal(m.reasoning, true)
  assert.deepEqual(m.variants.high, { reasoningEffort: "high" })
  assert.deepEqual(catalog.default, { prov: "prov/model-a" })
})

// ---------------------------------------------------------------------------
// Byte-bound shaping + translator caps (#331 §6 A2/A4/A6).
// ---------------------------------------------------------------------------
import { parseCappedString } from "./capped-json.ts"
import { isStub } from "./part-caps.ts"

const Ki = 1024
const Mi = 1024 * 1024

test("A4: file placeholder — truncated uri and source.path entries emit placeholders; payload-free skips", () => {
  const msg = {
    id: "u1",
    sessionID: "s1",
    type: "user",
    time: { created: 1 },
    text: "hi",
    files: [
      { uri: "file:///big.png", mime: "image/png", name: "big.png" },
      { source: { type: "file", path: "/tmp/only-path.png" }, mime: "image/png", name: "path.png" },
      { mime: "image/png", name: "no-payload.png" },
    ],
  }
  // Tokenize with a content budget exhausted before the file tokens:
  // simulate via truncation metas for uri + source.path.
  const trunc = new Map([
    [JSON.stringify(["files", 0, "uri"]), { originalChars: 3 * Mi, originalBytes: 3 * Mi, headChars: 2 * Mi, tailChars: 0 }],
    [JSON.stringify(["files", 1, "source", "path"]), { originalChars: 5000, originalBytes: 5000, headChars: 0, tailChars: 0 }],
  ])
  const rows = toMessageWithParts([msg as never], [trunc])
  assert.equal(rows.length, 1)
  const files = rows[0].parts.filter((p) => p.type === "file")
  assert.equal(files.length, 2, "payload-free entry skips, payload entries placeholder")
  assert.equal(files[0].url, "")
  assert.equal(files[0].filename, "big.png")
  assert.equal(files[0].truncated?.originalBytes, 3 * Mi)
  assert.equal(files[1].url, "")
  assert.equal(files[1].filename, "path.png")
})

test("A2: two-block tool output shaping — joined caps with honest headChars", () => {
  const block = (n: number, ch: string) => ({ type: "text", text: ch.repeat(n) })
  const mk = (blocks: unknown[]) => ({
    id: "a1",
    sessionID: "s1",
    type: "assistant",
    time: { created: 1 },
    content: [{ type: "tool", id: "c1", name: "bash", state: { status: "completed", input: {}, content: blocks } }],
  })
  // Tokenizer-shaped blocks: each 3 Mi original retained as 192K head + 128K tail.
  const retainedBlock = (ch: string) => ch.repeat(192 * Ki) + ch.toLowerCase().repeat(128 * Ki)
  const meta = { originalChars: 3 * Mi, originalBytes: 3 * Mi, headChars: 192 * Ki, tailChars: 128 * Ki }
  const trunc = new Map([
    [JSON.stringify(["content", 0, "state", "content", 0, "text"]), meta],
    [JSON.stringify(["content", 0, "state", "content", 1, "text"]), meta],
  ])
  const rows = toMessageWithParts([mk([{ type: "text", text: retainedBlock("A") }, { type: "text", text: retainedBlock("B") }]) as never], [trunc])
  const part = rows[0].parts[0]
  const out = part.state!.output as string
  assert.equal(out.length, 256 * Ki)
  assert.equal(part.truncated?.headChars, 128 * Ki)
  assert.ok(out.startsWith("A".repeat(100)), "joined head from first block")
  assert.ok(out.endsWith("b".repeat(100)), "joined tail from last block")
  assert.equal(part.truncated?.originalBytes, 6 * Mi + 1)
  void block
})

test("A6: translator text accumulator caps with rolling tail + marker", () => {
  const t = new V2EventTranslator()
  const ev = (type: string, data: Record<string, unknown>) => t.translate({ type, data } as never)
  ev("session.step.started", { sessionID: "s1", assistantMessageID: "a1" })
  ev("session.text.started", { sessionID: "s1", assistantMessageID: "a1", ordinal: 0 })
  let last: unknown[] = []
  for (let i = 0; i < 40; i++) {
    last = ev("session.text.delta", { sessionID: "s1", assistantMessageID: "a1", ordinal: 0, delta: "x".repeat(16 * Ki) })
  }
  const part = (last[0] as { properties: { part: Part } }).properties.part
  assert.ok(part.text!.length <= 256 * Ki, `retained ${part.text!.length}`)
  assert.equal(part.truncated?.headChars, 192 * Ki)
  assert.ok((part.truncated?.originalBytes ?? 0) >= 40 * 16 * Ki)
  // Ended evicts the buffer.
  const retainedBefore = t.retainedChars()
  ev("session.text.ended", { sessionID: "s1", assistantMessageID: "a1", ordinal: 0, text: "final" })
  assert.ok(t.retainedChars() < retainedBefore)
})

test("A6: translator tool input overflow skips JSON.parse and marks inputTruncated", () => {
  const t = new V2EventTranslator()
  const ev = (type: string, data: Record<string, unknown>) => t.translate({ type, data } as never)
  ev("session.step.started", { sessionID: "s1", assistantMessageID: "a1" })
  ev("session.tool.input.started", { sessionID: "s1", assistantMessageID: "a1", id: "c1", name: "write" })
  ev("session.tool.input.delta", { sessionID: "s1", assistantMessageID: "a1", id: "c1", delta: `{"content":"${"y".repeat(200 * Ki)}"}` })
  const out = ev("session.tool.success", { sessionID: "s1", assistantMessageID: "a1", id: "c1", content: [{ type: "text", text: "done" }] })
  const part = (out[0] as { properties: { part: Part } }).properties.part
  assert.equal(typeof part.state!.input, "string", "overflowed input stays raw")
  assert.ok((part.state!.input as string).length <= 128 * Ki)
  assert.equal(part.truncated?.inputTruncated, true)
  // Tool buffer evicted on success.
  assert.equal(t.retainedChars(), 0)
})

test("A6: translator global cap bounds retained chars across buffers", () => {
  const t = new V2EventTranslator()
  const ev = (type: string, data: Record<string, unknown>) => t.translate({ type, data } as never)
  // Many sessions, each streaming text: retained never exceeds 4 Mi.
  for (let s = 0; s < 30; s++) {
    ev("session.step.started", { sessionID: `s${s}`, assistantMessageID: `a${s}` })
    ev("session.text.delta", { sessionID: `s${s}`, assistantMessageID: `a${s}`, ordinal: 0, delta: "z".repeat(256 * Ki) })
    assert.ok(t.retainedChars() <= 4 * Mi, `retained ${t.retainedChars()}`)
  }
})

test("A6 (Stage 4 F3): buffer-count flood — entry overhead charged, past-cap buffers count-only", () => {
  const t = new V2EventTranslator()
  const ev = (type: string, data: Record<string, unknown>) => t.translate({ type, data } as never)
  ev("session.step.started", { sessionID: "s1", assistantMessageID: "a1" })
  // 40k empty text buffers in one step: entry overhead fills the 4 Mi
  // global cap (~16k buffers), so the count is bounded by the cap
  // instead of growing with server-supplied ordinals.
  for (let i = 0; i < 40_000; i++) {
    ev("session.text.started", { sessionID: "s1", assistantMessageID: "a1", ordinal: i })
  }
  assert.ok(t.retainedChars() <= 4 * Mi, `retained ${t.retainedChars()}`)
  assert.ok(t.retainedChars() > 4 * Mi - 4096, `overhead charged: retained ${t.retainedChars()}`)
  const charged = t.retainedChars()
  // A past-cap ordinal (key longer than the remaining headroom, so the
  // entry charge cannot fit) is count-only: its delta still emits a
  // capped part, but nothing is retained.
  const lateOrdinal = "z".repeat(4 * Mi - charged + 1024)
  const out = ev("session.text.delta", { sessionID: "s1", assistantMessageID: "a1", ordinal: lateOrdinal, delta: "hello" })
  const part = (out[out.length - 1] as { properties: { part: Part } }).properties.part
  assert.equal(part.text, "hello")
  assert.equal(t.retainedChars(), charged)
  // The ended snapshot heals a count-only buffer with the full text.
  const ended = ev("session.text.ended", { sessionID: "s1", assistantMessageID: "a1", ordinal: lateOrdinal, text: "final text" })
  const endPart = (ended[ended.length - 1] as { properties: { part: Part } }).properties.part
  assert.equal(endPart.text, "final text")
  assert.equal(t.retainedChars(), charged)
  // Tool buffers are count-only past the cap too.
  ev("session.tool.called", { sessionID: "s1", assistantMessageID: "a1", id: "c".repeat(2048), name: "bash", input: { cmd: "ls" } })
  assert.equal(t.retainedChars(), charged)
})

test("A6: translator evicts prior assistant per session on a new step", () => {
  const t = new V2EventTranslator()
  const ev = (type: string, data: Record<string, unknown>) => t.translate({ type, data } as never)
  ev("session.step.started", { sessionID: "s1", assistantMessageID: "a1" })
  ev("session.text.delta", { sessionID: "s1", assistantMessageID: "a1", ordinal: 0, delta: "q".repeat(100 * Ki) })
  const before = t.retainedChars()
  assert.ok(before > 0)
  ev("session.step.started", { sessionID: "s1", assistantMessageID: "a2" })
  assert.equal(t.retainedChars(), 0, "prior assistant buffers evicted")
})

test("A4: shaping caps info strings and node-hostile inputs end to end", () => {
  const rows = toMessageWithParts([
    {
      id: "a1",
      sessionID: "s1",
      type: "assistant",
      time: { created: 1 },
      agent: "a".repeat(5000),
      error: { message: "e".repeat(20 * Ki) },
      content: [
        {
          type: "tool",
          id: "c1",
          name: "bash",
          state: { status: "completed", input: Array.from({ length: 19000 }, () => 7), content: [{ type: "text", text: "ok" }] },
        },
      ],
    } as never,
  ])
  assert.equal(rows[0].info.agent!.length, 1 * Ki)
  assert.equal(rows[0].info.error!.message.length, 8 * Ki)
  const part = rows[0].parts[0]
  assert.equal(part.truncated?.inputTruncated, true)
  assert.ok((part.truncated?.droppedNodes ?? 0) > 0)
  assert.equal(part.state!.output, "ok")
  assert.equal(isStub(part), false)
})

test("A2: tokenizer + shaping integration — 25 MiB tool part shapes truncated", () => {
  const wire = JSON.stringify({
    data: [
      {
        id: "a1",
        sessionID: "s1",
        type: "assistant",
        time: { created: 1 },
        content: [
          { type: "tool", id: "c1", name: "bash", state: { status: "completed", input: {}, content: [{ type: "text", text: "o".repeat(25 * Mi) }] } },
        ],
      },
    ],
    cursor: { next: null },
  })
  const rows: unknown[] = []
  const truncs: unknown[] = []
  parseCappedString(wire, {
    onMessageRow: (row, trunc) => {
      rows.push(row)
      truncs.push(trunc)
    },
  })
  const shaped = toMessageWithParts(rows as never, truncs as never)
  const part = shaped[0].parts[0]
  assert.equal((part.state!.output as string).length, 256 * Ki)
  assert.equal(part.truncated?.originalBytes, 25 * Mi)
})

// #343 regression: mid-run session stats must track the LATEST step usage,
// never the sum of cumulative usage snapshots. Server semantics (upstream
// opencode v2): session.step.ended carries PER-STEP cost/tokens;
// session.usage.updated carries CUMULATIVE session totals (session info,
// not a message). Stamping the cumulative snapshot onto assistant messages
// made SessionInfo show Σ step inputs as "context" (423M tokens / 40406%)
// and sessionCost sum every snapshot ($109 vs $2.52).
test("streaming usage: mid-run stats equal latest step usage, not summed snapshots (#343)", () => {
  const t = new V2EventTranslator()
  let seq = 0
  const raw = (type: string, data: Record<string, unknown>): V2RawEvent => ({
    id: `evt343-${seq++}`,
    created: 2000 + seq,
    type,
    data,
  })

  // Apply translated events the way the stores do: message.updated merges
  // by id; session.usage carries the server cumulative cost for the header.
  let messages: Message[] = []
  let serverCost: number | undefined
  const apply = (events: ReturnType<V2EventTranslator["translate"]>) => {
    for (const e of events) {
      if (e.type === "message.updated") {
        // #331: mergeIncomingMessage returns { messages, resolvedTempID? }.
        messages = mergeIncomingMessage(messages, e.properties.info as Message).messages
      }
      if (e.type === "session.usage") {
        serverCost = e.properties.cost as number
      }
    }
  }
  // Mirrors SessionInfo's token selection: last assistant message with
  // output > 0, total = input+output+reasoning+cache.read+cache.write.
  const displayedTokens = () => {
    let last: Message | null = null
    for (const m of messages) {
      if (m.role === "assistant" && m.tokens && m.tokens.output > 0) last = m
    }
    const tk = last?.tokens
    return (tk?.input || 0) + (tk?.output || 0) + (tk?.reasoning || 0) + (tk?.cache?.read || 0) + (tk?.cache?.write || 0)
  }
  const displayedCost = () => sessionCost(messages, serverCost)

  const step = (n: number, input: number, cost: number, cumCost: number, cumInput: number) => {
    apply(t.translate(raw("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_a1", agent: "build", model: { id: "m1", providerID: "p1" }, started: 100 + n })))
    apply(t.translate(raw("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_a1", finish: "tool-calls", cost, tokens: { input, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } })))
    apply(t.translate(raw("session.usage.updated", { sessionID: "ses_1", cost: cumCost, tokens: { input: cumInput, output: 1000 * n, reasoning: 0, cache: { read: 0, write: 0 } } })))
  }

  apply(t.translate(raw("session.execution.started", { sessionID: "ses_1" })))
  step(1, 100_000, 0.1, 0.1, 100_000)
  step(2, 200_000, 0.2, 0.3, 300_000)

  // Mid-run: context = latest step (200k in + 1k out), cost = server total.
  assert.equal(displayedTokens(), 201_000)
  assert.equal(displayedCost(), 0.3)

  // A new step starting must not wipe the usage already on screen.
  apply(t.translate(raw("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_a1", agent: "build", model: { id: "m1", providerID: "p1" }, started: 103 })))
  assert.equal(displayedTokens(), 201_000)
  assert.equal(displayedCost(), 0.3)

  // Step 3 ends; a replayed duplicate of its step.ended (same event id,
  // SSE reconnect) must not double-add its cost.
  const ended3 = raw("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_a1", finish: "stop", cost: 0.3, tokens: { input: 300_000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } })
  apply(t.translate(ended3))
  apply(t.translate(ended3))
  apply(t.translate(raw("session.usage.updated", { sessionID: "ses_1", cost: 0.6, tokens: { input: 600_000, output: 3000, reasoning: 0, cache: { read: 0, write: 0 } } })))
  apply(t.translate(raw("session.execution.succeeded", { sessionID: "ses_1" })))

  assert.equal(displayedTokens(), 301_000)
  assert.equal(displayedCost(), 0.6)
  // Per-message cost accumulates its steps (0.1+0.2+0.3), duplicate ignored.
  assert.equal(messages.find((m) => m.id === "msg_a1")?.cost, 0.6)
})

test("streaming usage: step-end dedupe set is FIFO-bounded (#343 + #331)", () => {
  const t = new V2EventTranslator()
  const ended = (id: string): V2RawEvent => ({
    id,
    created: 3000,
    type: "session.step.ended",
    data: {
      sessionID: "ses_1",
      assistantMessageID: "msg_a1",
      finish: "stop",
      cost: 1,
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  })
  t.translate({ id: "evt-start", created: 2999, type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_a1" } })
  const costOf = (events: ReturnType<V2EventTranslator["translate"]>) =>
    (events[0] as { properties: { info: Message } }).properties.info.cost
  let last: ReturnType<V2EventTranslator["translate"]> = []
  for (let i = 0; i < 5000; i++) last = t.translate(ended(`evt-end-${i}`))
  assert.equal(costOf(last), 5000)
  // The most recent step-end is still deduped on replay.
  assert.equal(costOf(t.translate(ended("evt-end-4999"))), 5000)
  // The oldest id fell out of the 4096-entry FIFO window: its replay
  // double-adds one step (the next session.usage total supersedes it).
  assert.equal(costOf(t.translate(ended("evt-end-0"))), 5001)
})
