import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import Module, { createRequire } from "node:module"
import ts from "typescript"
import { lexer } from "marked"

// Real-pipeline regression tests for issue #361 (design docs/latex-math.md,
// Acceptance 2), extending the markdown-links.regression.test.ts harness:
// real marked lexer, real react-native-marked Parser, real CustomRenderer +
// transformMathTree transpiled on the fly, real MathJax engine + allowlist
// parser. Only react-native / react-native-svg / expo-clipboard are stubbed.

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")
const copied: string[] = []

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
  StyleSheet: {
    create: (o: unknown) => o,
    flatten: (a: unknown) => (Array.isArray(a) ? Object.assign({}, ...a.filter(Boolean)) : a),
  },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
  PixelRatio: { getFontScale: () => 1 },
  Platform: { OS: "android", select: (o: Record<string, unknown>) => o.android ?? o.default },
  useColorScheme: () => "light",
  Linking: { canOpenURL: async () => true, openURL: async () => {} },
  Alert: { alert: () => {} },
}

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
  const base = path.resolve(path.dirname(parent?.filename ?? here), req.replace(/\.ts$/, ""))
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

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any
const markdown = loadTsModule(path.join(here, "Markdown.tsx")) as Any
const { CustomRenderer, lightTheme, countBlockViews, transformMathTree } = markdown
const segmentsModule = loadTsModule(path.resolve(here, "..", "..", "lib", "math-segments.ts")) as Any
const engine = loadTsModule(path.join(here, "math-engine.ts")) as Any
const mathSvg = loadTsModule(path.join(here, "math-svg.ts")) as Any
const mathView = loadTsModule(path.join(here, "MathView.tsx")) as Any

function renderMath(md: string, copyMarker?: string) {
  const segmented = segmentsModule.segmentMath(md)
  const renderer = new CustomRenderer(lightTheme.link, copyMarker, segmented)
  const parser = new Parser({ styles: lightTheme, baseUrl: "", renderer })
  const elements = parser.parse(lexer(segmented.text, { gfm: true }))
  return { segmented, tree: transformMathTree(elements, segmented.segments, segmented.marker, copyMarker) }
}

function collect(node: unknown, out: Any[] = []): Any[] {
  if (node == null || typeof node !== "object") return out
  if (Array.isArray(node)) {
    node.forEach((child) => collect(child, out))
    return out
  }
  if (!React.isValidElement(node)) return out
  out.push(node)
  const props = node.props as Any
  collect(props.children, out)
  collect(props.header, out)
  collect(props.rows, out)
  collect(props.li, out)
  return out
}

function mathElements(tree: unknown): Any[] {
  return collect(tree).filter((el) => typeof el.props.mathTex === "string")
}

test("inline math typesets in paragraph, strong, link, and heading; markers stripped", () => {
  for (const md of ["before $x^2$ after", "**$x^2$**", "[$x^2$](https://example.com)", "# Title $x^2$"]) {
    const { tree } = renderMath(md)
    const found = mathElements(tree)
    assert.equal(found.length, 1, md)
    assert.equal(found[0].props.mathTex, "x^2", md)
    assert.equal(found[0].props.mathDisplay, false, md)
    assert.ok(
      collect(tree).every((el) => el.props.mathContext === undefined),
      `mathContext stripped: ${md}`,
    )
  }
})

test("display-alone becomes a block at top level, blockquote, tight and loose list items", () => {
  for (const md of ["\\[x^2\\]", "> $$x^2$$", "- $$x^2$$", "- item\n\n  $$x^2$$\n"]) {
    const { tree } = renderMath(md)
    const found = mathElements(tree)
    assert.equal(found.length, 1, md)
    assert.equal(found[0].props.mathDisplay, true, md)
  }
  // Mid-sentence display stays inline-sized.
  const mid = renderMath("text $$x^2$$ text")
  assert.equal(mathElements(mid.tree)[0].props.mathDisplay, false)
  const strong = renderMath("**$$x^2$$**")
  assert.equal(mathElements(strong.tree)[0].props.mathDisplay, false, "strong-wrapped display stays inline")
})

test("math in table header/cell and list item typesets through prop-carried trees", () => {
  const table = renderMath("| $a^2$ | b |\n|---|---|\n| $c^2$ | $$d^2$$ |")
  const found = mathElements(table.tree)
  assert.deepEqual(
    found.map((el) => el.props.mathTex).sort(),
    ["a^2", "c^2", "d^2"],
  )
  assert.ok(found.every((el) => el.props.mathDisplay === false), "cell display stays inline")
  const list = renderMath("- one $x^2$\n- two $y^2$")
  assert.equal(mathElements(list.tree).length, 2)
})

test("math fence routes to MathBlock; over-cap fence to CodeBlock; verdict identity fails closed", () => {
  const fence = renderMath("```math\n\\frac{a}{b}\n```")
  assert.equal(mathElements(fence.tree).length, 1)
  assert.equal(mathElements(fence.tree)[0].props.mathDisplay, true)

  const overCap = renderMath("```math\n" + "x".repeat(2001) + "\n```\n\n```math\ny^2\n```")
  const overCapMath = mathElements(overCap.tree)
  assert.equal(overCapMath.length, 1, "later in-budget fence still typesets")
  assert.equal(overCapMath[0].props.mathTex.trim(), "y^2")
  assert.ok(collect(overCap.tree).some((el) => typeof el.props.code === "string"), "over-cap fence is CodeBlock")

  // Stale/mismatched verdict: renderer fed verdicts for other text.
  const segmented = segmentsModule.segmentMath("```math\nx^2\n```")
  const stale = { ...segmented, fences: [{ language: "math", body: "different\n", accepted: true }] }
  const renderer = new CustomRenderer(lightTheme.link, undefined, stale)
  const parser = new Parser({ styles: lightTheme, baseUrl: "", renderer })
  const tree = transformMathTree(parser.parse(lexer(segmented.text, { gfm: true })), [], segmented.marker)
  assert.equal(mathElements(tree).length, 0, "mismatched verdict never misattributes a formula")
  assert.ok(collect(tree).some((el) => typeof el.props.code === "string"))

  // Theme-toggle renderer recreation: fresh queue per construction.
  for (let attempt = 0; attempt < 2; attempt++) {
    const again = renderMath("```math\nx^2\n```")
    assert.equal(mathElements(again.tree).length, 1)
  }
})

test("charged length bins heading and link carrying a placeholder plus ~1900 chars", () => {
  const longTex = "$" + "x^{2}+".repeat(20) + "y$"
  for (const md of [`# ${"a".repeat(1900)} ${longTex}`, `[${"a".repeat(1900)} ${longTex}](https://example.com)`]) {
    const { tree, segmented } = renderMath(md)
    assert.equal(mathElements(tree).length, 1, "formula survives binning whole")
    const texts = collect(tree).filter((el) => el.type?.displayName === "Text")
    assert.ok(texts.length > 1, "bins instead of one oversized Text")
  }
  // Direct charged-length invariant on the binned strings.
  const segmented = segmentsModule.segmentMath(`${"a".repeat(1995)} $x^2$ tail`)
  const bins = segmentsModule.chunkChargedText(segmented.text, segmented.segments, segmented.marker)
  for (const bin of bins) {
    assert.ok(segmentsModule.chargedLength(bin, segmented.segments, segmented.marker) <= 2000)
  }
  assert.ok(bins.join("").includes(`${segmented.marker}0\uE001`), "placeholder atomic across the boundary")
})

test("image alt containing $x$ stays source with no placeholder", () => {
  const { tree, segmented } = renderMath("![alt $x^2$](https://example.com/i.png)")
  assert.equal(segmented.segments.length, 0)
  const image = collect(tree).find((el) => typeof el.props.alt === "string")
  assert.ok(image, "image element present")
  assert.ok(image.props.alt.includes("$x^2$"))
  assert.ok(!image.props.alt.includes("\uE000"))
})

test("placeholder after a bare URL is not swallowed into the href", () => {
  const { tree } = renderMath("see https://example.com $x^2$ end")
  assert.equal(mathElements(tree).length, 1)
  const link = collect(tree).find((el) => el.props.accessibilityRole === "link")
  assert.ok(link, "URL still linkified")
})

test("engine converts fixtures, detects merror, adversarial TeX all fall back", () => {
  engine.resetMathEngineForTests()
  // React Native navigator shape: no appVersion/userAgent (MathJax
  // context.js crashed on appVersion.includes in the emulator proof).
  const originalNavigator = (globalThis as Any).navigator
  Object.defineProperty(globalThis, "navigator", { value: { product: "ReactNative" }, configurable: true })
  try {
    assert.equal(engine.convertMath("x^2", false).ok, true, "loads under RN navigator shape")
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true })
  }
  const fraction = engine.convertMath("\\frac{a}{b}", true)
  assert.equal(fraction.ok, true)
  assert.ok(fraction.parsed.nodeCount > 0)
  assert.ok(fraction.parsed.verticalAlignEx < 0, "baseline descent present")
  assert.equal(engine.convertMath("a<b", false).ok, true, "data-latex a<b tokenizes whole")
  assert.equal(engine.convertMath("\\begin{aligned}x&=1\\\\y&=2\\end{aligned}", true).ok, true, "&amp; in dropped data-latex")
  const longInline = engine.convertMath("x+".repeat(40) + "x", false)
  assert.equal(longInline.ok, true, "linebreaks off: one svg, no mjx-break")
  assert.equal(engine.convertMath("\\frac{1}{", true).ok, false, "invalid TeX falls back")
  for (const tex of [
    "\\def\\a{x}\\a",
    "\\let\\a\\b",
    "\\newcommand{\\a}{x}\\a",
    "\\href{https://example.com}{x}",
    "\\color{red}x",
    "\\require{html}x",
    "\\unicode{x}",
    "\\bbox[red]{x}",
    "\\class{evil}{x}",
    "\\style{color:red}{x}",
    "\\cssId{evil}{x}",
    "\\enclose{circle}{x}",
    "\\rule{500em}{500em}",
  ]) {
    assert.equal(engine.convertMath(tex, false).ok, false, tex)
  }
})

test("reporter single-line display formula and operator/alphabet siblings typeset (#361 follow-up)", () => {
  engine.resetMathEngineForTests()
  // Exact reporter formula (issue #361, v0.4.34): single-line $$...$$
  // rendered as mono source. Operator names followed by an argument make
  // MathJax emit the invisible U+2061 glyph as <path d="">, which the
  // allowlist parser rejected, failing the whole formula.
  const reporter =
    "$$\\operatorname{logit} P(Y=1 \\mid \\mathbf{x}) = \\ln\\frac{P(Y=1 \\mid \\mathbf{x})}{1 - P(Y=1 \\mid \\mathbf{x})} = \\beta_0 + \\beta_1 x_1 + \\beta_2 x_2 + \\cdots + \\beta_p x_p$$"
  const segmented = segmentsModule.segmentMath(reporter)
  assert.equal(segmented.segments.length, 1, "single-line $$ is one segment")
  assert.equal(segmented.segments[0].display, true)
  assert.equal(engine.convertMath(segmented.segments[0].tex, true).ok, true, "reporter formula typesets")
  // Sibling sweep: delimiter forms and the command classes that fell back
  // with it (operator + argument, spaces in \text, \boldsymbol package,
  // dynamic-font alphabets).
  for (const [label, md] of [
    ["short single-line $$", "$$x^2 + y^2 = z^2$$"],
    ["single-line \\[..\\]", "\\[\\operatorname{logit} P(Y=1 \\mid \\mathbf{x})\\]"],
    ["multi-line $$", "$$\n\\operatorname{logit} P(Y=1 \\mid \\mathbf{x})\n$$"],
    ["inline operatorname", "The $\\operatorname{logit} P$ value"],
  ] as const) {
    const seg = segmentsModule.segmentMath(md)
    assert.equal(seg.segments.length, 1, label)
    assert.equal(engine.convertMath(seg.segments[0].tex, seg.segments[0].display).ok, true, label)
  }
  for (const tex of [
    "\\ln x",
    "\\sin x + \\cos y",
    "\\operatorname{Var}(X)",
    "\\text{if } x > 0",
    "\\text{hello world}",
    "\\boldsymbol{\\alpha}",
    "\\mathbb{E}[X]",
    "\\mathcal{N}(\\mu, \\sigma^2)",
    "\\mathscr{F}",
    "\\mathfrak{g}",
    "\\mathsf{x}",
    "\\mathtt{x}",
    "\\dfrac{a}{b}",
    "\\tfrac{a}{b}",
    "\\binom{n}{k}",
    "\\hat{x}",
  ]) {
    assert.equal(engine.convertMath(tex, true).ok, true, tex)
  }
  // Empty path data is the invisible-glyph shape; it must parse (and the
  // renderer omits the empty d prop), while hostile shapes still reject.
  const wrap = (inner: string) =>
    `<mjx-container class="MathJax" jax="SVG" overflow="overflow"><svg width="2ex" height="2ex" viewBox="0 0 100 100">${inner}</svg></mjx-container>`
  assert.ok(mathSvg.parseMathSvg(wrap('<defs><path id="MJX-1-NCM-N-2061" d=""></path></defs>'), true), "empty d parses")
})

test("allowlist parser rejects hostile SVG, keeps validated x/y/stroke-width", () => {
  const wrap = (inner: string) =>
    `<mjx-container class="MathJax" jax="SVG" overflow="overflow"><svg width="2ex" height="2ex" viewBox="0 0 100 100">${inner}</svg></mjx-container>`
  const good = mathSvg.parseMathSvg(wrap('<g stroke="currentColor" fill="currentColor" stroke-width="0"><rect width="10" height="5" x="1" y="2"></rect></g>'), false)
  assert.ok(good, "ordinary formula shape parses")
  for (const [label, html] of [
    ["external href", wrap('<use href="https://example.com/x"></use>')],
    ["url fill", wrap('<path d="M0 0" fill="url(#x)"></path>')],
    ["unknown element", wrap("<script>alert(1)</script>")],
    ["unknown attribute", wrap('<path d="M0 0" onclick="alert(1)"></path>')],
    ["scale bomb", wrap('<g transform="scale(1000000000)"></g>')],
    ["NaN viewBox", '<mjx-container class="MathJax" jax="SVG"><svg width="2ex" height="2ex" viewBox="0 0 NaN 100"></svg></mjx-container>'],
    ["entity kept attr", wrap('<path d="M0 &amp; 0"></path>')],
    ["second svg", wrap("") + wrap("")],
    ["mjx-break", wrap("<mjx-break></mjx-break>")],
    ["text content", wrap("<g>hello</g>")],
    ["over-dimension", '<mjx-container class="MathJax" jax="SVG"><svg width="500ex" height="2ex" viewBox="0 0 100 100"></svg></mjx-container>'],
  ] as const) {
    assert.equal(mathSvg.parseMathSvg(html, false), null, label)
  }
  const overNodes = wrap("<g>" + '<path d="M0 0"></path>'.repeat(601) + "</g>")
  assert.equal(mathSvg.parseMathSvg(overNodes, false), null, "over node cap")
})

test("countBlockViews estimate >= actual node count; cache hit charges actual", () => {
  engine.resetMathEngineForTests()
  const fixtures = [
    "\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}",
    "x".repeat(200),
    "\\alpha\\beta\\gamma\\delta\\epsilon\\zeta\\eta\\theta\\iota\\kappa\\lambda\\mu",
    "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}",
    "\\int_0^\\infty e^{-x^2} dx",
  ]
  for (const tex of fixtures) {
    const estimate = segmentsModule.estimateMathViews(tex)
    const result = engine.convertMath(tex, true)
    if (result.ok) {
      assert.ok(estimate >= result.parsed.nodeCount, `${tex}: estimate ${estimate} >= actual ${result.parsed.nodeCount}`)
    }
  }
  const tex = "\\frac{a}{b}"
  engine.convertMath(tex, true)
  const element = React.createElement(mathView.MathView, { mathTex: tex, mathDisplay: true, source: tex })
  const cached = engine.peekMathCache(tex, true)
  assert.ok(cached?.ok)
  assert.equal(countBlockViews(element), engine.mathGrantCost(cached), "cache-hit charging uses actual count")
})

test("multi-formula mount batch: grants per frame <= 300 nodes, all eventually typeset, unmount drops", () => {
  engine.resetMathEngineForTests()
  const frames: Array<() => void> = []
  engine.setMathFrameScheduler((cb: () => void) => frames.push(cb))
  try {
    const tex = "\\frac{a}{b}+\\frac{c}{d}"
    engine.convertMath(tex, false) // warm cache: recycle path
    const grantedCosts: number[] = []
    let frameCost = 0
    let granted = 0
    for (let i = 0; i < 20; i++) {
      engine.requestMathMount(tex, false, (result: Any) => {
        granted++
        frameCost += engine.mathGrantCost(result)
      })
    }
    while (frames.length > 0) {
      frameCost = 0
      frames.shift()!()
      grantedCosts.push(frameCost)
    }
    assert.equal(granted, 20, "all formulas eventually typeset")
    for (const cost of grantedCosts) {
      assert.ok(cost <= 300, `frame grant ${cost} <= 300`)
    }
    assert.ok(grantedCosts.length > 1, "20 fractions drain over multiple frames")

    // Unmount drops a not-yet-granted request.
    let droppedGranted = false
    const cancel = engine.requestMathMount(tex, false, () => {
      droppedGranted = true
    })
    cancel()
    while (frames.length > 0) frames.shift()!()
    assert.equal(droppedGranted, false)
  } finally {
    engine.setMathFrameScheduler(null)
  }
})

test("table header cost charged via initialCost in countBlockViews", () => {
  engine.resetMathEngineForTests()
  const headerTex = "x".repeat(80) // estimate 256 views
  const headerMath = React.createElement(mathView.MathView, { mathTex: headerTex, mathDisplay: false, source: headerTex })
  const rowMath = React.createElement(mathView.MathView, { mathTex: "y".repeat(28), mathDisplay: false, source: "y" })
  const row = [rowMath]
  const table = React.createElement("BoundedTable", {
    header: [[headerMath]],
    rows: Array.from({ length: 20 }, () => [row]),
  })
  const counted = countBlockViews(table)
  // 3 wrapper + ~256 header + first row only (header shares the budget);
  // without initialCost it would add ~300 of rows on top of the header.
  assert.ok(counted <= 3 + 256 + 100, `header + rows share first window: counted ${counted}`)
})

test("mathViewTree fallback, a11y, copy exact source and copyMarker form", async () => {
  engine.resetMathEngineForTests()
  const result = engine.convertMath("\\frac{a}{b}", true)
  const tree = mathView.mathViewTree({
    tex: "\\frac{a}{b}",
    source: "\\[\\frac{a}{b}\\]",
    display: true,
    result,
    fontScale: 1,
    color: "#0a0a0a",
    idPrefix: "mjx-test",
  })
  assert.equal(tree.props.accessibilityRole, "image")
  assert.equal(tree.props.accessibilityLabel, "\\frac{a}{b}")
  const copyButton = collect(tree).find((el) => el.props.testID === "math-copy-button")
  assert.ok(copyButton, "display Copy chip present")
  copied.length = 0
  copyButton.props.onPress()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(copied, ["\\[\\frac{a}{b}\\]"])

  copied.length = 0
  await mathView.makeMathCopyHandler("$x^2$", "truncated marker")()
  assert.deepEqual(copied, ["$x^2$\ntruncated marker"])

  // Inline a11y props on the Svg element.
  const inlineResult = engine.convertMath("x^2", false)
  const inlineTree = mathView.mathViewTree({
    tex: "x^2",
    source: "$x^2$",
    display: false,
    result: inlineResult,
    fontScale: 1,
    color: "#0a0a0a",
    idPrefix: "mjx-test",
  })
  const svg = collect(inlineTree).find((el) => el.props.accessibilityLabel === "x^2")
  assert.ok(svg, "inline label present at element level")
  assert.equal(svg.props.accessibilityRole, "image")

  // Display fallback at the 2000-char cap renders chunkText chunks.
  const longSource = "$$" + "x".repeat(2000) + "$$"
  const fallback = mathView.mathViewTree({
    tex: "x".repeat(2000),
    source: longSource,
    display: true,
    result: { ok: false, svgChars: 0 },
    fontScale: 1,
    color: "#0a0a0a",
    idPrefix: "mjx-test",
  })
  const fallbackTexts = collect(fallback).filter(
    (el) => el.type?.displayName === "Text" && typeof el.props.children === "string" && el.props.style?.fontFamily,
  )
  assert.ok(fallbackTexts.length >= 2, "fallback split into chunks")
  for (const el of fallbackTexts) assert.ok(el.props.children.length <= 2000)
  assert.equal(fallbackTexts.map((el) => el.props.children).join(""), longSource)
})
