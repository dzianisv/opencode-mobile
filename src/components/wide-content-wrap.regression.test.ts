import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// GitHub issue #21 ("QA: verify DiffView + CodeBlock horizontal-scroll on-device
// with a populated diff") was about wide lines being TRUNCATED. The original fix
// was a horizontal ScrollView, which on a phone became a gesture fight against the
// vertical message list (see src/lib/scroll-config.ts); both components now wrap
// wide lines instead. What has to stay true is the original requirement plus the
// copy guarantee:
//   (a) no numberOfLines / ellipsizeMode truncation in either component
//   (b) no horizontal scroll container reintroduced — that is the gesture bug
//   (c) CodeBlock copies the raw `code`, never the wrapped rendering
//   (d) since issue #335: the initial measure is bounded (line window +
//       per-line chunking) with an expand affordance rendering every line —
//       #21 read as "no permanent truncation", not "mount everything"
//
// This repo's runtime is React Native, so these components can't be rendered with
// node:test (no react-test-renderer / RN jest preset — package.json's "test" script
// only globs plain .test.ts files). Instead of skipping component-level coverage,
// this test reads the actual .tsx source and asserts on the markers that would
// prove a regression.

const here = path.dirname(fileURLToPath(import.meta.url))
const readComponent = (rel: string) => readFileSync(path.join(here, rel), "utf8")

const WIDE_COMPONENTS = ["chat/DiffView.tsx", "markdown/CodeBlock.tsx"]

// The rationale lives in comments, so comments must not be mistaken for code:
// "numberOfLines", "horizontal" and "selectable" all appear in prose here.
function codeOnly(src: string) {
  return src
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
}

test("wide content is never truncated", () => {
  for (const rel of WIDE_COMPONENTS) {
    const code = codeOnly(readComponent(rel))
    assert.doesNotMatch(code, /numberOfLines/, `${rel} must not truncate wide lines (issue #21)`)
    assert.doesNotMatch(code, /ellipsizeMode/, `${rel} must not ellipsize wide lines (issue #21)`)
  }
})

test("wide content wraps instead of scrolling sideways", () => {
  for (const rel of WIDE_COMPONENTS) {
    const code = codeOnly(readComponent(rel))
    assert.doesNotMatch(code, /ScrollView/, `${rel} must wrap wide lines, not scroll them sideways`)
    assert.doesNotMatch(code, /horizontal/, `${rel} must not reintroduce a horizontal scroll container`)
  }
})

test("initial render is bounded and expand renders every logical line (issue #21 as no permanent truncation)", () => {
  // Issue #335 bounds the initial measure: CodeBlock mounts at most
  // MAX_INITIAL_LINES lines and chunks long lines, DiffView chunks long
  // diff lines. Issue #21's guarantee survives as "no PERMANENT
  // truncation": the expand affordance must exist and render every line,
  // and chunking must be lossless split rendering (proven for chunkText in
  // src/lib/scroll-config.test.ts), never a silent drop. Composed
  // (#331 §3 + #345): the line window steps +400 lines per line-step
  // tap, rows mount in bounded windows inside it, and the label names
  // both the remaining rows and shown/total lines.
  const codeBlock = readComponent("markdown/CodeBlock.tsx")
  assert.ok(codeBlock.includes('code.split("\\n")'), "CodeBlock must still split code into logical lines")
  assert.ok(codeBlock.includes("useState(MAX_INITIAL_LINES)"), "CodeBlock initial window must use the shared line bound")
  assert.ok(codeBlock.includes("lines.slice(0, visibleLines)"), "CodeBlock must mount only the visible line window")
  assert.ok(codeBlock.includes("MAX_INITIAL_LINES"), "CodeBlock initial window must use the shared line bound")
  assert.ok(codeBlock.includes("rows.slice(0, MAX_INITIAL_LINES * windows)"), "CodeBlock must mount only bounded row windows")
  assert.ok(codeBlock.includes('testID="code-block-expand"'), "CodeBlock must offer an expand affordance past the initial window")
  assert.ok(codeBlock.includes("(${shown.length}/${lines.length})"), "expand affordance must name shown vs full line count")
  assert.ok(codeBlock.includes("const LINE_STEP = 400"), "expand step must be the #331 400-line step")
  assert.ok(codeBlock.includes("setVisibleLines((n) => n + LINE_STEP)"), "expand must step the window until every line renders")
  assert.ok(codeBlock.includes("Show more (${remaining} more)"), "expand affordance must name the remaining row count")
  // Issue #345 supersedes the #335 "expand mounts every line" contract:
  // mounting the whole rest in one batch is the -17 mount/detach cost.
  // Each tap mounts one more bounded window; repeated taps still reach
  // every line, so #21's no-permanent-truncation guarantee holds.
  assert.ok(codeBlock.includes("setWindows((w) => w + 1)"), "expand must mount one bounded window per tap (#345)")
  assert.ok(codeBlock.includes("chunkText(line)"), "CodeBlock must chunk lines longer than the per-Text cap")
  assert.ok(codeBlock.includes('chunk.length > 0 ? chunk : " "'), "CodeBlock must keep blank lines visible")

  const diffView = readComponent("chat/DiffView.tsx")
  assert.ok(diffView.includes("chunkText(line.text)"), "DiffView must chunk diff lines longer than the per-Text cap")
  assert.ok(diffView.includes('chunk.length > 0 ? chunk : " "'), "DiffView must keep blank diff lines visible")
  assert.ok(diffView.includes("chunkIdx === 0"), "DiffView must keep the +/- prefix on the first chunk row only")
  const textStyle = diffView.slice(diffView.indexOf("  text: {"))
  assert.ok(textStyle.slice(0, 240).includes("flex: 1"), "DiffView text must be flex:1 so the fold happens inside the row")
})

test("chat text surfaces route server strings through the shared bound (issue #335)", () => {
  // The ANR invariant is app-wide, not just wide content: every surface
  // that renders server/model/tool strings must import the bound helper.
  // Source markers are the proof available without an RN renderer; the
  // rendered-tree proof for markdown lives in
  // markdown/markdown-links.regression.test.ts.
  const surfaces: Array<[string, string[]]> = [
    ["markdown/Markdown.tsx", ["chunkText", "MAX_TEXT_CHARS", "escape(", "html("]],
    ["markdown/LinkifiedText.tsx", ["chunkText", "MAX_TEXT_CHARS"]],
    // ReasoningBlock composes #331's 32 Ki reveal window with #335
    // chunking inside it (bounded Texts, stepped reveal).
    ["chat/ReasoningBlock.tsx", ["chunkText(shown)", "const STEP = 32 * 1024", "reasoning-show-more"]],
    ["chat/MessageTextSheet.tsx", ["chunkText", "MAX_INITIAL_CHUNKS", 'testID="text-sheet-show-more"', "Clipboard.setStringAsync(text)"]],
    ["chat/ToolCallCard.tsx", ["boundForDisplay", "chunkText", "MAX_INITIAL_CHUNKS"]],
    ["chat/MessageBubble.tsx", ["chunkText(message.error.message)", "boundForDisplay"]],
    ["chat/QuestionPrompt.tsx", ["chunkText(q.question)", "boundForDisplay"]],
    ["chat/PermissionPrompt.tsx", ["chunkText("]],
    ["chat/StatusIndicator.tsx", ["boundForDisplay(label"]],
    ["chat/DirectoryBrowserSheet.tsx", ["chunkText(error)", "boundForDisplay"]],
  ]
  for (const [rel, markers] of surfaces) {
    const src = readComponent(rel)
    assert.ok(src.includes('from "../../lib/text-bounds"'), `${rel} must import the shared text bound`)
    for (const marker of markers) {
      assert.ok(src.includes(marker), `${rel} must contain ${JSON.stringify(marker)}`)
    }
  }
  // Copy-all in the selection sheet copies the raw text exactly once,
  // never a chunked rendering.
  const sheet = readComponent("chat/MessageTextSheet.tsx")
  const writes = codeOnly(sheet).match(/setStringAsync\([^)]*\)/g) || []
  assert.deepEqual(writes, ["setStringAsync(text)"], "selection sheet Copy-all must hand the clipboard the untouched text")
})

test("copying a code block copies the raw string, not the wrapped rendering", () => {
  const src = readComponent("markdown/CodeBlock.tsx")
  // Byte-bound (#331 §3): an untruncated block copies the untouched code;
  // a truncated part's block appends the truncation marker line so a
  // copied prefix can never pass as the full code.
  assert.ok(
    src.includes("Clipboard.setStringAsync(copyMarker ? `${code}\\n${copyMarker}` : code)"),
    "Copy must hand the clipboard the untouched code, plus the truncation marker when truncated",
  )
  const code = codeOnly(src)
  const writes = code.match(/setStringAsync\(/g) || []
  assert.equal(writes.length, 1, "exactly one clipboard write, from the Copy button")
})

test("both components gate selection through the shared, unit-tested helper", () => {
  for (const rel of WIDE_COMPONENTS) {
    const src = readComponent(rel)
    assert.ok(src.includes("wideTextSelection(Platform.OS)"), rel)
    assert.ok(src.includes("selectable={sel.selectable}"), rel)
    const code = codeOnly(src).replaceAll("selectable={sel.selectable}", "").replaceAll("sel.selectable", "")
    assert.ok(!code.includes("selectable"), `${rel} must not enable selection outside wideTextSelection`)
  }
})
