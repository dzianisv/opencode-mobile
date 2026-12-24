import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import Module, { createRequire } from "node:module"
import ts from "typescript"
import { lexer } from "marked"

// Regression tests for issue #284: links in chat messages were not tappable
// on Android. A URL in backticks lexes as a codespan, rendered as an inert
// code box; plain-text and markdown links relied on the library default's
// selectable-Text onPress.
//
// These tests run the REAL rendering pipeline — the real marked lexer
// (gfm:true, as useMarkdown passes), the real react-native-marked Parser +
// base Renderer, and the REAL CustomRenderer loaded from Markdown.tsx —
// not a mirror of it. node --test cannot load .tsx, so Markdown.tsx (and
// the .ts/.tsx modules it imports) is transpiled on the fly with the
// TypeScript compiler and loaded through a Module._load patch. Only
// react-native / expo-clipboard / react-native-svg / @expo/vector-icons are
// stubbed, because there is no RN renderer here; the stubs record
// Linking.openURL calls instead of opening a browser.

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

const opened: string[] = []
const copied: string[] = []
const alerted: Array<{ title: string; message: string }> = []

function stubComponent(displayName: string) {
  function Component() {
    return null
  }
  Component.displayName = displayName
  return Component
}

const svgStub = new Proxy(
  {},
  {
    get: (_target, prop) => {
      if (typeof prop === "symbol") return undefined
      if (prop === "__esModule") return true
      return stubComponent(`Svg.${String(prop)}`)
    },
  },
)

const RN = {
  View: stubComponent("View"),
  Text: stubComponent("Text"),
  ScrollView: stubComponent("ScrollView"),
  TouchableOpacity: stubComponent("TouchableOpacity"),
  FlatList: stubComponent("FlatList"),
  Image: stubComponent("Image"),
  ImageBackground: stubComponent("ImageBackground"),
  ActivityIndicator: stubComponent("ActivityIndicator"),
  StyleSheet: {
    create: (o: unknown) => o,
    flatten: (a: unknown) => (Array.isArray(a) ? Object.assign({}, ...a.filter(Boolean)) : a),
  },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
  Platform: { OS: "android", select: (o: Record<string, unknown>) => o.android ?? o.default },
  useColorScheme: () => "light",
  Linking: {
    canOpenURL: async () => true,
    openURL: async (url: string) => {
      opened.push(url)
    },
  },
  Alert: {
    alert: (title: string, message: string) => {
      alerted.push({ title, message })
    },
  },
}

// Transpile-and-load for .ts/.tsx modules under the repo root, so the test
// exercises the real source files instead of copies of them.
const tsCache = new Map<string, unknown>()
function loadTsModule(resolved: string): unknown {
  const cached = tsCache.get(resolved)
  if (cached !== undefined) return cached
  const { outputText } = ts.transpileModule(readFileSync(resolved, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: resolved,
  })
  const m = new Module(resolved)
  m.filename = resolved
  m.paths = Module._nodeModulePaths(path.dirname(resolved))
  m._compile(outputText, resolved)
  tsCache.set(resolved, m.exports)
  return m.exports
}

function resolveTsSibling(req: string, parent?: Module): string | null {
  if (!req.startsWith(".")) return null
  const base = path.resolve(path.dirname(parent?.filename ?? here), req)
  const candidates = [`${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.tsx")]
  for (const candidate of candidates) {
    if (candidate.startsWith(repoRoot) && existsSync(candidate)) return candidate
  }
  return null
}

const origLoad = Module._load
Module._load = function (req: string, parent?: Module, isMain?: boolean) {
  if (req === "react-native") return RN
  if (req === "expo-clipboard") return { setStringAsync: async (s: string) => void copied.push(s) }
  if (req === "react-native-svg" || req.endsWith("react-native-svg")) return svgStub
  if (req === "@expo/vector-icons") return { Ionicons: stubComponent("Ionicons") }
  const resolved = resolveTsSibling(req, parent)
  if (resolved && (resolved.endsWith(".tsx") || resolved.endsWith(".ts"))) return loadTsModule(resolved)
  return origLoad.call(this, req, parent, isMain)
}

const require = createRequire(import.meta.url)
const React = require("react")
const Parser = require("react-native-marked/dist/commonjs/lib/Parser").default

interface RendererCtor {
  new (linkStyle?: { color: string }): { text(text: unknown, styles?: unknown): unknown }
}
interface MarkdownTheme {
  link: { color: string }
  text: Record<string, unknown>
  [key: string]: unknown
}
const { CustomRenderer, lightTheme, darkTheme, countBlockViews } = loadTsModule(path.join(here, "Markdown.tsx")) as {
  CustomRenderer: RendererCtor
  lightTheme: MarkdownTheme
  darkTheme: MarkdownTheme
  countBlockViews: (node: unknown) => number
}

// The tests render through the REAL themes exported from Markdown.tsx, not
// a hardcoded copy — a style regression must fail here, not drift silently
// past a mirror (issue #292 changed the codespan fill to a subtle gray).

function renderMarkdown(md: string, theme: MarkdownTheme = lightTheme) {
  const tokens = lexer(md, { gfm: true })
  const renderer = new CustomRenderer(theme.link)
  const parser = new Parser({ styles: theme, baseUrl: "", renderer })
  return { elements: parser.parse(tokens) as unknown[], renderer }
}

function collectElements(node: unknown, out: unknown[] = []): unknown[] {
  if (node == null || typeof node !== "object") return out
  if (Array.isArray(node)) {
    node.forEach((child) => collectElements(child, out))
    return out
  }
  if (!React.isValidElement(node)) return out
  out.push(node)
  collectElements((node.props as { children?: unknown }).children, out)
  return out
}

interface ElementProps {
  onPress?: () => void
  accessibilityRole?: string
  style?: unknown
  children?: unknown
}

function findLinks(tree: unknown) {
  return collectElements(tree).filter((el) => {
    const props = (el as { props: ElementProps }).props
    return typeof props.onPress === "function" && props.accessibilityRole === "link"
  })
}

function flatStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map((s) => flatStyle(s)))
  if (style && typeof style === "object") return style as Record<string, unknown>
  return {}
}

async function pressAndGetOpened(linkEl: unknown): Promise<string[]> {
  opened.length = 0
  alerted.length = 0
  ;(linkEl as { props: ElementProps }).props.onPress?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  return [...opened]
}

test("bare URL in plain text yields a link node whose onPress opens the URL", async () => {
  const cases: Array<[string, string]> = [
    ["Visit https://safescript.cc for more", "https://safescript.cc"],
    // GFM autolink gives www. an http:// href, same as the library did.
    ["Visit www.safescript.cc for more", "http://www.safescript.cc"],
    // Trailing sentence punctuation is not part of the URL.
    ["See https://safescript.cc.", "https://safescript.cc"],
  ]
  for (const [md, expectedUrl] of cases) {
    const { elements } = renderMarkdown(md)
    const links = findLinks(elements)
    assert.equal(links.length, 1, `${JSON.stringify(md)} must yield exactly one link node, got ${links.length}`)
    assert.equal(flatStyle((links[0] as { props: ElementProps }).props.style).color, "#8b5cf6", "link keeps the purple link style")
    assert.deepEqual(await pressAndGetOpened(links[0]), [expectedUrl], "pressing the link opens the URL")
  }

  // The linkify safety net in text(): marked's autolink already catches the
  // shapes above, so drive the entry point the Parser calls directly with a
  // www. URL in a raw text run — it must still yield a link node.
  const { renderer } = renderMarkdown("x")
  const textNode = renderer.text("go to www.safescript.cc now", lightTheme.text)
  const links = findLinks(textNode)
  assert.equal(links.length, 1, "linkify must split a www. URL out of raw text")
  assert.deepEqual(await pressAndGetOpened(links[0]), ["https://www.safescript.cc"], "www. opens with an https:// scheme")
})

test("backticked URL (the #284 screenshot case) yields a link node whose onPress opens the URL", async () => {
  const { elements } = renderMarkdown("Visit `https://safescript.cc` for more")
  const links = findLinks(elements)
  assert.equal(links.length, 1, "a backticked URL must yield exactly one link node")
  const props = (links[0] as { props: ElementProps }).props
  assert.equal(props.children, "https://safescript.cc", "the link shows the URL text")
  assert.equal(flatStyle(props.style).color, "#8b5cf6", "a backticked URL renders with the link style")
  assert.equal(flatStyle(props.style).backgroundColor, undefined, "a backticked URL must not keep the code-box background")
  assert.deepEqual(await pressAndGetOpened(links[0]), ["https://safescript.cc"], "pressing the backticked URL opens it")
})

test("markdown link still works", async () => {
  const { elements } = renderMarkdown("Visit [safescript](https://safescript.cc) for more")
  const links = findLinks(elements)
  assert.equal(links.length, 1, "a markdown link must yield exactly one link node")
  assert.equal((links[0] as { props: ElementProps }).props.children, "safescript", "the link shows the link text")
  assert.deepEqual(await pressAndGetOpened(links[0]), ["https://safescript.cc"], "pressing the markdown link opens its href")
})

test("non-URL codespan stays inert and code-styled", () => {
  // #292: subtle gray fill, no outline — in both themes.
  const cases: Array<[MarkdownTheme, string]> = [
    [lightTheme, "#e8e8e8"],
    [darkTheme, "#333333"],
  ]
  for (const [theme, expectedBackground] of cases) {
    const { elements } = renderMarkdown("Run `npm install` now", theme)
    assert.equal(findLinks(elements).length, 0, "a non-URL codespan must not yield a link node")
    const codeSpan = collectElements(elements).find(
      (el) => (el as { props: ElementProps }).props.children === "npm install",
    )
    assert.ok(codeSpan, "the codespan text still renders")
    const props = (codeSpan as { props: ElementProps }).props
    assert.equal(props.onPress, undefined, "a non-URL codespan has no press handler")
    assert.equal(flatStyle(props.style).backgroundColor, expectedBackground, "a non-URL codespan keeps the code background")
    assert.equal(flatStyle(props.style).fontFamily, "monospace", "a non-URL codespan keeps the mono font")
    assert.equal(flatStyle(props.style).borderWidth, 0, "a non-URL codespan has no outline/border")
  }
})

test("URL inside a fenced code block stays inert (Copy-only)", () => {
  const { elements } = renderMarkdown("```\nhttps://safescript.cc\n```")
  assert.equal(findLinks(elements).length, 0, "a fenced code block must not yield a link node")
  assert.equal(
    collectElements(elements).filter((el) => typeof (el as { props: ElementProps }).props.onPress === "function").length,
    0,
    "a fenced code block must have no press handler at all",
  )
})

test("user messages render through LinkifiedText, not a bare Text", () => {
  const src = read("../chat/MessageBubble.tsx")
  assert.match(src, /import \{ Markdown, LinkifiedText \} from "\.\.\/markdown"/, "MessageBubble imports LinkifiedText")
  assert.match(src, /<LinkifiedText text=\{text\}/, "user messages render through LinkifiedText")
  assert.doesNotMatch(src, /<Text style=\{\[s\.messageText/, "user messages no longer render as a bare Text")
})

// --- Issue #335: bounded per-Text measure for large content ---
//
// The ANR stacks (Sentry OPENCODE-MOBILE-16/-14) block in
// ReactTextView.onMeasure -> DynamicLayout -> LineBreaker: measure cost
// scales with the characters in ONE <Text> (nested spans measure together
// in the outer TextView, so the bound has to split into sibling Texts).
// These tests drive large fixtures through the same real pipeline above
// and assert the bound on the rendered tree: every Text node's total
// visible text fits MAX_TEXT_CHARS, no Text is selectable (the base
// Renderer's selectable leaves must not leak back), and split rendering
// is lossless (the tree's strings concatenate to the input — issue #21's
// no-permanent-truncation guarantee).

interface TextBounds {
  MAX_TEXT_CHARS: number
  MAX_INITIAL_LINES: number
  MAX_INITIAL_CHUNKS: number
  MAX_INITIAL_VIEWS: number
  MAX_INITIAL_TABLE_COLS: number
  MAX_INITIAL_LIST_ITEMS: number
  chunkText: (text: string, max?: number) => string[]
  boundForDisplay: (text: string, max?: number) => string
  windowCount: (costs: number[], budget: number, windows: number) => number
  tableRowsPerWindow: (cols: number, cellBudget?: number) => number
}
// repoRoot resolves to the src/ directory (here is src/components/markdown).
const bounds = loadTsModule(path.join(repoRoot, "lib/text-bounds.ts")) as TextBounds

interface BoundedRenderer {
  escape: (text: string, styles?: unknown) => unknown
  html: (text: string, styles?: unknown) => unknown
  br: () => unknown
}

function visibleTextLength(node: unknown): number {
  if (typeof node === "string") return node.length
  if (typeof node === "number") return String(node).length
  if (Array.isArray(node)) return node.reduce((sum, child) => sum + visibleTextLength(child), 0)
  if (React.isValidElement(node)) return visibleTextLength((node.props as { children?: unknown }).children)
  return 0
}

function collectStrings(node: unknown): string[] {
  if (typeof node === "string") return [node]
  if (Array.isArray(node)) return node.flatMap((child) => collectStrings(child))
  if (React.isValidElement(node)) return collectStrings((node.props as { children?: unknown }).children)
  return []
}

function textNodes(tree: unknown) {
  return collectElements(tree).filter((el) => (el as { type?: unknown }).type === RN.Text)
}

function assertBounded(tree: unknown, label: string) {
  const nodes = textNodes(tree)
  assert.ok(nodes.length > 0, `${label}: expected rendered Text nodes`)
  for (const node of nodes) {
    const length = visibleTextLength(node)
    assert.ok(
      length <= bounds.MAX_TEXT_CHARS,
      `${label}: Text node carries ${length} chars, over MAX_TEXT_CHARS=${bounds.MAX_TEXT_CHARS}`,
    )
    assert.notEqual(
      (node as { props: { selectable?: unknown } }).props.selectable,
      true,
      `${label}: bounded rendering must not reintroduce selectable Text (RN#46999)`,
    )
  }
  return nodes
}

test("chunkText (loaded from the real module) is lossless and bounded", () => {
  const fixtures = ["", "short", "word ".repeat(3000), "A".repeat(100_000), "😀".repeat(5000)]
  for (const input of fixtures) {
    const chunks = bounds.chunkText(input)
    assert.equal(chunks.join(""), input, "chunks must concatenate to the input exactly")
    assert.ok(chunks.every((c) => c.length <= bounds.MAX_TEXT_CHARS), "every chunk fits the cap")
  }
})

test("long paragraph renders as bounded sibling Texts with no content lost", () => {
  const para = "alpha bravo charlie delta echo foxtrot golf hotel ".repeat(1000) + "ZZZ_PARA_END_ZZZ"
  const { elements } = renderMarkdown(para)
  const nodes = assertBounded(elements, "long paragraph")
  assert.ok(nodes.length >= Math.ceil(para.length / bounds.MAX_TEXT_CHARS), "paragraph must split across multiple Texts")
  assert.equal(collectStrings(elements).join(""), para, "split rendering must preserve the paragraph byte-for-byte")
})

test("single 100k-char line renders bounded with no content lost", () => {
  const line = "A".repeat(100_000)
  const { elements } = renderMarkdown(line)
  assertBounded(elements, "100k line")
  assert.equal(collectStrings(elements).join(""), line, "hard-split rendering must preserve the line byte-for-byte")
})

test("long codespan, strong, and heading render bounded", () => {
  const codespan = renderMarkdown("Run `" + "x".repeat(5000) + "` now")
  assertBounded(codespan.elements, "long codespan")
  assert.ok(collectStrings(codespan.elements).join("").includes("x".repeat(5000)), "codespan content preserved")
  assert.equal(findLinks(codespan.elements).length, 0, "long non-URL codespan stays inert")

  const strong = renderMarkdown("**" + "z".repeat(5000) + "**")
  assertBounded(strong.elements, "long strong")
  assert.ok(collectStrings(strong.elements).join("").includes("z".repeat(5000)), "strong content preserved")

  const heading = renderMarkdown("# " + "h".repeat(3000))
  assertBounded(heading.elements, "long heading")
  assert.ok(collectStrings(heading.elements).join("").includes("h".repeat(3000)), "heading content preserved")
})

test("long link text splits into bounded link Texts that each open the full URL", async () => {
  const linkText = "y".repeat(5000)
  const { elements } = renderMarkdown(`[${linkText}](https://example.com/path)`)
  assertBounded(elements, "long link")
  const links = findLinks(elements)
  assert.ok(links.length >= 3, `5000-char link text must split, got ${links.length} link node(s)`)
  assert.equal(collectStrings(links).join(""), linkText, "link chunks must preserve the link text byte-for-byte")
  assert.deepEqual(await pressAndGetOpened(links[0]), ["https://example.com/path"], "first chunk opens the full URL")
  assert.deepEqual(await pressAndGetOpened(links[links.length - 1]), ["https://example.com/path"], "last chunk opens the full URL")
})

test("escape/html/br leaves route through the bounded path, not the base selectable Text", () => {
  const { renderer } = renderMarkdown("x")
  const bounded = renderer as unknown as BoundedRenderer
  const long = "e".repeat(5000)
  for (const [name, node] of [
    ["escape", bounded.escape(long, lightTheme.text)],
    ["html", bounded.html(long, lightTheme.text)],
  ] as const) {
    assertBounded(node, name)
    assert.equal(collectStrings(node).join(""), long, `${name} must preserve its text byte-for-byte`)
  }
  assertBounded(bounded.br(), "br")
})

test("multi-thousand-line fenced block: raw code preserved, initial mount bounded", () => {
  const code = Array.from({ length: 5000 }, (_, i) => `const line${i} = ${i}`).join("\n")
  const { elements } = renderMarkdown("```\n" + code + "\n```")
  // The renderer hands CodeBlock the raw string untouched — the premise of
  // Copy fidelity (wide-content-wrap.regression.test.ts proves Copy writes
  // exactly this string, once).
  const codeBlock = collectElements(elements).find(
    (el) => (el as { props: { code?: unknown } }).props.code === code,
  )
  assert.ok(codeBlock, "fenced block must reach CodeBlock byte-identical")
  assert.equal(findLinks(elements).length, 0, "fenced block stays inert at any size")

  // CodeBlock itself cannot render in this harness: it is a hooks
  // component (useState/useColorScheme) and node --test has no RN renderer
  // to run hooks in. The initial-mount bound is therefore asserted two
  // ways that do not need the component: arithmetic over the real
  // chunkText/MAX_INITIAL_LINES (the initial window mounts at most
  // MAX_INITIAL_LINES lines' worth of bounded chunks), and source markers
  // pinning the window + expand affordance in CodeBlock.tsx. Device proof
  // of the mounted result is the activation-e2e large-content fixture.
  const lines = code.split("\n")
  assert.equal(lines.length, 5000)
  const initialTexts = lines
    .slice(0, bounds.MAX_INITIAL_LINES)
    .reduce((sum, line) => sum + bounds.chunkText(line).length, 0)
  assert.ok(initialTexts <= bounds.MAX_INITIAL_LINES, `initial mount is ${initialTexts} Texts, over the line window`)
  const src = read("CodeBlock.tsx")
  assert.ok(src.includes("useState(MAX_INITIAL_LINES)"), "CodeBlock initial window uses the shared line bound")
  assert.ok(src.includes("lines.slice(0, visibleLines)"), "CodeBlock mounts only the visible window")
  assert.ok(src.includes("setVisibleLines((n) => n + LINE_STEP)"), "CodeBlock expand steps the window (#331 §3)")
  assert.ok(src.includes("rows.slice(0, MAX_INITIAL_LINES * windows)"), "CodeBlock mounts only bounded row windows (#345: expand mounts one window per tap, never the whole rest)")
  assert.ok(src.includes('testID="code-block-expand"'), "CodeBlock offers the expand affordance")
  assert.ok(src.includes("chunkText(line)"), "CodeBlock chunks long lines")
})

// --- Mount-batch view bound (issue #345, Sentry OPENCODE-MOBILE-17) ---
//
// #335 bounded the cost of ONE view; the -17 stack scales with the NUMBER
// of views in a mount/detach batch. These tests drive pathological
// fixtures through the same real pipeline and assert the batch bound on
// the parsed tree: block costs come from the real countBlockViews the
// Markdown component windows by, and the initial mount (first window)
// stays within MAX_INITIAL_VIEWS plus one block. Windowing is lossless:
// enough windows reach every block, and the full tree's strings still
// concatenate to the input content (#21).

test("2000-paragraph message windows its initial mount to the view budget (#345)", () => {
  const md = Array.from({ length: 2000 }, (_, i) => `Paragraph ${i} with some text.`).join("\n\n")
  const { elements } = renderMarkdown(md)
  assert.equal(elements.length, 2000)
  const costs = elements.map((el) => countBlockViews(el))
  const total = costs.reduce((a, b) => a + b, 0)
  assert.ok(total >= 6000, `fixture must reproduce the unbounded batch, got ${total} views`)
  const shown = bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 1)
  const initialViews = costs.slice(0, shown).reduce((a, b) => a + b, 0)
  assert.ok(shown < elements.length, "initial window must not mount every block")
  assert.ok(
    initialViews <= bounds.MAX_INITIAL_VIEWS + Math.max(...costs),
    `initial mount is ${initialViews} views, over budget ${bounds.MAX_INITIAL_VIEWS} + one block`,
  )
  // Lossless: enough windows reach every block, in order.
  assert.equal(bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 1000), elements.length)
  const text = collectStrings(elements).join("")
  for (let i = 0; i < 2000; i += 499) {
    assert.ok(text.includes(`Paragraph ${i} with some text.`), `paragraph ${i} must survive windowing`)
  }
  // Each expand tap adds a bounded window, never the whole rest at once.
  const shown2 = bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 2)
  const secondWindow = costs.slice(shown, shown2).reduce((a, b) => a + b, 0)
  assert.ok(secondWindow <= bounds.MAX_INITIAL_VIEWS + Math.max(...costs), `second window is ${secondWindow} views, unbounded`)
})

test("1000-row table renders through BoundedTable with a cell-budgeted initial window (#345)", () => {
  const md = "| a | b | c | d |\n|---|---|---|---|\n" + Array.from({ length: 1000 }, (_, i) => `| r${i} | x | y | z |`).join("\n")
  const { elements } = renderMarkdown(md)
  assert.equal(elements.length, 1)
  const table = elements[0] as { type: { name?: string }; props: { header: unknown[]; rows: unknown[] } }
  assert.equal(table.type.name, "BoundedTable", "table must route through the bounded renderer, not MDTable")
  assert.equal(table.props.rows.length, 1000, "all rows stay reachable (lossless)")
  const perWindow = bounds.tableRowsPerWindow(4)
  assert.ok(perWindow * 4 <= bounds.MAX_INITIAL_VIEWS, `initial window mounts ${perWindow * 4} cells, over the view budget`)
  // The block's counted initial cost reflects the window, not all 1000 rows.
  const cost = countBlockViews(elements[0])
  assert.ok(cost < 1000, `table block initial cost is ${cost} views; the unbounded tree was 4005`)
  const src = read("BoundedTable.tsx")
  assert.ok(src.includes("windowCount(rowCosts, MAX_INITIAL_VIEWS, windows, headerCost)"), "BoundedTable mounts only bounded row windows")
  assert.ok(src.includes("MAX_INITIAL_TABLE_COLS * windows"), "BoundedTable windows columns too (header mounts every column)")
  assert.ok(src.includes('testID="table-show-more"'), "BoundedTable offers the expand affordance")
})

test("2000-item list renders through BoundedList with a bounded initial window (#345)", () => {
  const md = Array.from({ length: 2000 }, (_, i) => `- item ${i}`).join("\n")
  const { elements } = renderMarkdown(md)
  assert.equal(elements.length, 1)
  const list = elements[0] as { type: { name?: string }; props: { li: unknown[] } }
  assert.equal(list.type.name, "BoundedList", "list must route through the bounded renderer, not MDList")
  assert.equal(list.props.li.length, 2000, "all items stay reachable (lossless)")
  const cost = countBlockViews(elements[0])
  assert.ok(cost < 500, `list block initial cost is ${cost} views; the unbounded tree was 6001`)
  const src = read("BoundedList.tsx")
  assert.ok(src.includes("windowCount(costs, MAX_INITIAL_VIEWS, windows)"), "BoundedList windows by counted views (nested lists multiply)")
  assert.ok(src.includes("MAX_INITIAL_LIST_ITEMS * windows"), "BoundedList also caps item count per window")
  assert.ok(src.includes('testID="list-show-more"'), "BoundedList offers the expand affordance")
})

test("ordinary message mounts whole — windowing never engages below the budget (#345)", () => {
  const md = "# Title\n\nA short paragraph with **bold** text.\n\n- one\n- two\n\n```\ncode\n```"
  const { elements } = renderMarkdown(md)
  const costs = elements.map((el) => countBlockViews(el))
  assert.equal(bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 1), elements.length)
})

test("oversized single block (2000-paragraph blockquote) flattens into bounded window units (#345)", () => {
  const md = Array.from({ length: 2000 }, (_, i) => `> Quote paragraph ${i}.`).join("\n>\n")
  const { elements } = renderMarkdown(md)
  assert.equal(elements.length, 1, "fixture is one blockquote block")
  const blockCost = countBlockViews(elements[0])
  assert.ok(blockCost > bounds.MAX_INITIAL_VIEWS, `blockquote block costs ${blockCost} views, over one window`)
  // The Markdown component's unit flattening (same rule as Markdown.tsx):
  // a unit costlier than the budget with element children splits into its
  // children, so no window unit mounts an unbounded batch by itself.
  const flatten = (nodes: unknown[]): unknown[] =>
    nodes.flatMap((node) => {
      if (countBlockViews(node) <= bounds.MAX_INITIAL_VIEWS || !React.isValidElement(node)) return [node]
      const kids = (node.props as { children?: unknown }).children
      if (!Array.isArray(kids) || kids.length <= 1) return [node]
      return flatten(kids)
    })
  const units = flatten(elements)
  assert.ok(units.length > 100, `blockquote must flatten into many units, got ${units.length}`)
  const costs = units.map((u) => countBlockViews(u))
  assert.ok(Math.max(...costs) <= bounds.MAX_INITIAL_VIEWS, "no unit may exceed the window budget")
  const shown = bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 1)
  assert.ok(shown < units.length, "initial window must not mount the whole blockquote")
})

test("200-column table windows its header columns (#345 Stage 6 variant)", () => {
  const header = "|" + Array.from({ length: 200 }, (_, i) => ` c${i} |`).join("")
  const md = header + "\n|" + "---|".repeat(200) + "\n" + Array.from({ length: 50 }, () => "|" + Array.from({ length: 200 }, () => " v |").join("")).join("\n")
  const { elements } = renderMarkdown(md)
  const cost = countBlockViews(elements[0])
  assert.ok(cost <= bounds.MAX_INITIAL_VIEWS + 100, `200-col table initial cost is ${cost} views; header alone was ~400 unbounded`)
})

test("nested list windows by views, not just item count (#345 Stage 6 variant)", () => {
  const md = Array.from({ length: 100 }, (_, i) => `- item ${i}\n` + Array.from({ length: 10 }, (_, j) => `  - sub ${j}`).join("\n")).join("\n")
  const { elements } = renderMarkdown(md)
  const cost = countBlockViews(elements[0])
  assert.ok(cost <= bounds.MAX_INITIAL_VIEWS + 100, `nested list initial cost is ${cost} views; 30 items x nested lists was ~1021`)
})

test("one 1M-char paragraph flattens into bounded units (#345 Stage 6 variant)", () => {
  const { elements } = renderMarkdown("word ".repeat(200000))
  assert.equal(elements.length, 1)
  const flatten = (nodes: unknown[]): unknown[] =>
    nodes.flatMap((node) => {
      if (countBlockViews(node) <= bounds.MAX_INITIAL_VIEWS) return [node]
      if (Array.isArray(node)) return flatten(node)
      if (!React.isValidElement(node)) return [node]
      const kids = (node.props as { children?: unknown }).children
      if (Array.isArray(kids) && kids.length > 1) return flatten(kids)
      if (React.isValidElement(kids)) return flatten([kids])
      if (Array.isArray(kids) && kids.length === 1) return flatten(kids)
      return [node]
    })
  const units = flatten(elements)
  const costs = units.map((u) => countBlockViews(u))
  assert.ok(Math.max(...costs) <= bounds.MAX_INITIAL_VIEWS, `largest unit is ${Math.max(...costs)} views, over the window budget`)
  const shown = bounds.windowCount(costs, bounds.MAX_INITIAL_VIEWS, 1)
  assert.ok(shown < units.length, "initial window must not mount the whole paragraph")
})
