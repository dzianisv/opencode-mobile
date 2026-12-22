// Fail-closed allowlist parser for MathJax SVG output (issue #361, design
// docs/latex-math.md "SVG allowlist parser"). MathJax's string is never
// handed to a general XML/SVG renderer: only svg/defs/g/path/use/rect with
// validated attribute values become a node tree for react-native-svg.
// Any other element, attribute, or invalid value rejects the whole formula
// to the source-text fallback. Pure; no React Native imports.

export interface MathSvgNode {
  tag: "svg" | "defs" | "g" | "path" | "use" | "rect"
  attrs: Record<string, string>
  children: MathSvgNode[]
}

export interface ParsedMathSvg {
  root: MathSvgNode
  widthEx: number
  heightEx: number
  // Baseline descent from MathJax's vertical-align style, in ex (negative
  // = descends below the text baseline). 0 when absent.
  verticalAlignEx: number
  nodeCount: number
}

export const MAX_MATH_SVG_NODES = 600
const MAX_DEPTH = 32
const MAX_ATTR_CHARS = 32 * 1024
export const MAX_MATH_WIDTH_EX = 200
export const MAX_MATH_INLINE_HEIGHT_EX = 60
export const MAX_MATH_DISPLAY_HEIGHT_EX = 120

const ALLOWED_TAGS = new Set(["svg", "defs", "g", "path", "use", "rect"])
const KEPT_ATTRS = new Set([
  "viewBox",
  "width",
  "height",
  "d",
  "transform",
  "fill",
  "stroke",
  "stroke-width",
  "x",
  "y",
  "id",
  "href",
  "xlink:href",
])
const DROPPED_ATTRS = new Set(["class", "style", "role", "focusable", "xmlns", "xmlns:xlink", "overflow"])
const CONTAINER_ATTRS = new Set(["class", "jax", "overflow", "display"])

interface RawTag {
  name: string
  attrs: Array<[string, string]>
  closing: boolean
  selfClosing: boolean
  end: number
}

// Quoted-attribute-aware tag tokenizer: an attribute value is scanned to
// its matching quote and may contain raw `<`/`>` — dropped data-latex
// echoes raw TeX (`data-latex="a<b"`) and must tokenize whole.
function readTag(html: string, at: number): RawTag | null {
  if (html[at] !== "<") return null
  let i = at + 1
  let closing = false
  if (html[i] === "/") {
    closing = true
    i++
  }
  const nameMatch = /^[A-Za-z][A-Za-z0-9-]*/.exec(html.slice(i))
  if (!nameMatch) return null
  const name = nameMatch[0]
  i += name.length
  const attrs: Array<[string, string]> = []
  for (;;) {
    while (i < html.length && /\s/.test(html[i])) i++
    if (html.startsWith("/>", i)) return { name, attrs, closing, selfClosing: true, end: i + 2 }
    if (html[i] === ">") return { name, attrs, closing, selfClosing: false, end: i + 1 }
    if (closing) return null
    const attrMatch = /^[A-Za-z][A-Za-z0-9:_-]*/.exec(html.slice(i))
    if (!attrMatch) return null
    const attrName = attrMatch[0]
    i += attrName.length
    while (i < html.length && /\s/.test(html[i])) i++
    if (html[i] !== "=") return null
    i++
    while (i < html.length && /\s/.test(html[i])) i++
    const quote = html[i]
    if (quote !== '"' && quote !== "'") return null
    const valueEnd = html.indexOf(quote, i + 1)
    if (valueEnd < 0) return null
    const value = html.slice(i + 1, valueEnd)
    if (value.length > MAX_ATTR_CHARS) return null
    attrs.push([attrName, value])
    i = valueEnd + 1
  }
}

function finiteNumber(value: string): number | null {
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function validTransform(value: string): boolean {
  const rest = value.trim()
  if (!rest) return false
  const fnPattern = /(translate|scale|rotate|matrix)\(([^)]*)\)/g
  let consumed = ""
  for (const match of rest.matchAll(fnPattern)) {
    consumed += match[0]
    const args = match[2].split(/[\s,]+/).filter(Boolean).map(finiteNumber)
    if (args.length === 0 || args.some((a) => a === null)) return false
    const nums = args as number[]
    if (match[1] === "scale" && nums.some((a) => Math.abs(a) > 4)) return false
    if (match[1] === "translate" && nums.some((a) => Math.abs(a) > 1e6)) return false
    if (match[1] === "matrix" && nums.some((a) => Math.abs(a) > 1e6)) return false
    if (match[1] === "rotate" && nums.some((a) => Math.abs(a) > 1e6)) return false
  }
  // Everything must be transform functions separated by whitespace.
  return consumed.replace(/\s+/g, "") === rest.replace(/\s+/g, "") && consumed.length > 0
}

function validPathData(value: string): boolean {
  if (value.length > MAX_ATTR_CHARS) return false
  // Empty path data is MathJax's invisible-glyph shape (U+2061 function
  // application after operator names like \ln/\operatorname, spaces in
  // \text): <path d=""> in <defs>. It draws nothing; MathView omits the
  // empty d prop. Rejecting it failed whole formulas to source (#361).
  if (value === "") return true
  if (!/^[MLCQZmlcqz0-9eE.,\s+-]+$/.test(value)) return false
  for (const token of value.match(/[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/g) ?? []) {
    const n = Number(token)
    if (!Number.isFinite(n) || Math.abs(n) > 1e7) return false
  }
  return true
}

function validPaint(value: string): boolean {
  return (
    value === "currentColor" ||
    value === "none" ||
    /^#[0-9A-Fa-f]{3,8}$/.test(value) ||
    /^rgba?\([\d\s.,%]+\)$/.test(value)
  )
}

// Validate + normalize one element's attributes. Returns null to reject.
function sanitizeAttrs(tag: string, raw: Array<[string, string]>): Record<string, string> | null {
  const attrs: Record<string, string> = {}
  for (const [name, value] of raw) {
    if (name.startsWith("data-") || DROPPED_ATTRS.has(name)) continue
    if (!KEPT_ATTRS.has(name)) return null
    // No legitimate kept value needs an entity; never decode into markup.
    if (value.includes("&")) return null
    const key = name === "xlink:href" ? "href" : name
    if (attrs[key] !== undefined) return null
    switch (key) {
      case "href":
        if (!/^#MJX-[A-Za-z0-9-]+$/.test(value)) return null
        break
      case "id":
        if (!/^MJX-[A-Za-z0-9-]+$/.test(value)) return null
        break
      case "d":
        if (!validPathData(value)) return null
        break
      case "transform":
        if (!validTransform(value)) return null
        break
      case "fill":
      case "stroke":
        if (!validPaint(value)) return null
        break
      case "viewBox": {
        const parts = value.trim().split(/[\s,]+/).map(finiteNumber)
        if (parts.length !== 4 || parts.some((p) => p === null || Math.abs(p) > 1e7)) return null
        if ((parts[2] as number) <= 0 || (parts[3] as number) <= 0) return null
        break
      }
      case "width":
      case "height":
        if (tag === "svg") {
          if (!/^\d+\.?\d*ex$/.test(value)) return null
        } else {
          const n = finiteNumber(value)
          if (n === null || Math.abs(n) > 1e7) return null
        }
        break
      case "x":
      case "y": {
        const n = finiteNumber(value)
        if (n === null || Math.abs(n) > 1e7) return null
        break
      }
      case "stroke-width": {
        const n = finiteNumber(value)
        if (n === null || n < 0 || n > 1000) return null
        break
      }
    }
    attrs[key] = value
  }
  return attrs
}

export function parseMathSvg(html: string, display: boolean): ParsedMathSvg | null {
  let pos = 0
  const skipWhitespace = () => {
    while (pos < html.length && /\s/.test(html[pos])) pos++
  }
  skipWhitespace()
  const container = readTag(html, pos)
  if (!container || container.name !== "mjx-container" || container.closing || container.selfClosing) return null
  for (const [name] of container.attrs) {
    if (!CONTAINER_ATTRS.has(name)) return null
  }
  pos = container.end
  skipWhitespace()

  let nodeCount = 0
  const parseElement = (depth: number): MathSvgNode | null => {
    if (depth > MAX_DEPTH) return null
    skipWhitespace()
    const tag = readTag(html, pos)
    if (!tag || tag.closing) return null
    if (!ALLOWED_TAGS.has(tag.name)) return null
    const attrs = sanitizeAttrs(tag.name, tag.attrs)
    if (!attrs) return null
    nodeCount++
    if (nodeCount > MAX_MATH_SVG_NODES) return null
    pos = tag.end
    const node: MathSvgNode = { tag: tag.name as MathSvgNode["tag"], attrs, children: [] }
    if (tag.selfClosing) return node
    for (;;) {
      const nextTag = html.indexOf("<", pos)
      if (nextTag < 0) return null
      const text = html.slice(pos, nextTag)
      if (text.trim() !== "") return null
      pos = nextTag
      const peek = readTag(html, pos)
      if (!peek) return null
      if (peek.closing) {
        if (peek.name !== tag.name) return null
        pos = peek.end
        return node
      }
      const child = parseElement(depth + 1)
      if (!child) return null
      node.children.push(child)
    }
  }

  // Extract vertical-align from the svg style before sanitizing drops it.
  const svgTag = readTag(html, pos)
  if (!svgTag || svgTag.name !== "svg") return null
  let verticalAlignEx = 0
  for (const [name, value] of svgTag.attrs) {
    if (name === "style") {
      const match = /vertical-align:\s*(-?\d+\.?\d*)ex/.exec(value)
      if (match) verticalAlignEx = Number(match[1])
    }
  }

  const root = parseElement(0)
  if (!root || root.tag !== "svg") return null
  skipWhitespace()
  const close = readTag(html, pos)
  if (!close || close.name !== "mjx-container" || !close.closing) return null
  pos = close.end
  skipWhitespace()
  if (pos !== html.length) return null

  const widthEx = Number((root.attrs.width ?? "").replace(/ex$/, ""))
  const heightEx = Number((root.attrs.height ?? "").replace(/ex$/, ""))
  if (!Number.isFinite(widthEx) || !Number.isFinite(heightEx) || widthEx <= 0 || heightEx <= 0) return null
  if (widthEx > MAX_MATH_WIDTH_EX) return null
  if (heightEx > (display ? MAX_MATH_DISPLAY_HEIGHT_EX : MAX_MATH_INLINE_HEIGHT_EX)) return null
  if (!root.attrs.viewBox) return null
  return { root, widthEx, heightEx, verticalAlignEx, nodeCount }
}
