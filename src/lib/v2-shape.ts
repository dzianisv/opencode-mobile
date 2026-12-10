// Conversion layer between the opencode v2 HTTP/SSE payloads and the internal
// v1-style shapes the stores and chat UI consume (Session, Message, Part,
// Event {type, properties}, ...). Keeping every mapping in one pure module
// (only `import type` from sdk.ts, which is erased at runtime) makes it fully
// unit-testable under plain `node --test` and keeps sdk.ts thin.
//
// Reference: docs/v2-api-map.md (verified against a live opencode v2 server).
import type { Agent, Command, Event, FileEntry, Message, MessageWithParts, Part, Project, Session } from "./sdk"
import type { TruncationIndex, TruncationMeta } from "./capped-json"
import {
  INPUT_STRING_CAP,
  REASONING_CAP,
  TEXT_CAP,
  TOOL_OUTPUT_CAP,
  boundedStringify,
  capDeltaAppend,
  capMessageInfo,
  capMessageWithParts,
  capPart,
  joinCopy,
  sliceRetained,
  utf8ByteLength,
  type PartTruncationInfo,
} from "./part-caps.ts"

// --- raw v2 shapes (subset we consume) ---

export interface V2LocationRef {
  directory: string
}

export interface V2ModelRef {
  id: string
  providerID: string
  variant?: string
}

export interface V2Tokens {
  input: number
  output: number
  reasoning?: number
  cache?: { read: number; write: number }
}

export interface V2SessionInfo {
  id: string
  parentID?: string
  projectID: string
  agent?: string
  model?: V2ModelRef
  title?: string
  // Cumulative session usage (server totals across every step), mirrored
  // live by session.usage.updated. Absent on servers that don't send it.
  cost?: number
  tokens?: V2Tokens
  subpath?: string
  revert?: { messageID: string; partID?: string }
  location: V2LocationRef
  time: { created: number; updated: number; archived?: number; idle?: number }
}

export interface V2ToolContent {
  type: "text" | "file"
  text?: string
  uri?: string
  mime?: string
  name?: string | null
}

export interface V2ToolState {
  status: "streaming" | "running" | "completed" | "error"
  input?: unknown
  content?: V2ToolContent[]
  metadata?: Record<string, unknown>
  error?: { message?: string; data?: { message?: string } } & Record<string, unknown>
}

export interface V2AssistantContentPart {
  type: "text" | "reasoning" | "tool"
  text?: string
  id?: string
  name?: string
  state?: V2ToolState
  time?: { created?: number; ran?: number; completed?: number }
}

export interface V2FileAttachment {
  data?: string
  mime?: string
  uri?: string
  name?: string
  source?: { type: string; path?: string }
}

export interface V2Message {
  id: string
  sessionID?: string
  type: string
  time: { created: number; completed?: number }
  text?: string
  files?: V2FileAttachment[]
  agent?: string
  model?: V2ModelRef
  content?: V2AssistantContentPart[]
  finish?: string
  cost?: number
  tokens?: V2Tokens
  error?: { message?: string; data?: { message?: string } } & Record<string, unknown>
  outcome?: string
}

export interface V2PermissionRequest {
  id: string
  sessionID: string
  action: string
  resources: string[]
  metadata?: Record<string, unknown>
  source?: { type: string; messageID?: string; id?: string }
}

export interface V2FormOption {
  value: string
  label: string
  description?: string
}

export interface V2FormField {
  key: string
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external"
  title?: string
  description?: string
  options?: V2FormOption[]
  custom?: boolean
}

export interface V2FormInfo {
  id: string
  sessionID: string
  title: string
  fields: V2FormField[]
}

export interface V2AgentInfo {
  id: string
  name: string
  description?: string
  mode: "subagent" | "primary" | "all"
  hidden?: boolean
  color?: string
  model?: V2ModelRef
  steps?: number
}

export interface V2CommandInfo {
  name: string
  description?: string
}

export interface V2ModelInfo {
  id: string
  modelID: string
  providerID: string
  name: string
  capabilities: { tools: boolean; input: string[]; output: string[] }
  variants: Array<{ id: string; settings?: { reasoning?: { enabled?: boolean; effort?: string } } }>
  cost?: Array<{ input: number; output: number }>
  status?: "alpha" | "beta" | "deprecated" | "active"
  enabled?: boolean
  limit: { context: number; output: number }
}

export interface V2ProviderInfo {
  id: string
  name: string
  activation?: "auto" | "enabled" | "disabled"
}

export interface V2ProjectInfo {
  id: string
  canonical: string
}

export interface V2FsEntry {
  path: string
  type: "file" | "directory"
}

export interface V2RawEvent {
  id?: string
  created?: number
  type: string
  data?: Record<string, any>
}

// --- pending-request registry -------------------------------------------------
// v2 permission/form replies are session-scoped (`/api/session/{id}/...`), but
// the app calls `permission.reply(requestID)` globally. Remember which session
// owns each request (from SSE events and list endpoints — both flow through
// this module) so the SDK can build the right URL. Forms additionally keep
// their fields so `question.reply(answers)` can map selected labels back to
// the keyed Form.Answer object v2 expects.

interface PendingRequest {
  sessionID: string
  fields?: V2FormField[]
}

const pendingRequests = new Map<string, PendingRequest>()

export function rememberPermissionRequest(req: V2PermissionRequest): void {
  pendingRequests.set(req.id, { sessionID: req.sessionID })
}

export function rememberForm(form: V2FormInfo): void {
  pendingRequests.set(form.id, { sessionID: form.sessionID, fields: answerFields(form.fields) })
}

export function forgetPendingRequest(id: string): void {
  pendingRequests.delete(id)
}

export function pendingRequestInfo(id: string): PendingRequest | undefined {
  return pendingRequests.get(id)
}

export function clearPendingRequests(): void {
  pendingRequests.clear()
}

// --- conversions ---------------------------------------------------------------

export function toSession(info: V2SessionInfo): Session {
  return {
    id: info.id,
    slug: "",
    projectID: info.projectID,
    directory: info.location?.directory ?? "",
    parentID: info.parentID,
    title: info.title ?? "",
    version: "",
    // #187: carry agent/model/idle — V2SessionInfo has them, the old mapping
    // dropped them, and the subagent rows need them without a per-child fetch.
    // Omitted (not undefined-valued) when the server sends none, so the
    // mapped shape is unchanged for sessions without them.
    ...(info.agent !== undefined ? { agent: info.agent } : {}),
    ...(info.model ? { model: { providerID: info.model.providerID, modelID: info.model.id } } : {}),
    ...(info.cost !== undefined ? { cost: info.cost } : {}),
    ...(info.tokens ? { tokens: { input: info.tokens.input, output: info.tokens.output, reasoning: info.tokens.reasoning, cache: info.tokens.cache } } : {}),
    time: {
      created: info.time?.created ?? 0,
      updated: info.time?.updated ?? 0,
      archived: info.time?.archived,
      ...(info.time?.idle !== undefined ? { idle: info.time.idle } : {}),
    },
    revert: info.revert ? { messageID: info.revert.messageID, partID: info.revert.partID } : undefined,
  }
}

function structuredErrorMessage(error: unknown): string {
  if (!error) return "Session error occurred"
  if (typeof error === "string") return error
  const e = error as { message?: string; data?: { message?: string } }
  // Bounded serializer (#331 §3): a hostile error object cannot expand
  // past 256 Ki chars through this stringify.
  return e.message || e.data?.message || boundedStringify(error)
}

function attachmentUrl(f: V2FileAttachment): string {
  if (f.uri) return f.uri
  if (f.data && f.mime) return `data:${f.mime};base64,${f.data}`
  if (f.source?.path) return f.source.path
  return ""
}

function metaAt(trunc: TruncationIndex | undefined, path: Array<string | number>): TruncationMeta | undefined {
  return trunc?.get(JSON.stringify(path))
}

/** Sum originalBytes over metas whose path starts with `prefix`. */
function metaBytesUnder(trunc: TruncationIndex | undefined, prefix: Array<string | number>): number {
  if (!trunc) return 0
  let total = 0
  for (const [key, meta] of trunc) {
    const path = JSON.parse(key) as Array<string | number>
    if (prefix.every((seg, i) => path[i] === seg)) total += meta.originalBytes
  }
  return total
}

function metaInputTruncated(trunc: TruncationIndex | undefined, prefix: Array<string | number>): boolean {
  if (!trunc) return false
  for (const key of trunc.keys()) {
    const path = JSON.parse(key) as Array<string | number>
    if (prefix.every((seg, i) => path[i] === seg)) return true
  }
  return false
}

interface ShapedParts {
  parts: Part[]
  partTrunc: Map<string, PartTruncationInfo>
}

function userParts(
  messageID: string,
  msg: { text?: string; files?: V2FileAttachment[] },
  trunc?: TruncationIndex,
  pathPrefix: Array<string | number> = [],
): ShapedParts {
  const parts: Part[] = []
  const partTrunc = new Map<string, PartTruncationInfo>()
  if (msg.text) {
    const id = `${messageID}-text`
    parts.push({ id, messageID, type: "text", text: msg.text })
    const meta = metaAt(trunc, [...pathPrefix, "text"])
    if (meta) partTrunc.set(id, { primaryMeta: meta, originalBytes: meta.originalBytes })
  }
  const files = msg.files || []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const url = attachmentUrl(f)
    // Placeholder pin (#331 §2.2): a wire entry carrying a payload field
    // always yields a file part; payload-free entries still skip.
    const hasPayloadField = f.data !== undefined || f.uri !== undefined || f.source?.path !== undefined
    if (!url && !hasPayloadField) continue
    const id = `${messageID}-file-${parts.length}`
    const payloadMetas = [
      metaAt(trunc, [...pathPrefix, "files", i, "data"]),
      metaAt(trunc, [...pathPrefix, "files", i, "uri"]),
      metaAt(trunc, [...pathPrefix, "files", i, "source", "path"]),
    ].filter((m): m is TruncationMeta => m !== undefined)
    const placeholder = !url || payloadMetas.length > 0
    parts.push({ id, messageID, type: "file", mime: f.mime, url: placeholder ? "" : url, filename: f.name })
    if (placeholder) {
      partTrunc.set(id, {
        originalBytes: payloadMetas.reduce((a, m) => a + m.originalBytes, 0),
        filePlaceholder: true,
      })
    }
  }
  return { parts, partTrunc }
}

interface OutputBlock {
  retained: string
  meta?: TruncationMeta
}

interface JoinedOutput {
  output: string | undefined
  primaryMeta?: TruncationMeta
  originalBytes: number
}

/**
 * Join tool-output blocks under the joined-primary rule (#331 §1.4/§2.1):
 * the joined string is one logical primary — head from block heads in
 * wire order, tail from block tails — so per-block middles never splice
 * into the retained output.
 */
function joinToolOutput(blocks: OutputBlock[], headCap: number, tailCap: number): JoinedOutput {
  const included = blocks.filter((b) => b.retained.length > 0 || b.meta)
  if (included.length === 0) return { output: undefined, originalBytes: 0 }
  const anyMeta = included.some((b) => b.meta)
  if (!anyMeta) {
    return { output: included.map((b) => b.retained).join("\n"), originalBytes: 0 }
  }
  const originalChars =
    included.reduce((a, b) => a + (b.meta?.originalChars ?? b.retained.length), 0) + (included.length - 1)
  const originalBytes =
    included.reduce((a, b) => a + (b.meta?.originalBytes ?? utf8ByteLength(b.retained)), 0) + (included.length - 1)

  const headOf = (b: OutputBlock) => (b.meta ? b.retained.slice(0, b.meta.headChars) : b.retained)
  const tailOf = (b: OutputBlock) => (b.meta ? b.retained.slice(b.meta.headChars) : "")
  const originalLen = (b: OutputBlock) => b.meta?.originalChars ?? b.retained.length

  // Joined head: prefix of the original joined string.
  let head = ""
  let remaining = headCap
  for (let i = 0; i < included.length && remaining > 0; i++) {
    if (i > 0) {
      head += "\n"
      remaining--
      if (remaining <= 0) break
    }
    const b = included[i]
    const take = Math.min(originalLen(b), remaining)
    head += headOf(b).slice(0, take)
    remaining -= take
  }
  // Joined tail: suffix of the original joined string.
  let tail = ""
  remaining = tailCap
  for (let i = included.length - 1; i >= 0 && remaining > 0; i--) {
    if (i < included.length - 1) {
      tail = "\n" + tail
      remaining--
      if (remaining <= 0) break
    }
    const b = included[i]
    const take = Math.min(originalLen(b), remaining)
    const seg = b.meta ? tailOf(b) : b.retained
    tail = seg.slice(Math.max(0, seg.length - take)) + tail
    remaining -= take
  }
  const output = head + tail
  return {
    output,
    primaryMeta: { originalChars, originalBytes, headChars: head.length, tailChars: tail.length },
    originalBytes,
  }
}

function toolOutputBlocks(content: V2ToolContent[] | undefined, trunc: TruncationIndex | undefined, pathPrefix: Array<string | number>): OutputBlock[] {
  if (!content) return []
  return content.map((c, j) => {
    if (c.type === "text") return { retained: c.text ?? "", meta: metaAt(trunc, [...pathPrefix, j, "text"]) }
    return { retained: c.uri ? `[${c.name || c.uri}]` : "" }
  })
}

function mapToolState(
  state: V2ToolState | undefined,
  trunc?: TruncationIndex,
  pathPrefix: Array<string | number> = [],
  targetPrimary?: { head: number; tail: number },
): { state: Part["state"]; truncInfo?: PartTruncationInfo } {
  if (!state) return { state: { status: "pending" } }
  const title = typeof state.metadata?.title === "string" ? (state.metadata.title as string) : undefined
  const caps = targetPrimary ?? TOOL_OUTPUT_CAP
  const joined = joinToolOutput(toolOutputBlocks(state.content, trunc, [...pathPrefix, "content"]), caps.head, caps.tail)
  const inputBytes = metaBytesUnder(trunc, [...pathPrefix, "input"])
  const inputTruncated = metaInputTruncated(trunc, [...pathPrefix, "input"])
  const otherBytes =
    metaBytesUnder(trunc, pathPrefix) - inputBytes - (joined.primaryMeta ? joined.originalBytes : 0)
  const truncInfo: PartTruncationInfo | undefined =
    joined.primaryMeta || inputTruncated || otherBytes > 0
      ? {
          primaryMeta: joined.primaryMeta,
          originalBytes: (joined.primaryMeta ? joined.originalBytes : 0) + inputBytes + Math.max(0, otherBytes),
          inputTruncated: inputTruncated || undefined,
        }
      : undefined
  if (state.status === "streaming" || state.status === "running") {
    return { state: { status: "running", input: state.input, title }, truncInfo }
  }
  if (state.status === "completed") {
    return { state: { status: "completed", input: state.input, output: joined.output, title }, truncInfo }
  }
  return {
    state: {
      status: "error",
      input: state.input,
      output: joined.output,
      title,
      error: { message: structuredErrorMessage(state.error) },
    },
    truncInfo,
  }
}

function assistantParts(
  messageID: string,
  content: V2AssistantContentPart[] | undefined,
  trunc?: TruncationIndex,
  targetPartID?: string,
): ShapedParts {
  const parts: Part[] = []
  const partTrunc = new Map<string, PartTruncationInfo>()
  for (let i = 0; i < (content || []).length; i++) {
    const c = content![i]
    if (c.type === "text" || c.type === "reasoning") {
      const id = `${messageID}-${c.type}-${i}`
      parts.push({ id, messageID, type: c.type, text: c.text ?? "" })
      const meta = metaAt(trunc, ["content", i, "text"])
      if (meta) partTrunc.set(id, { primaryMeta: meta, originalBytes: meta.originalBytes })
      continue
    }
    if (c.type === "tool") {
      const id = `${messageID}-tool-${c.id || i}`
      const mapped = mapToolState(
        c.state,
        trunc,
        ["content", i, "state"],
        targetPartID === id ? { head: 3 * 1024 * 1024, tail: 1024 * 1024 } : undefined,
      )
      parts.push({
        id,
        messageID,
        type: "tool",
        tool: c.name,
        callID: c.id,
        state: mapped.state,
        time: { start: c.time?.created, end: c.time?.completed },
      })
      if (mapped.truncInfo) partTrunc.set(id, mapped.truncInfo)
    }
  }
  return { parts, partTrunc }
}

export interface ShapeRowOptions {
  targetPartID?: string
  targetMessage?: boolean
}

/**
 * Shape one raw v2 row into a capped MessageWithParts (#331 §2): field
 * caps, per-part/per-message node caps, and the 256-parts cap apply via
 * capMessageWithParts with the row's tokenizer truncation index. Marker
 * rows return null.
 */
export function shapeV2Row(m: V2Message, trunc?: TruncationIndex, opts?: ShapeRowOptions): MessageWithParts | null {
  if (m.type === "user") {
    const shaped = userParts(m.id, m, trunc)
    const capped = capMessageWithParts(
      {
        id: m.id,
        sessionID: m.sessionID ?? "",
        role: "user",
        time: { created: m.time?.created ?? 0 },
        agent: m.agent,
        model: m.model ? { providerID: m.model.providerID, modelID: m.model.id } : undefined,
      },
      shaped.parts,
      { partTrunc: shaped.partTrunc, targetPartID: opts?.targetPartID, targetMessage: opts?.targetMessage },
    )
    return { info: capped.info, parts: capped.parts, droppedPartCount: capped.droppedPartCount }
  }
  if (m.type === "assistant") {
    const shaped = assistantParts(m.id, m.content, trunc, opts?.targetPartID)
    const capped = capMessageWithParts(
      {
        id: m.id,
        sessionID: m.sessionID ?? "",
        role: "assistant",
        time: { created: m.time?.created ?? 0, completed: m.time?.completed },
        agent: m.agent,
        modelID: m.model?.id,
          providerID: m.model?.providerID,
          cost: m.cost,
          tokens: m.tokens
            ? {
                input: m.tokens.input,
                output: m.tokens.output,
                reasoning: m.tokens.reasoning,
                cache: m.tokens.cache,
              }
            : undefined,
          error: m.error ? { message: structuredErrorMessage(m.error) } : undefined,
          finish: m.finish,
        },
        shaped.parts,
        { partTrunc: shaped.partTrunc, targetPartID: opts?.targetPartID, targetMessage: opts?.targetMessage },
      )
      return { info: capped.info, parts: capped.parts, droppedPartCount: capped.droppedPartCount }
    }
    // idle / agent-switched / model-switched / compaction / system / synthetic
    // / shell / skill markers carry no chat content - skipped.
    return null
  }

// v2 projects a session timeline of typed messages (user / assistant / idle /
// switch markers / ...). The chat UI only understands user+assistant messages
// with parts, so markers are dropped and the rest reshaped. Input is expected
// oldest-first (order=asc); output preserves that order. `truncationsList`
// is parallel to `messages` (per-row tokenizer indexes, #331 §1.3).
export function toMessageWithParts(
  messages: V2Message[],
  truncationsList?: Array<TruncationIndex | undefined>,
  opts?: { targetMessageID?: string; targetPartID?: string },
): MessageWithParts[] {
  const out: MessageWithParts[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    const isTarget = opts?.targetMessageID === m.id
    const row = shapeV2Row(m, truncationsList?.[i], {
      targetMessage: isTarget,
      targetPartID: isTarget ? opts?.targetPartID : undefined,
    })
    if (row) out.push(row)
  }
  return out
}

export function toPermissionRequest(req: V2PermissionRequest) {
  return {
    id: req.id,
    sessionID: req.sessionID,
    permission: req.action,
    patterns: req.resources || [],
    metadata: req.metadata || {},
    tool: req.source?.type === "tool" && req.source.messageID ? { messageID: req.source.messageID, callID: req.source.id ?? "" } : undefined,
  }
}

// Fields that actually render as questions (external fields have no UI here);
// the same filtered list keys the answer mapping so indices stay aligned.
function answerFields(fields: V2FormField[]): V2FormField[] {
  return (fields || []).filter((f) => f.type !== "external")
}

export function toQuestionRequest(form: V2FormInfo) {
  const questions = answerFields(form.fields).map((f) => {
    const options = (f.options || []).map((o) => ({ label: o.label || o.value, description: o.description || "" }))
    if (f.type === "boolean") {
      return {
        question: f.description || f.title || f.key,
        header: f.title || f.key,
        options: [
          { label: "Yes", description: "" },
          { label: "No", description: "" },
        ],
        multiple: false,
        custom: false,
      }
    }
    const hasOptions = options.length > 0
    return {
      question: f.description || f.title || f.key,
      header: f.title || f.key,
      options,
      multiple: f.type === "multiselect",
      custom: f.custom !== false && (f.type === "string" || f.type === "number" || f.type === "integer" || !hasOptions),
    }
  })
  return {
    id: form.id,
    sessionID: form.sessionID,
    questions,
    tool: undefined,
  }
}

// Map QuestionPrompt's label-based answers back to v2's keyed Form.Answer.
export function formAnswerFromFields(fields: V2FormField[] | undefined, answers: string[][]): Record<string, unknown> {
  const answer: Record<string, unknown> = {}
  for (let i = 0; i < (fields || []).length; i++) {
    const f = fields![i]
    const selected = answers[i] || []
    const valueOf = (label: string): string => {
      const opt = (f.options || []).find((o) => (o.label || o.value) === label)
      return opt ? opt.value : label
    }
    if (selected.length === 0) continue
    if (f.type === "multiselect") {
      answer[f.key] = selected.map(valueOf)
    } else if (f.type === "boolean") {
      answer[f.key] = selected[0] === "Yes" || selected[0] === "true"
    } else if (f.type === "number" || f.type === "integer") {
      const n = Number(selected[0])
      if (!Number.isNaN(n)) answer[f.key] = n
    } else {
      answer[f.key] = valueOf(selected[0])
    }
  }
  return answer
}

export function toAgent(a: V2AgentInfo): Agent {
  return {
    name: a.id,
    description: a.description,
    mode: a.mode,
    hidden: a.hidden,
    color: a.color,
    model: a.model ? { modelID: a.model.id, providerID: a.model.providerID } : undefined,
    options: {},
    steps: a.steps,
  }
}

export function toCommand(c: V2CommandInfo): Command {
  return { name: c.name, description: c.description, template: "", hints: [], mcp: false }
}

export function toProject(p: V2ProjectInfo): Project {
  return { id: p.id, name: p.canonical, path: { cwd: p.canonical, root: p.canonical, absolute: p.canonical } }
}

export function toFileEntries(location: V2LocationRef | undefined, entries: V2FsEntry[]): FileEntry[] {
  const base = location?.directory ?? ""
  return entries.map((e) => ({
    name: e.path.split("/").filter(Boolean).pop() || e.path,
    path: e.path,
    absolute: e.path.startsWith("/") ? e.path : `${base}/${e.path}`.replace(/\/{2,}/g, "/"),
    type: e.type,
    ignored: false,
  }))
}

// v2 splits providers and models across two endpoints; rebuild the v1-style
// catalog object ModelPicker/VariantPicker consume.
export function toProviderCatalog(
  providers: V2ProviderInfo[],
  models: V2ModelInfo[],
  defaultModel: V2ModelInfo | null,
): {
  all: Array<{ id: string; name: string; models: Record<string, any> }>
  default: Record<string, string>
  connected: string[]
} {
  const byProvider = new Map<string, { id: string; name: string; models: Record<string, any> }>()
  for (const p of providers || []) {
    byProvider.set(p.id, { id: p.id, name: p.name, models: {} })
  }
  const connected = new Set<string>()
  for (const m of models || []) {
    if (!byProvider.has(m.providerID)) {
      byProvider.set(m.providerID, { id: m.providerID, name: m.providerID, models: {} })
    }
    if (m.enabled === false) continue
    connected.add(m.providerID)
    const entry = byProvider.get(m.providerID)!
    const variants: Record<string, { reasoningEffort?: string }> = {}
    for (const v of m.variants || []) {
      variants[v.id] = { reasoningEffort: v.settings?.reasoning?.effort }
    }
    entry.models[m.id] = {
      id: m.id,
      name: m.name || m.modelID,
      attachment: (m.capabilities?.input || []).includes("image"),
      reasoning:
        (m.capabilities?.input || []).includes("reasoning") ||
        (m.variants || []).some((v) => v.settings?.reasoning && v.settings.reasoning.enabled !== false),
      tool_call: Boolean(m.capabilities?.tools),
      cost: m.cost?.[0] ? { input: m.cost[0].input, output: m.cost[0].output } : undefined,
      limit: { context: m.limit?.context ?? 0, output: m.limit?.output ?? 0 },
      status: m.status,
      variants: Object.keys(variants).length > 0 ? variants : undefined,
    }
  }
  const defaultByProvider: Record<string, string> = {}
  if (defaultModel) defaultByProvider[defaultModel.providerID] = defaultModel.id
  return {
    all: Array.from(byProvider.values()).filter((p) => Object.keys(p.models).length > 0),
    default: defaultByProvider,
    connected: Array.from(connected),
  }
}

// --- SSE event translation -----------------------------------------------------
// v2 streams typed execution events (session.text.delta, session.tool.called,
// ...) scoped by assistantMessageID. The app's stores consume the v1 taxonomy
// (message.updated / message.part.updated / session.status / ...), so the
// translator accumulates streamed content client-side and re-emits it as
// part/message updates. Docs: docs/v2-api-map.md "Event taxonomy".

function ev(type: string, properties: Record<string, unknown>): Event {
  return { type, properties }
}

interface ToolBuf {
  sessionID: string
  messageID: string
  name: string
  /** Retained input prefix (<=128 Ki chars); overflow skips JSON.parse. */
  input: string
  inputOverflow: boolean
  inputBytes: number
  start?: number
  /** Entry overhead charged to the global cap (0 = count-only). */
  overhead: number
  /** False past the global cap: transient, nothing retained (#331 F3). */
  retained: boolean
}

interface TextBuf {
  text: string
  headChars?: number
  truncated: boolean
  /** Logical byte count of the full stream (chars-as-bytes on deltas). */
  bytes: number
  logicalChars: number
  /** Entry overhead charged to the global cap (0 = count-only). */
  overhead: number
  /** False past the global cap: transient, nothing retained (#331 F3). */
  retained: boolean
}

/** Global translator retained cap across all buffers (#331 §0A row 12). */
export const TRANSLATOR_GLOBAL_CAP = 4 * 1024 * 1024

/**
 * Per-buffer entry overhead charged to the global cap, plus the key
 * length (#331 Stage 4 F3). Without it, empty buffers cost ~0 counted
 * chars and the buffer COUNT grows with server-supplied ordinals/tool
 * ids inside one step. Charging entry overhead bounds the count by
 * cap / overhead; past the cap a buffer is count-only (transient:
 * events still emit capped parts, the ended snapshot heals content).
 */
export const TRANSLATOR_BUFFER_OVERHEAD = 256

/** Max step-end event ids retained for replay dedupe (#343 + #331 bound). */
export const SEEN_STEP_ENDS_CAP = 4096

export class V2EventTranslator {
  private assistants = new Map<string, Message>()
  private textBuf = new Map<string, TextBuf>()
  private reasoningBuf = new Map<string, TextBuf>()
  private tools = new Map<string, ToolBuf>()
  private globalRetained = 0
  // Raw event ids of step endings already folded into a message cost, so an
  // SSE replay after reconnect cannot double-add a step (#343). Bounded
  // FIFO (#331): at most SEEN_STEP_ENDS_CAP ids of <=256 chars retained;
  // a replay older than the window can double-add one step's cost, which
  // the next session.usage server total supersedes in the stats UI.
  private seenStepEnds = new Set<string>()

  reset(): void {
    this.assistants.clear()
    this.textBuf.clear()
    this.reasoningBuf.clear()
    this.tools.clear()
    this.globalRetained = 0
    this.seenStepEnds.clear()
  }

  /** Retained chars currently held across all buffers (test seam). */
  retainedChars(): number {
    return this.globalRetained
  }

  private textBufFor(map: Map<string, TextBuf>, key: string): TextBuf {
    const existing = map.get(key)
    if (existing) return existing
    const overhead = TRANSLATOR_BUFFER_OVERHEAD + key.length
    if (this.globalRetained + overhead > TRANSLATOR_GLOBAL_CAP) {
      return { text: "", truncated: false, bytes: 0, logicalChars: 0, overhead: 0, retained: false }
    }
    const buf: TextBuf = { text: "", truncated: false, bytes: 0, logicalChars: 0, overhead, retained: true }
    this.globalRetained += overhead
    map.set(key, buf)
    return buf
  }

  private toolBufFor(id: string, sessionID: string, messageID: string, name: string): ToolBuf {
    const existing = this.tools.get(id)
    if (existing) return existing
    const overhead = TRANSLATOR_BUFFER_OVERHEAD + id.length
    if (this.globalRetained + overhead > TRANSLATOR_GLOBAL_CAP) {
      return { sessionID, messageID, name, input: "", inputOverflow: false, inputBytes: 0, overhead: 0, retained: false }
    }
    const buf: ToolBuf = { sessionID, messageID, name, input: "", inputOverflow: false, inputBytes: 0, overhead, retained: true }
    this.globalRetained += overhead
    this.tools.set(id, buf)
    return buf
  }

  private appendText(buf: TextBuf, delta: string, cap: { head: number; tail: number }, metaBytes?: number): void {
    buf.bytes += metaBytes ?? delta.length
    buf.logicalChars += metaBytes !== undefined ? 0 : delta.length
    if (!buf.retained) {
      // Count-only: emit this delta capped, retain nothing.
      const r = capDeltaAppend("", delta, cap)
      buf.text = r.next
      buf.headChars = r.headChars
      buf.truncated = r.truncated
      return
    }
    const r = capDeltaAppend(buf.text, delta, cap, buf.headChars)
    const allowed = TRANSLATOR_GLOBAL_CAP - this.globalRetained
    if (r.netDelta > allowed) {
      // Global cap: retain only the allowed net growth as a prefix
      // extension; the rest counts as overflow (ended snapshot heals).
      const keepTotal = buf.text.length + Math.max(0, allowed)
      buf.text = joinCopy((buf.text + delta).slice(0, keepTotal))
      buf.truncated = true
      buf.headChars = Math.min(buf.headChars ?? keepTotal, keepTotal)
      this.globalRetained += Math.max(0, allowed)
      return
    }
    this.globalRetained += r.netDelta
    buf.text = r.next
    buf.headChars = r.headChars
    buf.truncated = r.truncated
  }

  private replaceText(buf: TextBuf, full: string, cap: { head: number; tail: number }, meta?: TruncationMeta): void {
    if (!buf.retained) {
      // Count-only: the ended snapshot still emits in full (capped).
      if (meta) {
        buf.text = sliceRetained(full, meta, cap.head, cap.tail)
        buf.headChars = Math.min(meta.headChars, cap.head)
        buf.truncated = buf.text.length < meta.originalChars
        buf.bytes = meta.originalBytes
        buf.logicalChars = meta.originalChars
      } else {
        const r = capDeltaAppend("", full, cap)
        buf.text = r.next
        buf.headChars = r.headChars
        buf.truncated = r.truncated
        buf.bytes = utf8ByteLength(full)
        buf.logicalChars = full.length
      }
      return
    }
    this.globalRetained -= buf.text.length
    if (meta) {
      buf.text = sliceRetained(full, meta, cap.head, cap.tail)
      buf.headChars = Math.min(meta.headChars, cap.head)
      buf.truncated = buf.text.length < meta.originalChars
      buf.bytes = meta.originalBytes
      buf.logicalChars = meta.originalChars
    } else {
      const r = capDeltaAppend("", full, cap)
      buf.text = r.next
      buf.headChars = r.headChars
      buf.truncated = r.truncated
      buf.bytes = utf8ByteLength(full)
      buf.logicalChars = full.length
    }
    const allowed = TRANSLATOR_GLOBAL_CAP - this.globalRetained
    if (buf.text.length > allowed) {
      buf.text = joinCopy(buf.text.slice(0, Math.max(0, allowed)))
      buf.truncated = true
      buf.headChars = Math.min(buf.headChars ?? buf.text.length, buf.text.length)
    }
    this.globalRetained += buf.text.length
  }

  private dropTextBuf(map: Map<string, TextBuf>, key: string): void {
    const buf = map.get(key)
    if (!buf) return
    this.globalRetained -= buf.text.length + buf.overhead
    map.delete(key)
  }

  private dropToolBuf(id: string): void {
    const buf = this.tools.get(id)
    if (!buf) return
    this.globalRetained -= buf.input.length + buf.overhead
    this.tools.delete(id)
  }

  private appendToolInput(buf: ToolBuf, delta: string, metaBytes?: number): void {
    buf.inputBytes += metaBytes ?? delta.length
    if (!buf.retained) {
      buf.input = joinCopy(delta.slice(0, INPUT_STRING_CAP))
      buf.inputOverflow = delta.length > INPUT_STRING_CAP || metaBytes !== undefined
      return
    }
    if (buf.inputOverflow) return
    const allowed = Math.min(INPUT_STRING_CAP - buf.input.length, TRANSLATOR_GLOBAL_CAP - this.globalRetained)
    if (delta.length <= allowed) {
      buf.input += delta
      this.globalRetained += delta.length
      return
    }
    if (allowed > 0) {
      buf.input += delta.slice(0, allowed)
      this.globalRetained += allowed
    }
    buf.inputOverflow = true
  }

  private replaceToolInput(buf: ToolBuf, full: string, metaBytes?: number): void {
    if (!buf.retained) {
      buf.inputBytes = metaBytes ?? utf8ByteLength(full)
      buf.input = joinCopy(full.slice(0, INPUT_STRING_CAP))
      buf.inputOverflow = full.length > buf.input.length || metaBytes !== undefined
      return
    }
    this.globalRetained -= buf.input.length
    buf.inputBytes = metaBytes ?? utf8ByteLength(full)
    const allowed = Math.min(INPUT_STRING_CAP, TRANSLATOR_GLOBAL_CAP - this.globalRetained)
    buf.input = joinCopy(full.slice(0, Math.max(0, allowed)))
    buf.inputOverflow = full.length > buf.input.length || metaBytes !== undefined
    this.globalRetained += buf.input.length
  }

  // assistants keeps the latest message per session: a new step evicts the
  // prior assistant entry and any of its un-ended buffers (§5 eviction).
  private evictPriorAssistant(sessionID: string, keepID: string): void {
    for (const [id, m] of this.assistants) {
      if (m.sessionID !== sessionID || id === keepID) continue
      this.assistants.delete(id)
      for (const key of [...this.textBuf.keys()]) if (key.startsWith(`${id}|`)) this.dropTextBuf(this.textBuf, key)
      for (const key of [...this.reasoningBuf.keys()]) if (key.startsWith(`${id}|`)) this.dropTextBuf(this.reasoningBuf, key)
      for (const [toolID, buf] of [...this.tools]) if (buf.messageID === id) this.dropToolBuf(toolID)
    }
  }

  // Content events can arrive before session.step.started for a step; emit a
  // synthesized message.updated the first time we see an assistantMessageID so
  // the chat always has a message bubble to attach parts to.
  private ensureAssistant(sessionID: string, messageID: string, created?: number): Event[] {
    if (this.assistants.has(messageID)) return []
    this.evictPriorAssistant(sessionID, messageID)
    const msg: Message = {
      id: messageID,
      sessionID,
      role: "assistant",
      time: { created: created ?? Date.now() },
    }
    this.assistants.set(messageID, msg)
    return [ev("message.updated", { info: capMessageInfo(msg) })]
  }

  private assistantMessage(sessionID: string, messageID: string, created?: number): Message {
    const existing = this.assistants.get(messageID)
    if (existing) return existing
    this.evictPriorAssistant(sessionID, messageID)
    const msg: Message = {
      id: messageID,
      sessionID,
      role: "assistant",
      time: { created: created ?? Date.now() },
    }
    this.assistants.set(messageID, msg)
    return msg
  }

  private emitTextPart(sessionID: string, messageID: string, type: "text" | "reasoning", key: string, buf: TextBuf): Event {
    const part: Part = { id: `${type}-${key}`, sessionID, messageID, type, text: buf.text }
    const capped = capPart(
      part,
      buf.truncated
        ? {
            trunc: {
              originalBytes: buf.bytes,
              primaryMeta: {
                originalChars: Math.max(buf.logicalChars, buf.text.length),
                originalBytes: buf.bytes,
                headChars: buf.headChars ?? buf.text.length,
                tailChars: buf.text.length - (buf.headChars ?? buf.text.length),
              },
            },
          }
        : undefined,
    )
    return ev("message.part.updated", { part: capped })
  }

  translate(raw: V2RawEvent, trunc?: TruncationIndex): Event[] {
    const d = raw.data || {}
    const sessionID = d.sessionID as string | undefined

    switch (raw.type) {
      case "server.connected":
      case "project.updated":
      case "session.inbox.delivered":
      case "session.viewed":
      case "session.metadata.updated":
      case "session.model.selected":
      case "session.agent.selected":
      case "session.usage.recorded":
        return []

      case "session.execution.started":
        if (!sessionID) return []
        return [ev("session.status", { sessionID, status: { type: "busy" } })]

      case "session.execution.succeeded":
      case "session.execution.interrupted":
      case "session.execution.failed": {
        if (!sessionID) return []
        const out: Event[] = []
        if (raw.type === "session.execution.failed") {
          out.push(ev("session.error", { sessionID, error: { message: structuredErrorMessage(d.error) } }))
        }
        out.push(ev("session.status", { sessionID, status: { type: "idle" } }))
        return out
      }

      case "session.error":
        if (!sessionID) return []
        return [ev("session.error", { sessionID, error: { message: structuredErrorMessage(d.error) } })]

      case "session.step.started": {
        if (!sessionID || !d.assistantMessageID) return []
        this.evictPriorAssistant(sessionID, d.assistantMessageID)
        // An assistantMessageID can span several steps of one turn. Keep the
        // usage already folded into it — replacing the message wholesale
        // wiped the on-screen tokens/cost until the next step ended (#343).
        // Eviction above keeps this id, so the folded usage survives.
        const base = this.assistants.get(d.assistantMessageID)
        const msg: Message = {
          ...base,
          id: d.assistantMessageID,
          sessionID,
          role: "assistant",
          time: { created: d.started ?? raw.created ?? Date.now() },
          agent: d.agent,
          modelID: d.model?.id,
          providerID: d.model?.providerID,
          finish: undefined,
          error: undefined,
        }
        const cappedMsg = capMessageInfo(msg)
        this.assistants.set(msg.id, cappedMsg)
        return [ev("message.updated", { info: cappedMsg })]
      }

      case "session.step.ended":
      case "session.step.failed": {
        if (!d.assistantMessageID) return []
        const base = this.assistantMessage(sessionID ?? "", d.assistantMessageID, raw.created)
        // step.ended/failed usage is PER-STEP (upstream recordStep adds it
        // into the turn total and keeps it as "last" = context size).
        // Tokens therefore REPLACE (latest step = current context), while
        // cost ACCUMULATES onto the message so sessionCost's sum over
        // messages stays the session total. The event-id dedupe keeps an
        // SSE replay from double-adding a step (#343).
        const replay = raw.id !== undefined && this.seenStepEnds.has(raw.id)
        if (raw.id !== undefined && raw.id.length <= 256) {
          this.seenStepEnds.add(raw.id)
          if (this.seenStepEnds.size > SEEN_STEP_ENDS_CAP) {
            // FIFO eviction: Set iterates in insertion order.
            this.seenStepEnds.delete(this.seenStepEnds.values().next().value as string)
          }
        }
        const stepCost = typeof d.cost === "number" && !replay ? d.cost : 0
        const msg: Message = {
          ...base,
          time: { ...base.time, completed: raw.created ?? Date.now() },
          finish: raw.type === "session.step.failed" ? (d.finish ?? "error") : d.finish,
          ...(raw.type === "session.step.failed" && d.error ? { error: { message: structuredErrorMessage(d.error) } } : {}),
          // Round to micro-dollars: repeated float addition drifts
          // (0.1 + 0.2 + 0.3 !== 0.6) and the UI shows 2-4dp.
          cost: stepCost > 0 ? Math.round(((base.cost ?? 0) + stepCost) * 1e6) / 1e6 : base.cost,
          tokens: d.tokens ? { input: d.tokens.input, output: d.tokens.output, reasoning: d.tokens.reasoning, cache: d.tokens.cache } : base.tokens,
        }
        this.assistants.set(msg.id, msg)
        return [ev("message.updated", { info: capMessageInfo(msg) })]
      }

      case "session.usage.updated": {
        // Cumulative SESSION totals (upstream stores them on session info,
        // never on a message). Stamping them onto the latest assistant
        // message made the stats bar show Σ step inputs as the context
        // size and summed every snapshot into the cost (#343: 423M tokens
        // / 40406% / $109 mid-run). Route them as session-level usage;
        // per-message tokens/cost come from step.ended alone.
        if (!sessionID) return []
        if (d.cost === undefined && !d.tokens) return []
        return [
          ev("session.usage", {
            sessionID,
            ...(d.cost !== undefined ? { cost: d.cost } : {}),
            ...(d.tokens ? { tokens: { input: d.tokens.input, output: d.tokens.output, reasoning: d.tokens.reasoning, cache: d.tokens.cache } } : {}),
          }),
        ]
      }

      case "session.text.started":
      case "session.text.delta":
      case "session.text.ended": {
        if (!sessionID || !d.assistantMessageID) return []
        const pre = this.ensureAssistant(sessionID, d.assistantMessageID, raw.created)
        const key = `${d.assistantMessageID}|${d.ordinal ?? 0}`
        const buf = this.textBufFor(this.textBuf, key)
        if (raw.type === "session.text.started") {
          return [...pre, this.emitTextPart(sessionID, d.assistantMessageID, "text", key, buf)]
        }
        if (raw.type === "session.text.ended" && d.text !== undefined) {
          this.replaceText(buf, String(d.text), TEXT_CAP, metaAt(trunc, ["data", "text"]))
        } else {
          const chunk = raw.type === "session.text.delta" ? String(d.delta ?? "") : String(d.text ?? "")
          const meta = metaAt(trunc, ["data", raw.type === "session.text.delta" ? "delta" : "text"])
          this.appendText(buf, chunk, TEXT_CAP, meta?.originalBytes)
          if (meta) buf.logicalChars += meta.originalChars
        }
        const out = [...pre, this.emitTextPart(sessionID, d.assistantMessageID, "text", key, buf)]
        if (raw.type === "session.text.ended") this.dropTextBuf(this.textBuf, key)
        return out
      }

      case "session.reasoning.started":
      case "session.reasoning.delta":
      case "session.reasoning.ended": {
        if (!sessionID || !d.assistantMessageID) return []
        const pre = this.ensureAssistant(sessionID, d.assistantMessageID, raw.created)
        const key = `${d.assistantMessageID}|${d.ordinal ?? 0}`
        const buf = this.textBufFor(this.reasoningBuf, key)
        if (raw.type === "session.reasoning.started") {
          return [...pre, this.emitTextPart(sessionID, d.assistantMessageID, "reasoning", key, buf)]
        }
        if (raw.type === "session.reasoning.ended" && d.text !== undefined) {
          this.replaceText(buf, String(d.text), REASONING_CAP, metaAt(trunc, ["data", "text"]))
        } else {
          const chunk = raw.type === "session.reasoning.delta" ? String(d.delta ?? "") : String(d.text ?? "")
          const meta = metaAt(trunc, ["data", raw.type === "session.reasoning.delta" ? "delta" : "text"])
          this.appendText(buf, chunk, REASONING_CAP, meta?.originalBytes)
          if (meta) buf.logicalChars += meta.originalChars
        }
        const out = [...pre, this.emitTextPart(sessionID, d.assistantMessageID, "reasoning", key, buf)]
        if (raw.type === "session.reasoning.ended") this.dropTextBuf(this.reasoningBuf, key)
        return out
      }

      case "session.tool.input.started":
      case "session.tool.input.delta":
      case "session.tool.input.ended":
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed": {
        if (!sessionID || !d.id || !d.assistantMessageID) return []
        const pre = this.ensureAssistant(sessionID, d.assistantMessageID, raw.created)
        const buf = this.toolBufFor(d.id, sessionID, d.assistantMessageID, d.name ?? "tool")
        if (d.name) buf.name = d.name
        if (raw.type === "session.tool.input.delta") {
          this.appendToolInput(buf, String(d.delta ?? ""), metaAt(trunc, ["data", "delta"])?.originalBytes)
        }
        if (raw.type === "session.tool.input.ended" && d.text !== undefined) {
          this.replaceToolInput(buf, String(d.text), metaAt(trunc, ["data", "text"])?.originalBytes)
        }

        const joined = joinToolOutput(toolOutputBlocks(d.content, trunc, ["data", "content"]), TOOL_OUTPUT_CAP.head, TOOL_OUTPUT_CAP.tail)
        let state: Part["state"]
        if (raw.type === "session.tool.success") {
          state = { status: "completed", input: parsedToolInput(buf), output: joined.output, title: typeof d.metadata?.title === "string" ? d.metadata.title : undefined, time: { start: buf.start, end: raw.created } }
        } else if (raw.type === "session.tool.failed") {
          state = { status: "error", input: parsedToolInput(buf), output: joined.output, error: { message: structuredErrorMessage(d.error) }, time: { start: buf.start, end: raw.created } }
        } else {
          state = { status: "running", input: raw.type === "session.tool.called" ? d.input : parsedToolInput(buf), title: typeof d.metadata?.title === "string" ? d.metadata.title : undefined, time: { start: buf.start } }
        }
        if (raw.type === "session.tool.called") buf.start = buf.start ?? raw.created
        const part: Part = { id: `tool-${d.id}`, sessionID, messageID: d.assistantMessageID, type: "tool", tool: buf.name, callID: d.id, state }
        const truncInfo: PartTruncationInfo | undefined =
          joined.primaryMeta || buf.inputOverflow
            ? {
                primaryMeta: joined.primaryMeta,
                originalBytes: (joined.primaryMeta ? joined.originalBytes : 0) + (buf.inputOverflow ? buf.inputBytes : 0),
                inputTruncated: buf.inputOverflow || undefined,
              }
            : undefined
        const capped = capPart(part, truncInfo ? { trunc: truncInfo } : undefined)
        const out = [...pre, ev("message.part.updated", { part: capped })]
        if (raw.type === "session.tool.success" || raw.type === "session.tool.failed") this.dropToolBuf(d.id)
        return out
      }

      case "session.inbox.enqueued": {
        // The projected user message id equals the inbox item id (verified live),
        // so emitting it here resolves the app's optimistic `temp-` message.
        if (!sessionID || !d.inboxID) return []
        const item = d.item || {}
        const info: Message = {
          id: d.inboxID,
          sessionID,
          role: "user",
          time: { created: raw.created ?? Date.now() },
        }
        const out: Event[] = [ev("message.updated", { info: capMessageInfo(info) })]
        const prefix: Array<string | number> = item.payload ? ["data", "item", "payload"] : ["data", "item"]
        const shaped = userParts(d.inboxID, item.payload || item, trunc, prefix)
        for (const part of shaped.parts) {
          out.push(ev("message.part.updated", { part: capPart(part, { trunc: shaped.partTrunc.get(part.id) }) }))
        }
        return out
      }

      case "session.inbox.cancelled":
        if (!sessionID || !d.inboxID) return []
        return [ev("message.removed", { sessionID, messageID: d.inboxID })]

      case "session.created": {
        if (!d.id) return []
        return [ev("session.created", { info: toSession(d as unknown as V2SessionInfo) })]
      }

      case "session.updated":
      case "session.renamed":
      case "session.moved":
      case "session.forked": {
        if (!d.id) return []
        return [ev("session.updated", { info: toSession(d as unknown as V2SessionInfo) })]
      }

      case "permission.asked": {
        if (!d.id || !d.sessionID) return []
        rememberPermissionRequest(d as V2PermissionRequest)
        return [ev("permission.asked", toPermissionRequest(d as V2PermissionRequest))]
      }

      case "permission.replied":
      case "permission.rejected": {
        if (!d.id) return []
        const known = pendingRequestInfo(d.id)
        forgetPendingRequest(d.id)
        const sid = d.sessionID ?? known?.sessionID
        if (!sid) return []
        return [ev("permission.replied", { sessionID: sid, requestID: d.id })]
      }

      case "form.created": {
        // v2 nests the form under `data.form` — unlike `permission.asked`, whose
        // payload is the flat Permission.Request. Live-verified on v2.0.16
        // (evt_0d4be7612002H8CTkutJnzghGX): data = {form: {id, sessionID, title, fields}}.
        // Reading `d.id` here returns undefined, so the event was dropped silently
        // and the question prompt never rendered.
        const form = (d.form ?? d) as V2FormInfo
        if (!form.id || !form.sessionID) return []
        rememberForm(form)
        return [ev("question.asked", toQuestionRequest(form))]
      }

      case "form.replied": {
        if (!d.id) return []
        const known = pendingRequestInfo(d.id)
        forgetPendingRequest(d.id)
        const sid = d.sessionID ?? known?.sessionID
        if (!sid) return []
        return [ev("question.replied", { sessionID: sid, requestID: d.id })]
      }

      case "form.cancelled": {
        if (!d.id) return []
        const known = pendingRequestInfo(d.id)
        forgetPendingRequest(d.id)
        const sid = d.sessionID ?? known?.sessionID
        if (!sid) return []
        return [ev("question.rejected", { sessionID: sid, requestID: d.id })]
      }

      default:
        return []
    }
  }
}

function parsedToolInput(buf: ToolBuf): unknown {
  if (!buf.input) return undefined
  // Overflowed input cannot parse (truncated JSON): carry the capped raw
  // string; capPart marks it inputTruncated -> GenericDetail (§5).
  if (buf.inputOverflow) return buf.input
  try {
    return JSON.parse(buf.input)
  } catch {
    return buf.input
  }
}
