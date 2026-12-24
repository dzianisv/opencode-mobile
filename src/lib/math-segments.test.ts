import { test } from "node:test"
import assert from "node:assert/strict"
import {
  chargedLength,
  chunkChargedText,
  estimateMathViews,
  newMathBudget,
  parsePlaceholders,
  segmentMath,
} from "./math-segments.ts"

// Splitter fixtures for issue #361 (design docs/latex-math.md, Acceptance 1).

function texes(md: string): string[] {
  return segmentMath(md).segments.map((segment) => segment.tex)
}

test("four delimiter forms segment with display kind and exact source", () => {
  const result = segmentMath("A \\[x^2\\] B $$y^2$$ C \\(z^2\\) D $w^2$ E")
  assert.deepEqual(
    result.segments.map((s) => [s.tex, s.display]),
    [
      ["x^2", true],
      ["y^2", true],
      ["z^2", false],
      ["w^2", false],
    ],
  )
  assert.equal(result.segments[0].source, "\\[x^2\\]")
  assert.equal(result.segments[3].source, "$w^2$")
  assert.ok(!result.text.includes("x^2"), "TeX never reaches the marked lexer")
})

test("display forms span blank lines; inline paren form does not", () => {
  assert.deepEqual(texes("\\[a\n\nb\\]"), ["a\n\nb"])
  assert.deepEqual(texes("$$a\n\nb$$"), ["a\n\nb"])
  assert.deepEqual(texes("\\(a\nb\\)"), ["a\nb"])
  assert.deepEqual(texes("\\(a\n\nb\\)"), [])
})

test("empty and whitespace-only forms are literal and consume both delimiters", () => {
  assert.deepEqual(texes("$$$$"), [])
  assert.deepEqual(texes("$$ $$ and $$x$$"), ["x"])
  assert.deepEqual(texes("\\[ \\] and \\( \\)"), [])
  assert.equal(segmentMath("$$ $$").text, "$$ $$")
})

test("currency and shell non-matches stay literal", () => {
  for (const md of [
    "costs $5 and $10 total",
    "$5, $10 and $20",
    "price $5.00, tax $0.50",
    "$HOME and $PATH",
    "$HOME/$PATH",
    "pay $5-$10 now",
    "a $5 b",
  ]) {
    assert.deepEqual(texes(md), [], md)
  }
})

test("worked inline matches typeset", () => {
  for (const [md, tex] of [
    ["$x^2$", "x^2"],
    ["$E = mc^2$", "E = mc^2"],
    ["($\\alpha$)", "\\alpha"],
    ["$5x + 3$", "5x + 3"],
    ["$5x^2$", "5x^2"],
    ["**$x^2$**", "x^2"],
    ["-$x^2$", "x^2"],
    ["x=$y$", "y"],
    ["result:$x$", "x"],
    ["$x$$y$", "x"],
  ] as const) {
    assert.ok(texes(md).includes(tex), md)
  }
  assert.deepEqual(texes("$x$$y$"), ["x", "y"])
})

test("resync: a failed opener is literal and scanning resumes past it", () => {
  assert.deepEqual(texes("$5 and $x^2$"), ["x^2"])
  assert.deepEqual(texes("$a $b$ c$"), ["b"])
  assert.deepEqual(texes("unclosed $x^2 and text"), [])
  assert.deepEqual(texes("unclosed \\(x^2"), [])
  assert.deepEqual(texes("unclosed \\[x^2"), [])
})

test("exclusion zones: fence, codespan, link destination, image, autolink, bare URL, indented code", () => {
  assert.deepEqual(texes("```\n$x$\n```"), [])
  assert.deepEqual(texes("`$x$` and $y$"), ["y"])
  assert.deepEqual(texes("[text](https://example.com/$x$)"), [])
  assert.deepEqual(texes("![alt $x$](https://example.com/i.png)"), [])
  assert.deepEqual(texes("![alt $x$][ref]\n\n[ref]: https://example.com/i.png"), [])
  assert.deepEqual(texes("[text][ref]\n\n[ref]: https://example.com/$x$ \"$y$\""), [])
  assert.deepEqual(texes("<https://example.com/$x$>"), [])
  assert.deepEqual(texes("see https://example.com/$x$ end"), [])
  assert.deepEqual(texes("see https://example.com/a$x$ end"), [])
  assert.deepEqual(texes("para\n\n    $x$ indented code\n"), [])
})

test("math in link text typesets; math after a bare URL with a space typesets", () => {
  assert.deepEqual(texes("[$x^2$](https://example.com)"), ["x^2"])
  assert.deepEqual(texes("[$x^2$][ref]\n\n[ref]: https://example.com"), ["x^2"])
  assert.deepEqual(texes("https://example.com $x$"), ["x"])
})

test("escapes: \\$ is a literal price, \\\\$x$ is backslash then math, \\\\( stays literal", () => {
  assert.deepEqual(texes("\\$5 and \\$10"), [])
  assert.deepEqual(texes("\\\\$x$"), ["x"])
  assert.deepEqual(texes("\\\\(x\\\\)"), [])
})

test("math fences recorded with normalized language, backtick/tilde/case/info-string", () => {
  for (const md of ["```math\nx^2\n```", "```Math\nx^2\n```", "~~~latex\nx^2\n~~~", "```tex title\nx^2\n```"]) {
    const result = segmentMath(md)
    assert.equal(result.fences.length, 1, md)
    assert.equal(result.fences[0].accepted, true, md)
    assert.equal(result.fences[0].body, "x^2\n", md)
    assert.deepEqual(result.segments, [], "fences are not substituted")
  }
  const code = segmentMath("```python\n$x$\n```")
  assert.deepEqual(code.fences, [])
  assert.deepEqual(code.segments, [])
})

test("caps before substitution: over-cap and over-budget spans stay source", () => {
  const longInline = `$${"x".repeat(201)}$`
  assert.deepEqual(texes(longInline), [])
  assert.equal(segmentMath(longInline).text, longInline)
  const longDisplay = `$$${"x".repeat(2001)}$$`
  assert.deepEqual(texes(longDisplay), [])
  const repeated = segmentMath("$x$ ".repeat(200))
  assert.equal(repeated.segments.length, 64)
  assert.ok(repeated.text.includes("$x$"), "excess renders as ordinary markdown text")
  const fence = segmentMath("```math\n" + "x".repeat(2001) + "\n```")
  assert.equal(fence.fences[0].accepted, false)
})

test("budget threads across chunks and fences in document order", () => {
  let budget = newMathBudget()
  const first = segmentMath("```math\n" + "x".repeat(100) + "\n```\n$y$", budget)
  budget = first.budgetLeft
  assert.equal(budget.segmentsLeft, 62)
  const second = segmentMath("$z$", budget)
  assert.equal(second.budgetLeft.segmentsLeft, 61)
  const starved = segmentMath("$a$ $b$", { segmentsLeft: 1, charsLeft: 16000 })
  assert.deepEqual(
    starved.segments.map((s) => s.tex),
    ["a"],
  )
})

test("placeholder collision: marker grows and is returned and honored", () => {
  const md = "literal \uE000 char and $x$"
  const result = segmentMath(md)
  assert.equal(result.marker, "\uE000\uE000")
  assert.equal(result.segments.length, 1)
  assert.ok(result.text.includes("literal \uE000 char"))
  const parts = parsePlaceholders(result.text, result.marker)
  assert.deepEqual(
    parts.filter((part) => part.index !== undefined).map((part) => part.index),
    [0],
  )
  assert.equal(chargedLength(result.text, result.segments, result.marker), "literal \uE000 char and ".length + 3)
})

test("input never mutated; segment sources reconstruct the chunk", () => {
  const md = "A $x^2$ B \\[y\\] C ```math\nz\n``` D"
  const result = segmentMath(md)
  let rebuilt = result.text
  result.segments.forEach((segment, index) => {
    rebuilt = rebuilt.replace(`${result.marker}${index}\uE001`, segment.source)
  })
  assert.equal(rebuilt, md)
})

test("charged length and chunking keep placeholders atomic", () => {
  const md = `${"a".repeat(1990)} $x^2$ ${"b".repeat(100)}`
  const result = segmentMath(md)
  const bins = chunkChargedText(result.text, result.segments, result.marker)
  assert.ok(bins.length >= 2)
  for (const bin of bins) {
    assert.ok(chargedLength(bin, result.segments, result.marker) <= 2000, "bin within charged cap")
  }
  const joined = bins.join("")
  assert.ok(joined.includes(`${result.marker}0\uE001`), "placeholder whole in exactly one bin")
  assert.equal(estimateMathViews("x"), 19)
  assert.equal(estimateMathViews("x".repeat(1000)), 600)
})
