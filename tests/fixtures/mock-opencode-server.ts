// Minimal opencode-server protocol stub used by the Maestro activation E2E flows
// (.maestro/flows/activation-*.yaml). It is NOT a real opencode server — it
// implements just enough of the REST + Server-Sent-Events surface that the
// mobile client (src/lib/sdk.ts) actually talks to, so the app can genuinely
// go through connect -> create session -> send message -> receive a streamed
// reply against something real instead of a live server.
//
// Protocol notes (read from src/lib/sdk.ts / src/stores/connections.ts /
// src/stores/events.ts — NOT guessed):
//   - There is no WebSocket anywhere in the client. "Connect" = one GET
//     /global/health call (src/stores/connections.ts testConnection()).
//   - Real-time updates (including the assistant's streamed reply) arrive via
//     a single long-lived SSE connection: GET /global/event, framed as
//     `data: <json>\n\n` lines (see src/lib/sse.ts SSEParser).
//   - Sending a message is fire-and-forget: POST /session/:id/prompt_async
//     returns immediately; the actual reply is delivered as
//     `message.updated` + `message.part.updated` + `session.status` (idle)
//     events on the SSE stream (src/stores/events.ts).
//   - GET /api/event is the v2 SSE stream: same framing as /global/event
//     (heartbeat comment frames every 2s, `data:` frames) but v2-shaped raw
//     events (`{type, data}` — see src/lib/v2-shape.ts V2EventTranslator):
//     a `server.connected` frame on subscribe, plus
//     `session.execution.started`/`succeeded` lifecycle frames when a prompt
//     runs. Transport-level coverage for the SSE liveness work (#189/#186),
//     not a full v2 content stream — message content still flows over the
//     v1 endpoint only.
//   - The real server ALSO persists and broadcasts the USER's message. The
//     app relies on this: any `message.updated` event strips optimistic
//     `temp-` messages (src/stores/sessions.ts handleEvent), so if the mock
//     only broadcast the assistant reply, the user's sent message would
//     vanish from the transcript. The mock therefore stores the user message
//     from the prompt_async body and broadcasts it (message.updated +
//     message.part.updated) before the canned assistant reply, and returns
//     it from GET /session/:id/message.
//
// Also implements the surface the newer flows need (DirectoryBrowserSheet,
// all-sessions across directories, VariantPicker — see
// .maestro/flows/directory-picker.yaml / all-sessions.yaml / variant-picker.yaml):
//   - GET /file (directory-scoped via the x-opencode-directory header, NOT the
//     literal ?path= query — see src/lib/headers.ts) -> FAKE_FILE_TREE below.
//   - GET /project -> FAKE_SERVER_PROJECTS, for the "Server Projects" section.
//   - POST /session honors x-opencode-directory so sessions can be created in
//     a browsed/picked folder.
//   - GET /session/:id, needed to open a session from the directory-less
//     all-sessions list (src/stores/sessions.ts loadSessions/selectSession),
//     including sessions the client never itself created.
//   - Per-directory workspace scoping is ENFORCED (like the real server):
//     GET /session/:id and GET /session/:id/message 404 unless the request's
//     x-opencode-directory (or DEFAULT_DIRECTORY when absent) matches the
//     session's own directory, and GET /session without ?roots=true only
//     lists the request directory's sessions. This is what gives
//     all-sessions.yaml teeth as a #46/#48 regression test — an app that
//     stops threading the session's directory gets 404s, not silent passes.
//   - GET /provider's mock-model carries `variants` (low/medium/high) so
//     VariantPicker has options to render.
//
// Shared-state note: in CI (.github/workflows/activation-e2e.yml) the
// instance on port 4099 is shared by directory-picker.yaml and then
// variant-picker.yaml (run sequentially in the same emulator session).
// State persists across flows — e.g. the session directory-picker creates in
// /mock/project/backend still exists when variant-picker runs. That is
// harmless today (variant-picker creates its own quick session and never
// asserts on list contents), but keep it in mind when adding assertions
// about "how many sessions exist" to either flow — or give a new flow its
// own port instead.
//
// Two modes:
//   - Normal mode: implements the endpoints above so the app can connect,
//     open a session, send a message, and render a canned assistant reply.
//   - `--fail-auth` mode: every request returns 401, simulating a
//     connect-time auth failure (GitHub issue #76's failure class). Used by
//     .maestro/flows/activation-negative-401.yaml to assert the app surfaces
//     a visible, actionable error instead of failing silently.
//
// Usage:
//   node tests/fixtures/mock-opencode-server.ts --port 4096
//   node tests/fixtures/mock-opencode-server.ts --port 4097 --fail-auth
//   node tests/fixtures/mock-opencode-server.ts --port 4098 --seed-sessions
//   node tests/fixtures/mock-opencode-server.ts --port 4100 --seed-diff

import http from "node:http"
import { randomUUID } from "node:crypto"

export interface MockServerOptions {
  port: number
  /** When true, ALL requests return 401 (simulates issue #76's connect-time auth failure). */
  failAuth?: boolean
  /** Canned assistant reply text streamed back after a prompt is submitted. */
  replyText?: string
  /** Delay before the canned reply is pushed over SSE, in ms. */
  replyDelayMs?: number
  /**
   * Pre-populate two sessions in two different directories at startup
   * (used by .maestro/flows/all-sessions.yaml to test the directory-less
   * "all sessions across all projects" list — see src/stores/sessions.ts
   * loadSessions()'s clientForDirectory(undefined) — and the cross-project
   * open regression for GitHub issues #46/#48).
   */
  seedSessions?: boolean
  /**
   * Pre-populate a session (id "seed-diff", in DEFAULT_DIRECTORY so it shows
   * up on the normal home-tab session list) with TWO assistant messages:
   * the first contains a wide `edit` tool part (renders via DiffView) and a
   * wide fenced code block in its text (renders via CodeBlock) — used by
   * .maestro/flows/diff-scroll.yaml (GitHub issue #21) to prove wide lines
   * wrap on-device instead of truncating; the second is the issue #335
   * large-content fixture (long paragraph + 5,000-char line + 2,000-line
   * code block) proving bounded per-Text measure with expand.
   *
   * Deliberately seeded as pre-existing history, fetched via GET
   * /session/:id/message, NOT delivered over SSE — the positive-flow SSE
   * render bug (issue #90) is being fixed separately, and this flow must not
   * depend on it landing first.
   */
  seedDiff?: boolean
  /**
   * Pre-populate a parent session (id "seed-parent", in DEFAULT_DIRECTORY)
   * with two children (parentID "seed-parent") — used by
   * .maestro/flows/subagents.yaml and the subagents block of
   * src/lib/session-list.integration.test.ts (#187) to prove the global pool
   * carries children with parentID, selectChildren isolates one parent's
   * children, and the root list stays roots-only. The done child carries
   * agent/model + time.idle (renders Done with an agent · model line); the
   * idle child carries neither (renders Idle with no agent line).
   */
  seedSubagents?: boolean
  /**
   * Pre-populate sessions for the #325 header-race investigation
   * (plus race-long, the #357 long-transcript clipping-churn leg)
   * (.maestro/flows/header-race-325.yaml): race-a and race-c in
   * /mock/project, race-b in /mock/project/other-dir. Each carries priced
   * assistant messages so the session header's costText (#293) is non-null
   * and flips null -> "$x" as messages resolve on entry; titles are long
   * so the native header re-measures on every title change. Session GET
   * and message GET responses are delayed ~400ms in this mode so the
   * title/badge/cost header steps land inside the native push transition
   * instead of completing before it (real servers resolve in the same
   * window; an instant localhost reply would hide the race).
   */
  seedHeaderRace?: boolean
  /**
   * Pre-populate a session (id "seed-long-history", in DEFAULT_DIRECTORY)
   * with 120 alternating user/assistant messages (#331 bounded-fetch
   * repro): enough history that one 25-message page never covers it, so
   * open / idle-refresh / scroll-top / resync each exercise paging. The
   * v2 timeline interleaves an "idle" marker row after every message so
   * raw pages yield fewer chat messages than rows (design B4).
   */
  seedLongHistory?: boolean
  /**
   * Pre-populate a session (id "seed-math") with one assistant message
   * exercising LaTeX math rendering (issue #361, docs/latex-math.md
   * Acceptance 3): display \\[ \\] and $$ $$, inline \\( \\) and $ $,
   * table/list math, a 20-fraction paragraph, a wide matrix, an invalid
   * formula (source fallback), a math fence, and prices/shell vars that
   * must stay literal. Driven by .maestro/flows/math-361.yaml.
   */
  seedMath?: boolean
  /**
   * Stage 6 validation seed for issue #360 (throwaway harness): three
   * sessions — seed-ultra (user + 21 empty assistant steps + final
   * answer), seed-ultra-live (user + 22 steps, last tool running, no
   * final), seed-ultra-error (3 steps + failed-tool message + 3 steps +
   * final). Driven by .maestro/flows/ultra-360.yaml on port 4104.
   */
  seedUltra?: boolean
}

interface StoredSession {
  id: string
  slug: string
  projectID: string
  directory: string
  parentID?: string
  title: string
  version: string
  agent?: string
  model?: { providerID: string; modelID: string }
  time: { created: number; updated: number; idle?: number }
}

interface StoredPart {
  id: string
  sessionID: string
  messageID: string
  type: string
  text?: string
  // Tool part fields (type: "tool") — mirrors src/lib/sdk.ts's Part interface,
  // needed to seed a populated `edit` tool call for --seed-diff.
  tool?: string
  callID?: string
  state?: {
    status: "pending" | "running" | "completed" | "error"
    input?: unknown
    output?: unknown
    title?: string
    error?: { message: string }
    time?: { start?: number; end?: number }
  }
  time?: { start?: number; end?: number }
}

interface StoredMessageInfo {
  id: string
  sessionID: string
  role: "user" | "assistant"
  time: { created: number; completed?: number }
  modelID?: string
  providerID?: string
  // Per-assistant-message spend in $ — the real server reports it, and the
  // session header (#293) sums it. Same value as src/lib/demo-script.ts.
  cost?: number
}

interface StoredMessage {
  info: StoredMessageInfo
  parts: StoredPart[]
}

export const DEFAULT_REPLY_TEXT = "Hello from the mock opencode server — activation e2e canned reply."

// The directory a request is scoped to when the client sends no
// x-opencode-directory header (i.e. a connection added without an explicit
// directory). Mirrors the real server's notion of a default/current workspace.
export const DEFAULT_DIRECTORY = "/mock/project"

// Resolve the workspace directory a request is scoped to. Directory-scoped
// clients (src/stores/connections.ts clientForDirectory(dir)) send the
// x-opencode-directory header (src/lib/headers.ts); directory-less clients
// send none and fall back to DEFAULT_DIRECTORY.
function requestDirectory(req: http.IncomingMessage): string {
  return (req.headers["x-opencode-directory"] as string | undefined) || DEFAULT_DIRECTORY
}

// Fake server-side filesystem tree for DirectoryBrowserSheet
// (src/components/chat/DirectoryBrowserSheet.tsx -> client.file.list({path: "."})
// -> GET /file). The client always requests path=".", scoping to a directory
// entirely via the x-opencode-directory header (src/lib/headers.ts) — so this
// map is keyed by absolute directory, not by the literal query string.
// Root has two subdirectories (for the picker + Up-navigation flow) plus one
// regular file (to exercise DirectoryBrowserSheet's type === "directory" filter).
export const FAKE_FILE_TREE: Record<string, Array<{ name: string; path: string; absolute: string; type: "file" | "directory"; ignored: boolean }>> = {
  "/mock/project": [
    { name: "frontend", path: "frontend", absolute: "/mock/project/frontend", type: "directory", ignored: false },
    { name: "backend", path: "backend", absolute: "/mock/project/backend", type: "directory", ignored: false },
    { name: "README.md", path: "README.md", absolute: "/mock/project/README.md", type: "file", ignored: false },
  ],
  "/mock/project/frontend": [],
  "/mock/project/backend": [],
}

// Fake server-known projects (GET /project), consumed by the "Server Projects"
// section of the New Session modal (app/(tabs)/index.tsx). "mock-project"
// matches GET /project/current so the UI filters it out of this list.
export const FAKE_SERVER_PROJECTS = [
  { id: "mock-project", name: "mock-project", path: { cwd: "/mock/project", root: "/mock/project", absolute: "/mock/project" } },
  {
    id: "mock-project-docs",
    name: "docs-project",
    path: { cwd: "/mock/docs-project", root: "/mock/docs-project", absolute: "/mock/docs-project" },
  },
]

// Exported so .maestro/flows/diff-scroll.yaml's assertions and this file's
// own seeding logic share one source of truth for what's "off-screen until
// you scroll" in the seeded diff/code content.
export const SEED_DIFF_SESSION_ID = "seed-diff"
export const SEED_DIFF_TITLE = "Wide Diff Session"
export const SEED_DIFF_TOOL_TITLE = "Edit wide_diff_target.ts"
export const SEED_DIFF_LINE_MARKER = "ZZZ_DIFF_SCROLL_TARGET_ZZZ"
export const SEED_CODE_LINE_MARKER = "ZZZ_CODE_SCROLL_TARGET_ZZZ"
// Large-content fixture markers (issue #335): the second seeded message in
// the seed-diff session carries a long paragraph, a single very long code
// line, and a multi-thousand-line code block whose tail line only mounts
// after the CodeBlock expand tap. .maestro/flows/diff-scroll.yaml asserts
// on these markers (Maestro text selectors are full-match regexes, so the
// flow wraps each marker in .*...*).
export const SEED_LARGE_PARA_MARKER = "ZZZ_LARGE_PARA_END_ZZZ"
export const SEED_LARGE_MID_MARKER = "ZZZ_LARGE_MID_ZZZ"
export const SEED_LARGE_LONG_LINE_MARKER = "ZZZ_LARGE_LONG_LINE_END_ZZZ"
export const SEED_LARGE_TAIL_MARKER = "ZZZ_LARGE_TAIL_ZZZ"
export const SEED_LARGE_CODE_LINES = 2000
// Many-block fixture markers (issue #345): the OLDEST seeded message in the
// seed-diff session carries 300 paragraphs, a 100-row table, and a 100-item
// list — each individually past its mount-batch window (300-view block
// budget, 160-cell table budget, 30-item list window), so the tail markers
// mount only after the expand taps. .maestro/flows/diff-scroll.yaml asserts
// the absent→present transitions; the run's logcat verdict asserts no ANR
// fired while mounting/expanding. Oldest position keeps the flow's
// existing message-1/message-2 navigation unchanged.
export const SEED_BLOCKS_HEAD_MARKER = "ZZZ_BLOCKS_HEAD_ZZZ"
export const SEED_BLOCKS_TAIL_MARKER = "ZZZ_BLOCKS_TAIL_ZZZ"
export const SEED_TABLE_TAIL_MARKER = "ZZZ_TABLE_TAIL_ZZZ"
export const SEED_LIST_TAIL_MARKER = "ZZZ_LIST_TAIL_ZZZ"

// Exported so .maestro/flows/subagents.yaml's assertions, the subagents block
// of src/lib/session-list.integration.test.ts, and this file's own seeding
// logic share one source of truth for the seeded parent/child pair (#187).
export const SEED_PARENT_SESSION_ID = "seed-parent"
export const SEED_PARENT_TITLE = "Parent Session"
export const SEED_CHILD_DONE_ID = "seed-child-done"
export const SEED_CHILD_DONE_TITLE = "Done Subagent"
export const SEED_CHILD_IDLE_ID = "seed-child-idle"
export const SEED_CHILD_IDLE_TITLE = "Idle Subagent"

// Long, space-free filler so the RN <Text> can't word-wrap it — it just
// overflows its parent, which is exactly what the horizontal ScrollView (the
// fix under test) exists to make scrollable instead of clipped/truncated.
const WIDE_FILLER = "x".repeat(220)

export function createMockOpencodeServer(opts: MockServerOptions) {
  const {
    port,
    failAuth = false,
    replyText = DEFAULT_REPLY_TEXT,
    replyDelayMs = 300,
    seedSessions = false,
    seedDiff = false,
    seedSubagents = false,
    seedHeaderRace = false,
    seedLongHistory = false,
    seedMath = false,
    seedUltra = false,
  } = opts

  const sessions = new Map<string, StoredSession>()
  const messagesBySession = new Map<string, StoredMessage[]>()
  const sseClients = new Set<http.ServerResponse>()
  const sseV2Clients = new Set<http.ServerResponse>()

  if (seedDiff) {
    const now = Date.now()
    const session: StoredSession = {
      id: SEED_DIFF_SESSION_ID,
      slug: "seed-diff",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      title: SEED_DIFF_TITLE,
      version: "0.0.0-mock",
      time: { created: now - 30_000, updated: now - 20_000 },
    }
    sessions.set(session.id, session)

    const messageID = "seed-diff-msg"
    const info: StoredMessageInfo = {
      id: messageID,
      sessionID: session.id,
      role: "assistant",
      time: { created: now - 25_000, completed: now - 20_000 },
      modelID: "mock-model",
      providerID: "mock",
    }

    // Populated `edit` tool call: renders via ToolCallCard -> EditDetail ->
    // DiffView (src/components/chat/DiffView.tsx) once the card is expanded.
    // One short unchanged line + one wide added line, so DiffView's diff has
    // both a context row and an "add" row whose text overflows the ScrollView.
    const toolPart: StoredPart = {
      id: "seed-diff-tool",
      sessionID: session.id,
      messageID,
      type: "tool",
      tool: "edit",
      callID: "seed-diff-call-1",
      state: {
        status: "completed",
        title: SEED_DIFF_TOOL_TITLE,
        input: {
          filePath: "src/wide_diff_target.ts",
          oldString: "const shortLine = 1",
          newString: `const shortLine = 1\nconst wideLine = "${WIDE_FILLER}${SEED_DIFF_LINE_MARKER}"`,
        },
        output: "applied",
      },
    }

    // Wide fenced code block in the reply text: renders via
    // Markdown -> CustomRenderer.code -> CodeBlock
    // (src/components/markdown/CodeBlock.tsx).
    const textPart: StoredPart = {
      id: "seed-diff-text",
      sessionID: session.id,
      messageID,
      type: "text",
      text:
        "Here is a wide code sample:\n\n```typescript\n" +
        `const wideCodeLine = "${WIDE_FILLER}${SEED_CODE_LINE_MARKER}"\n` +
        "```\n",
    }

    // Large-content message (issue #335): a long paragraph (bounded split
    // rendering), then a fenced code block of 2,000 lines (initial line
    // window + expand). Line 105 carries the mid marker and line 120 is a
    // single ~4,100-char line (per-line chunking); both sit just past the
    // 100-line initial window so the flow can reach them with a short
    // scroll after expanding, while the tail marker on line 2,000 proves
    // the full block mounted. All three markers are absent from the
    // accessibility tree until the expand tap mounts them — the flow
    // asserts exactly that transition, and the run's logcat verdict
    // asserts no ANR fired while mounting the expanded block.
    // The paragraph and long-line lengths are chosen so the chunk that
    // carries each end marker is short (a few wrapped lines): Maestro's
    // 100%-visibility scroll can never be satisfied by a chunk taller
    // than the emulator viewport, so a marker buried in a tall final
    // chunk would be unreachable even though it rendered.
    const largeMessageID = "seed-diff-large-msg"
    const largeInfo: StoredMessageInfo = {
      id: largeMessageID,
      sessionID: session.id,
      role: "assistant",
      time: { created: now - 15_000, completed: now - 10_000 },
      modelID: "mock-model",
      providerID: "mock",
    }
    const largeParagraph =
      "Large paragraph sentence for bounded measure proof. ".repeat(45) + SEED_LARGE_PARA_MARKER
    const largeCodeLines: string[] = []
    for (let i = 1; i <= SEED_LARGE_CODE_LINES; i++) {
      if (i === 105) largeCodeLines.push(`const mid = "${SEED_LARGE_MID_MARKER}"`)
      else if (i === 120) largeCodeLines.push(`const longLine = "${"x".repeat(4050)}${SEED_LARGE_LONG_LINE_MARKER}"`)
      else if (i === SEED_LARGE_CODE_LINES) largeCodeLines.push(`const tail = "${SEED_LARGE_TAIL_MARKER}"`)
      else largeCodeLines.push(`const largeLine${i} = ${i}`)
    }
    const largeTextPart: StoredPart = {
      id: "seed-diff-large-text",
      sessionID: session.id,
      messageID: largeMessageID,
      type: "text",
      text: `${largeParagraph}\n\n\`\`\`typescript\n${largeCodeLines.join("\n")}\n\`\`\`\n`,
    }

    // Many-block message (issue #345): 300 paragraphs + 100-row table +
    // 100-item list. Unbounded, this message mounts ~1,300 views in one
    // commit; windowed, the initial mount is the first ~100 paragraphs
    // and each expand tap mounts one bounded window more.
    const blocksMessageID = "seed-diff-blocks-msg"
    const blocksInfo: StoredMessageInfo = {
      id: blocksMessageID,
      sessionID: session.id,
      role: "assistant",
      time: { created: now - 28_000, completed: now - 27_000 },
      modelID: "mock-model",
      providerID: "mock",
    }
    const blockParagraphs: string[] = []
    for (let i = 1; i <= 300; i++) {
      if (i === 1) blockParagraphs.push(`Block paragraph 1 ${SEED_BLOCKS_HEAD_MARKER}`)
      else if (i === 300) blockParagraphs.push(`Block paragraph 300 ${SEED_BLOCKS_TAIL_MARKER}`)
      else blockParagraphs.push(`Block paragraph ${i} with some text.`)
    }
    const tableRows: string[] = []
    for (let i = 1; i <= 100; i++) {
      tableRows.push(i === 100 ? `| row100 | ${SEED_TABLE_TAIL_MARKER} |` : `| row${i} | value${i} |`)
    }
    const listItems: string[] = []
    for (let i = 1; i <= 100; i++) {
      listItems.push(i === 100 ? `- list item 100 ${SEED_LIST_TAIL_MARKER}` : `- list item ${i}`)
    }
    const blocksTextPart: StoredPart = {
      id: "seed-diff-blocks-text",
      sessionID: session.id,
      messageID: blocksMessageID,
      type: "text",
      text:
        blockParagraphs.join("\n\n") +
        "\n\n| name | value |\n|---|---|\n" +
        tableRows.join("\n") +
        "\n\n" +
        listItems.join("\n") +
        "\n",
    }

    messagesBySession.set(session.id, [
      { info: blocksInfo, parts: [blocksTextPart] },
      { info, parts: [toolPart, textPart] },
      { info: largeInfo, parts: [largeTextPart] },
    ])
  }

  if (seedMath) {
    const now = Date.now()
    const session: StoredSession = {
      id: "seed-math",
      slug: "seed-math",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      title: "Math Rendering Session",
      version: "0.0.0-mock",
      time: { created: now - 30_000, updated: now - 20_000 },
    }
    sessions.set(session.id, session)
    const fractions = Array.from({ length: 20 }, (_, i) => `$\\frac{a_{${i}}}{b_{${i}}}$`).join(" ")
    const text = [
      "MATH361_START Bayes rule in display form:",
      "",
      "\\[",
      "P(A|B) = \\frac{P(B|A) P(A)}{P(B)}",
      "\\]",
      "",
      "An integral between dollar pairs:",
      "",
      "$$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$",
      "",
      "Inline math \\(x^2 + y^2 = z^2\\) and $E = mc^2$ sit inside this sentence so wrapping and baseline alignment are visible on a narrow screen with enough words to wrap across several lines of the bubble.",
      "",
      "| quantity | value |",
      "|---|---|",
      "| energy | $E = mc^2$ |",
      "| area | $\\pi r^2$ |",
      "",
      "- list item with $\\alpha + \\beta$ inside",
      "- display alone in an item:",
      "",
      "  $$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$$",
      "",
      "Twenty fractions in one paragraph: " + fractions,
      "",
      "A wide matrix that must scroll horizontally:",
      "",
      "$$\\begin{pmatrix} a_{11} & a_{12} & a_{13} & a_{14} & a_{15} & a_{16} \\\\ a_{21} & a_{22} & a_{23} & a_{24} & a_{25} & a_{26} \\end{pmatrix}$$",
      "",
      "An invalid formula falls back to source:",
      "",
      "$$\\frac{1}{$$",
      "",
      "Prices stay literal: it costs $5 and $10, and $HOME is a shell variable.",
      "",
      "```math",
      "\\sqrt{a^2 + b^2}",
      "```",
      "",
      "MATH361_END",
    ].join("\n")
    messagesBySession.set(session.id, [
      {
        info: {
          id: "seed-math-msg",
          sessionID: session.id,
          role: "assistant",
          time: { created: now - 25_000, completed: now - 20_000 },
          modelID: "mock-model",
          providerID: "mock",
        },
        parts: [{ id: "seed-math-text", sessionID: session.id, messageID: "seed-math-msg", type: "text", text }],
      },
    ])
  }


  if (seedUltra) {
    const now = Date.now()
    const tools = ["read", "edit", "bash"]
    const stepMsg = (
      sid: string,
      i: number,
      start: number,
      opts: { running?: boolean; error?: boolean; title?: string } = {},
    ): StoredMessage => {
      const messageID = `${sid}-step-${i}`
      const tool = tools[(i - 1) % tools.length]
      const parts: StoredPart[] = []
      if (i % 3 === 0 && !opts.error) {
        parts.push({
          id: `${messageID}-reasoning`,
          sessionID: sid,
          messageID,
          type: "reasoning",
          text: `Ultra reasoning for step ${i}.`,
          time: { start, end: start + 400 },
        })
      }
      parts.push({
        id: `${messageID}-tool`,
        sessionID: sid,
        messageID,
        type: "tool",
        tool,
        callID: `${messageID}-call`,
        state: opts.error
          ? {
              status: "error",
              title: opts.title || "Ultra failing step",
              input: {},
              error: { message: "ULTRA360_ERROR boom exit code 3" },
              time: { start, end: start + 900 },
            }
          : opts.running
            ? {
                status: "running",
                title: opts.title || "Ultra live running tool",
                input: {},
                time: { start },
              }
            : {
                status: "completed",
                title: opts.title || `Ultra step ${i} ${tool}`,
                input: {},
                output: "ok",
                time: { start: start + 400, end: start + 1500 },
              },
      })
      return {
        info: {
          id: messageID,
          sessionID: sid,
          role: "assistant",
          time: opts.running ? { created: start } : { created: start, completed: start + 1600 },
          modelID: "mock-model",
          providerID: "mock",
          cost: 0.001,
        },
        parts,
      }
    }
    const textMsg = (sid: string, id: string, role: "user" | "assistant", text: string, at: number): StoredMessage => ({
      info: {
        id,
        sessionID: sid,
        role,
        time: role === "assistant" ? { created: at, completed: at + 1000 } : { created: at },
        ...(role === "assistant" ? { modelID: "mock-model", providerID: "mock", cost: 0.002 } : {}),
      },
      parts: [{ id: `${id}-text`, sessionID: sid, messageID: id, type: "text", text }],
    })
    const addSession = (id: string, title: string, updatedAgo: number, msgs: StoredMessage[]) => {
      sessions.set(id, {
        id,
        slug: id,
        projectID: "mock-project",
        directory: DEFAULT_DIRECTORY,
        title,
        version: "0.0.0-mock",
        time: { created: now - 300_000, updated: now - updatedAgo },
      })
      messagesBySession.set(id, msgs)
    }
    // Completed: user + 21 empty steps (41s span) + final answer.
    const base = now - 180_000
    addSession("seed-ultra", "Ultra Completed Session", 10_000, [
      textMsg("seed-ultra", "seed-ultra-user", "user", "ULTRA360_USER please do the long task", base - 5_000),
      ...Array.from({ length: 21 }, (_, k) => stepMsg("seed-ultra", k + 1, base + k * 2_000)),
      textMsg("seed-ultra", "seed-ultra-final", "assistant", "ULTRA360_FINAL all done, here is the answer.", base + 45_000),
    ])
    // Live: user + 22 steps, last tool still running, no final answer.
    const liveBase = now - 120_000
    addSession("seed-ultra-live", "Ultra Live Session", 5_000, [
      textMsg("seed-ultra-live", "seed-ultra-live-user", "user", "ULTRA360_LIVE_USER start the long task", liveBase - 5_000),
      ...Array.from({ length: 22 }, (_, k) =>
        stepMsg("seed-ultra-live", k + 1, k === 21 ? now - 5_000 : liveBase + k * 2_000, { running: k === 21 }),
      ),
    ])
    // Error split: 3 steps + failed tool + 3 steps + final.
    const errBase = now - 90_000
    addSession("seed-ultra-error", "Ultra Error Session", 20_000, [
      textMsg("seed-ultra-error", "seed-ultra-error-user", "user", "ULTRA360_ERROR_USER try it", errBase - 5_000),
      stepMsg("seed-ultra-error", 1, errBase),
      stepMsg("seed-ultra-error", 2, errBase + 2_000),
      stepMsg("seed-ultra-error", 3, errBase + 4_000),
      stepMsg("seed-ultra-error", 4, errBase + 6_000, { error: true }),
      stepMsg("seed-ultra-error", 5, errBase + 8_000),
      stepMsg("seed-ultra-error", 6, errBase + 10_000),
      stepMsg("seed-ultra-error", 7, errBase + 12_000),
      textMsg("seed-ultra-error", "seed-ultra-error-final", "assistant", "ULTRA360_ERROR_FINAL recovered.", errBase + 15_000),
    ])
  }

  if (seedSessions) {
    const now = Date.now()
    const seedDefault: StoredSession = {
      id: "seed-default",
      slug: "seed-def",
      projectID: "mock-project",
      directory: "/mock/project",
      title: "Default Project Session",
      version: "0.0.0-mock",
      time: { created: now - 120_000, updated: now - 120_000 },
    }
    const seedOther: StoredSession = {
      id: "seed-other",
      slug: "seed-oth",
      projectID: "mock-project-other",
      directory: "/mock/project/other-dir",
      title: "Cross-Project Session",
      version: "0.0.0-mock",
      time: { created: now - 60_000, updated: now - 60_000 },
    }
    sessions.set(seedDefault.id, seedDefault)
    messagesBySession.set(seedDefault.id, [])
    sessions.set(seedOther.id, seedOther)
    messagesBySession.set(seedOther.id, [])
  }

  if (seedSubagents) {
    const now = Date.now()
    const seedParent: StoredSession = {
      id: SEED_PARENT_SESSION_ID,
      slug: "seed-parent",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      title: SEED_PARENT_TITLE,
      version: "0.0.0-mock",
      time: { created: now - 120_000, updated: now - 60_000 },
    }
    const seedChildDone: StoredSession = {
      id: SEED_CHILD_DONE_ID,
      slug: "seed-child-done",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      parentID: SEED_PARENT_SESSION_ID,
      title: SEED_CHILD_DONE_TITLE,
      version: "0.0.0-mock",
      agent: "explore",
      model: { providerID: "opencode", modelID: "deepseek-v4-flash-free" },
      time: { created: now - 60_000, updated: now - 30_000, idle: now - 30_000 },
    }
    const seedChildIdle: StoredSession = {
      id: SEED_CHILD_IDLE_ID,
      slug: "seed-child-idle",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      parentID: SEED_PARENT_SESSION_ID,
      title: SEED_CHILD_IDLE_TITLE,
      version: "0.0.0-mock",
      time: { created: now - 60_000, updated: now - 45_000 },
    }
    sessions.set(seedParent.id, seedParent)
    messagesBySession.set(seedParent.id, [])
    sessions.set(seedChildDone.id, seedChildDone)
    messagesBySession.set(seedChildDone.id, [])
    sessions.set(seedChildIdle.id, seedChildIdle)
    messagesBySession.set(seedChildIdle.id, [])
  }

  if (seedHeaderRace) {
    const now = Date.now()
    const raceSeed = (
      id: string,
      directory: string,
      title: string,
      costs: number[],
      updatedAgoMs: number,
    ) => {
      sessions.set(id, {
        id,
        slug: id,
        projectID: "mock-project",
        directory,
        title,
        version: "0.0.0-mock",
        time: { created: now - 300_000, updated: now - updatedAgoMs },
      })
      messagesBySession.set(
        id,
        costs.map((cost, i) => ({
          info: {
            id: `${id}-msg-${i}`,
            sessionID: id,
            role: "assistant" as const,
            time: { created: now - 200_000 + i * 10_000, completed: now - 190_000 + i * 10_000 },
            modelID: "mock-model",
            providerID: "mock",
            cost,
          },
          parts: [
            {
              id: `${id}-part-${i}`,
              sessionID: id,
              messageID: `${id}-msg-${i}`,
              type: "text" as const,
              text: `Seeded priced reply ${i} for ${id}.`,
            },
          ],
        })),
      )
    }
    raceSeed(
      "race-a",
      "/mock/project",
      "Race Alpha — a deliberately long session title for header pressure",
      [0.0143, 0.02],
      30_000,
    )
    raceSeed(
      "race-b",
      "/mock/project/other-dir",
      "Race Bravo — another long cross-directory title for the header",
      [0.5, 0.25, 0.1],
      20_000,
    )
    raceSeed(
      "race-c",
      "/mock/project",
      "Race Charlie — streaming target with a long title as well",
      [0.0143],
      10_000,
    )
    // Long-transcript session for the #357 clipping-reparent leg
    // (OPENCODE-MOBILE-7): 240 tall messages, so the newest 25-message
    // page already exceeds the transcript window (windowSize 7) and
    // flinging pages older history in during entry/back cycles — the
    // cell churn + transition-retention window the crash fired in.
    sessions.set("race-long", {
      id: "race-long",
      slug: "race-long",
      projectID: "mock-project",
      directory: "/mock/project",
      title: "Race Long — long transcript for clipping churn",
      version: "0.0.0-mock",
      time: { created: now - 300_000, updated: now - 40_000 },
    })
    messagesBySession.set(
      "race-long",
      Array.from({ length: 240 }, (_, i) => ({
        info: {
          id: `race-long-msg-${i}`,
          sessionID: "race-long",
          role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
          time: { created: now - 240_000 + i * 1_000, ...(i % 2 === 1 ? { completed: now - 239_500 + i * 1_000 } : {}) },
          ...(i % 2 === 1 ? { modelID: "mock-model", providerID: "mock", cost: 0.001 } : {}),
        },
        parts: [
          {
            id: `race-long-part-${i}`,
            sessionID: "race-long",
            messageID: `race-long-msg-${i}`,
            type: "text" as const,
            text: `Race long message ${i}. ${"Filler line to make this cell tall enough to churn the mounted window. ".repeat(6)}`,
          },
        ],
      })),
    )
  }

  if (seedLongHistory) {
    const now = Date.now()
    const session: StoredSession = {
      id: "seed-long-history",
      slug: "seed-long-history",
      projectID: "mock-project",
      directory: DEFAULT_DIRECTORY,
      title: "Long History Session",
      version: "0.0.0-mock",
      time: { created: now - 1_200_000, updated: now - 10_000 },
    }
    sessions.set(session.id, session)
    messagesBySession.set(
      session.id,
      Array.from({ length: 120 }, (_, i) => ({
        info: {
          id: `seed-long-msg-${i}`,
          sessionID: session.id,
          role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
          time: { created: now - 1_200_000 + i * 10_000, ...(i % 2 === 1 ? { completed: now - 1_200_000 + i * 10_000 + 5_000 } : {}) },
          ...(i % 2 === 1 ? { modelID: "mock-model", providerID: "mock", cost: 0.001 } : {}),
        },
        parts: [
          {
            id: `seed-long-part-${i}`,
            sessionID: session.id,
            messageID: `seed-long-msg-${i}`,
            type: "text" as const,
            text: `Seeded long-history message ${i}.`,
          },
        ],
      })),
    )
  }

  // #325 header-race mode only: stretch session/message fetches so header
  // dep steps (title, directory badge, cost) resolve during the native
  // push transition. All other modes keep instant replies.
  const raceDelay = (fn: () => void) => {
    if (seedHeaderRace) setTimeout(fn, 400)
    else fn()
  }

  function broadcast(type: string, properties: Record<string, unknown>) {
    const line = `data: ${JSON.stringify({ type, properties })}\n\n`
    console.log(`[mock-opencode-server] broadcast type=${type} clients=${sseClients.size}`)
    for (const res of sseClients) {
      try {
        res.write(line)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  // v2-shaped broadcast ({type, data}) for /api/event subscribers.
  function broadcastV2(type: string, data: Record<string, unknown>) {
    const line = `data: ${JSON.stringify({ type, data })}\n\n`
    console.log(`[mock-opencode-server] broadcast v2 type=${type} clients=${sseV2Clients.size}`)
    for (const res of sseV2Clients) {
      try {
        res.write(line)
      } catch {
        sseV2Clients.delete(res)
      }
    }
  }

  // Shared SSE subscribe plumbing for the v1 (/global/event) and v2
  // (/api/event) streams: same headers, same 2s heartbeat comment frames,
  // different first frame and client set.
  function openSse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    clients: Set<http.ServerResponse>,
    firstFrame: string,
    label: string,
  ) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    })
    res.write(firstFrame)
    clients.add(res)
    console.log(`[mock-opencode-server] SSE connect (${label}), clients=${clients.size}`)

    // Periodic heartbeat comment. If the client never sees even this, the
    // silence is a transport problem (expo/fetch not streaming), not a
    // broadcast bug — attributes issue #90 mode B.
    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n")
      } catch {
        clearInterval(heartbeat)
      }
    }, 2000)

    req.on("close", () => {
      clearInterval(heartbeat)
      clients.delete(res)
      console.log(`[mock-opencode-server] SSE disconnect (${label}), clients=${clients.size}`)
    })
  }

  function json(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>) {
    const data = JSON.stringify(body)
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(data),
      ...(headers || {}),
    })
    res.end(data)
  }

  // Bounded message paging (#331): position cursors on (time.created, id),
  // strictly-older, matching upstream opencode >= 1.2.27 semantics.
  type MessageKey = [number, string]
  const keyOf = (m: StoredMessage): MessageKey => [m.info.time.created, m.info.id]
  const keyLess = (a: MessageKey, b: MessageKey) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
  const encodeCursor = (key: MessageKey) => Buffer.from(JSON.stringify(key), "utf8").toString("base64url")
  const decodeCursor = (raw: string): MessageKey | null => {
    try {
      const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown
      if (Array.isArray(parsed) && typeof parsed[0] === "number" && typeof parsed[1] === "string") {
        return [parsed[0], parsed[1]]
      }
    } catch {
      // malformed cursor — treated as no cursor by callers
    }
    return null
  }
  const sortedMessages = (sid: string): StoredMessage[] =>
    (messagesBySession.get(sid) || []).slice().sort((a, b) => {
      const ka = keyOf(a)
      const kb = keyOf(b)
      return keyLess(ka, kb) ? -1 : keyLess(kb, ka) ? 1 : 0
    })

  // v2 timeline rows derived from the stored v1-shaped messages. Marker
  // rows pass through unfiltered (the client drops them after paging);
  // the long-history seed interleaves one "idle" marker per message so
  // raw pages yield fewer chat messages than rows (design B4).
  interface V2Row {
    id: string
    sessionID: string
    type: string
    time: { created: number; completed?: number }
    text?: string
    content?: Array<{ type: string; text?: string }>
    cost?: number
  }
  const v2Timeline = (sid: string): V2Row[] => {
    const rows: V2Row[] = []
    for (const m of sortedMessages(sid)) {
      const text = m.parts.filter((part) => part.type === "text").map((part) => part.text || "").join("\n")
      if (m.info.role === "user") {
        rows.push({ id: m.info.id, sessionID: sid, type: "user", time: { created: m.info.time.created }, text })
      } else {
        rows.push({
          id: m.info.id,
          sessionID: sid,
          type: "assistant",
          time: { created: m.info.time.created, completed: m.info.time.completed },
          content: text ? [{ type: "text", text }] : [],
          cost: m.info.cost,
        })
      }
      if (seedLongHistory && sid === "seed-long-history") {
        rows.push({ id: `seed-long-marker-${m.info.id}`, sessionID: sid, type: "idle", time: { created: m.info.time.created } })
      }
    }
    return rows
  }

  function unauthorized(res: http.ServerResponse) {
    json(res, 401, {
      error: "Unauthorized",
      message: "mock-opencode-server: running in --fail-auth mode (simulates GitHub issue #76)",
    })
  }

  // Persist the user's message (parsed from the prompt_async body) and
  // broadcast it over SSE, mirroring the real server. This is what lets the
  // app replace its optimistic `temp-` user message with the real one instead
  // of losing it when the assistant's message.updated arrives.
  function storeUserMessage(sessionID: string, promptParts: Array<{ type?: string; text?: string }>) {
    const list = messagesBySession.get(sessionID)
    if (!list) return

    const now = Date.now()
    const messageID = randomUUID()
    const info: StoredMessageInfo = {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: now, completed: now },
    }
    const parts: StoredPart[] = promptParts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => ({
        id: randomUUID(),
        sessionID,
        messageID,
        type: "text",
        text: p.text,
      }))

    list.push({ info, parts })
    broadcast("message.updated", { info })
    for (const part of parts) {
      broadcast("message.part.updated", { part })
    }
  }

  function scheduleReply(sessionID: string) {
    const list = messagesBySession.get(sessionID)
    if (!list) return

    setTimeout(() => {
      broadcast("session.status", { sessionID, status: { type: "busy" } })
      broadcastV2("session.execution.started", { sessionID })

      const now = Date.now()
      const messageID = randomUUID()
      const info: StoredMessageInfo = {
        id: messageID,
        sessionID,
        role: "assistant",
        time: { created: now },
        modelID: "mock-model",
        providerID: "mock",
        cost: 0.0143,
      }
      broadcast("message.updated", { info })

      const part: StoredPart = {
        id: randomUUID(),
        sessionID,
        messageID,
        type: "text",
        text: replyText,
      }
      broadcast("message.part.updated", { part })

      list.push({ info: { ...info, time: { created: now, completed: Date.now() } }, parts: [part] })

      broadcast("session.status", { sessionID, status: { type: "idle" } })
      broadcastV2("session.execution.succeeded", { sessionID })
    }, replyDelayMs)
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${port}`)
    const path = url.pathname
    const method = req.method || "GET"

    // Per-request logging: proves whether the request ever reached the mock
    // at all (attributes transport vs. app-side rendering for issue #90).
    res.on("finish", () => {
      console.log(`[mock-opencode-server] ${method} ${path} -> ${res.statusCode}`)
    })

    if (failAuth) {
      unauthorized(res)
      return
    }

    if (method === "GET" && path === "/global/health") {
      return json(res, 200, { healthy: true, version: "0.0.0-mock" })
    }

    if (method === "GET" && path === "/project/current") {
      return json(res, 200, {
        id: "mock-project",
        name: "mock-project",
        path: { cwd: "/mock/project", root: "/mock/project", absolute: "/mock/project" },
      })
    }
    if (method === "GET" && path === "/project") {
      return json(res, 200, FAKE_SERVER_PROJECTS)
    }
    if (method === "GET" && path === "/path") {
      return json(res, 200, {
        home: "/mock/home",
        state: "/mock/home/.local/state/opencode",
        config: "/mock/home/.config/opencode",
        worktree: "/mock/project",
        directory: "/mock/project",
      })
    }

    if (method === "GET" && path === "/agent") {
      return json(res, 200, [{ name: "build", mode: "primary", options: {} }])
    }
    if (method === "GET" && path === "/command") {
      return json(res, 200, [])
    }
    if (method === "GET" && path === "/provider") {
      return json(res, 200, {
        all: [
          {
            id: "mock",
            name: "Mock Provider",
            models: {
              "mock-model": {
                id: "mock-model",
                name: "Mock Model",
                attachment: false,
                reasoning: false,
                tool_call: false,
                limit: { context: 8000, output: 2000 },
                status: "active",
                // Reasoning-effort variants for VariantPicker
                // (src/components/chat/VariantPicker.tsx reads Object.keys(variants)).
                variants: {
                  low: { reasoningEffort: "low" },
                  medium: { reasoningEffort: "medium" },
                  high: { reasoningEffort: "high" },
                },
              },
            },
          },
        ],
        default: { mock: "mock-model" },
        connected: ["mock"],
      })
    }

    // Server-side filesystem browsing for DirectoryBrowserSheet. The client
    // always requests path="." (see src/lib/sdk.ts file.list) and scopes to a
    // directory via the x-opencode-directory header (src/lib/headers.ts).
    if (method === "GET" && path === "/file") {
      const dir = requestDirectory(req)
      return json(res, 200, FAKE_FILE_TREE[dir] || [])
    }
    if (method === "GET" && path === "/permission") {
      return json(res, 200, [])
    }
    if (method === "GET" && path === "/question") {
      return json(res, 200, [])
    }

    // SSE event stream — kept open for the lifetime of the connection.
    if (method === "GET" && path === "/global/event") {
      openSse(req, res, sseClients, ": connected\n\n", "v1")
      return
    }

    // v2 SSE event stream (src/lib/sdk.ts createV2Client global.events).
    // Same transport, v2-shaped frames: server.connected on subscribe, then
    // session.execution.* lifecycle frames (see broadcastV2).
    if (method === "GET" && path === "/api/event") {
      openSse(req, res, sseV2Clients, `data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`, "v2")
      return
    }

    if (method === "POST" && path === "/session") {
      const id = randomUUID()
      const now = Date.now()
      // Directory-scoped clients (connections store clientForDirectory()) send
      // the target directory via this header — used by the "create session in
      // a browsed/picked folder" flow (DirectoryBrowserSheet -> onCreateInDirectory).
      const directory = requestDirectory(req)
      const session: StoredSession = {
        id,
        slug: id.slice(0, 8),
        projectID: "mock-project",
        directory,
        title: "Mock Session",
        version: "0.0.0-mock",
        time: { created: now, updated: now },
      }
      sessions.set(id, session)
      messagesBySession.set(id, [])
      return json(res, 200, session)
    }
    // Global "all sessions across every directory" list, mirroring the real
    // opencode server's GET /experimental/session. This is the endpoint the
    // client now PREFERS (src/lib/sdk.ts session.list -> loadSessionList): on a
    // real server a directory-less GET /session is directory-scoped and returns
    // [] when the active dir has no sessions, so the Recent Sessions list was
    // empty until the user picked a folder. /experimental/session always
    // returns every session, ignoring the x-opencode-directory header.
    if (method === "GET" && path === "/experimental/session") {
      return json(res, 200, Array.from(sessions.values()))
    }
    if (method === "GET" && path === "/session") {
      // Directory-less "all sessions across all projects" list: the app's
      // loadSessions() (src/stores/sessions.ts) uses clientForDirectory(undefined)
      // — no x-opencode-directory header — and passes ?roots=true (src/lib/sdk.ts
      // session.list). Only that combination returns sessions from every
      // directory; otherwise the list is scoped to the request's directory, so
      // directory-scoped and directory-less clients are actually distinguishable.
      // NOTE: this legacy path remains the 404-fallback for older servers that
      // predate /experimental/session.
      if (url.searchParams.get("roots") === "true") {
        return json(res, 200, Array.from(sessions.values()))
      }
      const dir = requestDirectory(req)
      return json(
        res,
        200,
        Array.from(sessions.values()).filter((s) => s.directory === dir),
      )
    }

    // Single-session fetch (src/lib/sdk.ts session.get -> src/stores/sessions.ts
    // selectSession), used whenever a session from the all-sessions list (which
    // may belong to any directory) is opened — including sessions the client
    // never created itself (e.g. the seeded ones below).
    //
    // Directory ownership is ENFORCED, mirroring the real server's per-directory
    // workspace scoping: a session is only visible to a request scoped to the
    // session's own directory. This is what makes all-sessions.yaml real
    // regression coverage for #46/#48 — if the app stopped threading the
    // session's directory into clientFor()/clientForDirectory(), the request
    // would carry the wrong (or no) x-opencode-directory header and get a 404
    // here, and the flow's session-screen assertions would fail.
    const sessionGetMatch = path.match(/^\/session\/([^/]+)$/)
    if (method === "GET" && sessionGetMatch) {
      const sid = sessionGetMatch[1]
      const session = sessions.get(sid)
      if (!session || session.directory !== requestDirectory(req)) {
        return json(res, 404, { error: `unknown session ${sid}` })
      }
      return raceDelay(() => json(res, 200, session))
    }

    // Rename a session (src/lib/sdk-v1.ts session.update -> PATCH
    // /session/:id { title }, the call the sessions list's long-press
    // Rename menu makes — see app/(tabs)/index.tsx submitRename, #295).
    // Same per-directory enforcement as GET /session/:id above. The title
    // is the only field the client sends; time.updated is left alone so
    // the seeded list order (most-recent-first) is unaffected.
    const sessionPatchMatch = path.match(/^\/session\/([^/]+)$/)
    if (method === "PATCH" && sessionPatchMatch) {
      const sid = sessionPatchMatch[1]
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        const session = sessions.get(sid)
        if (!session || session.directory !== requestDirectory(req)) {
          return json(res, 404, { error: `unknown session ${sid}` })
        }
        let title: unknown
        try {
          title = (JSON.parse(body || "{}") as { title?: unknown }).title
        } catch {
          // malformed body — fall through with no title change
        }
        if (typeof title === "string" && title.trim()) session.title = title.trim()
        return json(res, 200, session)
      })
      return
    }

    const sessionMessageMatch = path.match(/^\/session\/([^/]+)\/message$/)
    if (method === "GET" && sessionMessageMatch) {
      const sid = sessionMessageMatch[1]
      const session = sessions.get(sid)
      // Same per-directory enforcement as GET /session/:id above.
      if (!session || session.directory !== requestDirectory(req)) {
        return json(res, 404, { error: `unknown session ${sid}` })
      }
      return raceDelay(() => {
        const all = sortedMessages(sid)
        const limitParam = url.searchParams.get("limit")
        const beforeParam = url.searchParams.get("before")
        // Mock-only default: no limit = whole history, preserving the
        // behavior other flows/tests were written against. The app
        // itself always sends a bounded limit (#331).
        if (limitParam === null && beforeParam === null) return json(res, 200, all)
        const limit = limitParam === null ? all.length : Number.parseInt(limitParam, 10)
        if (!Number.isFinite(limit) || limit <= 0) return json(res, 200, all)
        const beforeKey = beforeParam ? decodeCursor(beforeParam) : null
        const candidates = beforeKey ? all.filter((m) => keyLess(keyOf(m), beforeKey)) : all
        // limit+1 exhaustion probe: one extra candidate proves a next page.
        const hasMore = candidates.length > limit
        const page = candidates.slice(-limit)
        const headers: Record<string, string> = {}
        if (hasMore && page.length > 0) headers["X-Next-Cursor"] = encodeCursor(keyOf(page[0]))
        return json(res, 200, page, headers)
      })
    }

    // v2 message route (#331): {data, cursor:{next}} envelope, newest
    // first. order+cursor together is a 400 (upstream rejects it). A
    // non-empty page always carries a next cursor; exhaustion is an
    // empty page with next=null. The cursor encodes the last raw row id.
    const v2MessageMatch = path.match(/^\/api\/session\/([^/]+)\/message$/)
    if (method === "GET" && v2MessageMatch) {
      const sid = v2MessageMatch[1]
      const session = sessions.get(sid)
      if (!session || session.directory !== requestDirectory(req)) {
        return json(res, 404, { error: `unknown session ${sid}` })
      }
      const order = url.searchParams.get("order")
      const cursorParam = url.searchParams.get("cursor")
      if (order && cursorParam) {
        return json(res, 400, { error: "order and cursor cannot be combined" })
      }
      const limitParam = url.searchParams.get("limit")
      const parsedLimit = limitParam === null ? 50 : Number.parseInt(limitParam, 10)
      const rawLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50
      const timeline = v2Timeline(sid) // oldest-first
      let end = timeline.length
      if (cursorParam) {
        const idx = timeline.findIndex((row) => row.id === cursorParam)
        // Deleted/unknown anchor: upstream answers an empty page.
        if (idx === -1) return json(res, 200, { data: [], cursor: { next: null } })
        end = idx
      }
      const start = Math.max(0, end - rawLimit)
      const pageRows = timeline.slice(start, end).reverse() // newest-first
      if (pageRows.length === 0) return json(res, 200, { data: [], cursor: { next: null } })
      return json(res, 200, { data: pageRows, cursor: { next: pageRows[pageRows.length - 1].id } })
    }

    const promptMatch = path.match(/^\/session\/([^/]+)\/prompt_async$/)
    if (method === "POST" && promptMatch) {
      const sid = promptMatch[1]
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        if (!sessions.has(sid)) {
          return json(res, 404, { error: `unknown session ${sid}` })
        }
        let promptParts: Array<{ type?: string; text?: string }> = []
        try {
          const parsed = JSON.parse(body || "{}")
          if (Array.isArray(parsed.parts)) promptParts = parsed.parts
        } catch {
          // malformed body — still ack like a fire-and-forget endpoint would
        }
        json(res, 200, { ok: true })
        storeUserMessage(sid, promptParts)
        scheduleReply(sid)
      })
      return
    }

    const abortMatch = path.match(/^\/session\/([^/]+)\/abort$/)
    if (method === "POST" && abortMatch) {
      return json(res, 200, true)
    }

    json(res, 404, { error: `mock-opencode-server: no handler for ${method} ${path}` })
  })

  return {
    server,
    url: `http://localhost:${port}`,
    listen(): Promise<void> {
      return new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve()))
    },
    close(): Promise<void> {
      for (const res of [...sseClients, ...sseV2Clients]) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      sseV2Clients.clear()
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

function parseArgs(argv: string[]): { port: number; failAuth: boolean; seedSessions: boolean; seedDiff: boolean; seedSubagents: boolean; seedHeaderRace: boolean; seedLongHistory: boolean; seedMath: boolean } {
  const opts = { port: 4096, failAuth: false, seedSessions: false, seedDiff: false, seedSubagents: false, seedHeaderRace: false, seedLongHistory: false, seedMath: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port") opts.port = Number(argv[++i])
    else if (argv[i] === "--fail-auth") opts.failAuth = true
    else if (argv[i] === "--seed-sessions") opts.seedSessions = true
    else if (argv[i] === "--seed-diff") opts.seedDiff = true
    else if (argv[i] === "--seed-subagents") opts.seedSubagents = true
    else if (argv[i] === "--seed-header-race") opts.seedHeaderRace = true
    else if (argv[i] === "--seed-long-history") opts.seedLongHistory = true
    else if (argv[i] === "--seed-math") opts.seedMath = true
    else if (argv[i] === "--seed-ultra") opts.seedUltra = true
  }
  return opts
}

const invokedDirectly =
  typeof process !== "undefined" && process.argv[1] && import.meta.url === `file://${process.argv[1]}`

if (invokedDirectly) {
  const opts = parseArgs(process.argv.slice(2))
  const mock = createMockOpencodeServer(opts)
  mock.listen().then(() => {
    console.log(
      `[mock-opencode-server] listening on ${mock.url} (failAuth=${opts.failAuth}, seedSessions=${opts.seedSessions}, seedDiff=${opts.seedDiff}, seedSubagents=${opts.seedSubagents})`,
    )
  })
  const shutdown = () => {
    mock.close().then(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
