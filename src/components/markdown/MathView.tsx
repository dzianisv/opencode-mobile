import { createElement, Fragment, useEffect, useId, useState, type ReactElement, type ReactNode } from "react"
import { PixelRatio, Platform, ScrollView, Text, TouchableOpacity, View } from "react-native"
import * as Clipboard from "expo-clipboard"
import Svg, { Defs, G, Path, Rect, Use } from "react-native-svg"
import { useAppTheme } from "../../hooks/useAppTheme"
import { chunkText } from "../../lib/text-bounds"
import { requestMathMount, type MathResult } from "./math-engine"
import type { MathSvgNode } from "./math-svg"

// Typeset math rendering (issue #361, design docs/latex-math.md).
// MathView is the hook wrapper (theme/PixelRatio/useId, mount-queue
// enqueue + unmount drop); mathViewTree is the pure element builder the
// regression harness drives directly with explicit fontScale/color/idPrefix
// props (the harness RN stub has no PixelRatio).

export interface MathViewProps {
  // Marker props count-views.ts charges on (checked before the code branch).
  mathTex: string
  mathDisplay: boolean
  // Exact source including delimiters (fence body for math fences).
  source: string
  copyMarker?: string
}

const mono = Platform.OS === "ios" ? "Menlo" : "monospace"
const INLINE_FONT_SIZE = 15
const DISPLAY_FONT_SIZE = 17

export function makeMathCopyHandler(source: string, copyMarker?: string): () => Promise<void> {
  return async () => {
    await Clipboard.setStringAsync(copyMarker ? `${source}\n${copyMarker}` : source)
  }
}

function svgNodeElement(node: MathSvgNode, idPrefix: string, key: string): ReactNode {
  const attrs = node.attrs
  const props: Record<string, unknown> = { key }
  if (attrs.id) props.id = `${idPrefix}-${attrs.id}`
  if (attrs.href) props.href = `#${idPrefix}-${attrs.href.slice(1)}`
  if (attrs.d) props.d = attrs.d
  if (attrs.transform) props.transform = attrs.transform
  if (attrs.fill) props.fill = attrs.fill
  if (attrs.stroke) props.stroke = attrs.stroke
  if (attrs["stroke-width"] !== undefined) props.strokeWidth = Number(attrs["stroke-width"])
  if (attrs.x !== undefined) props.x = Number(attrs.x)
  if (attrs.y !== undefined) props.y = Number(attrs.y)
  if (node.tag === "rect") {
    if (attrs.width !== undefined) props.width = Number(attrs.width)
    if (attrs.height !== undefined) props.height = Number(attrs.height)
  }
  const children = node.children.map((child, index) => svgNodeElement(child, idPrefix, `${key}-${index}`))
  switch (node.tag) {
    case "defs":
      return createElement(Defs, props, children)
    case "g":
      return createElement(G, props, children)
    case "path":
      return createElement(Path, props)
    case "use":
      return createElement(Use, props)
    case "rect":
      return createElement(Rect, props)
    default:
      return createElement(G, props, children)
  }
}

export interface MathViewTreeProps {
  tex: string
  source: string
  display: boolean
  result: MathResult | null
  fontScale: number
  color: string
  idPrefix: string
  copyMarker?: string
  copied?: boolean
  onCopyPress?: () => void
}

// Pure builder. result === null is the pre-grant state: source as mono
// text (one <Text> per chunkText chunk), swapped for SVG only when the
// mount queue grants. A failed result keeps that same fallback rendering.
export function mathViewTree(props: MathViewTreeProps): ReactElement {
  const { tex, source, display, result, fontScale, color, idPrefix } = props
  const scale = Math.min(fontScale, 2)
  const copy = props.onCopyPress ?? (() => void makeMathCopyHandler(source, props.copyMarker)())
  const fallbackTexts = chunkText(source).map((chunk, index) =>
    createElement(
      Text,
      {
        key: `fallback-${index}`,
        style: { fontFamily: mono, fontSize: 13, color },
      },
      chunk.length > 0 ? chunk : " ",
    ),
  )

  let body: ReactNode
  if (result?.ok) {
    const { parsed } = result
    const fontSize = display ? DISPLAY_FONT_SIZE : INLINE_FONT_SIZE
    const exPx = (fontSize / 2) * scale
    const width = Math.max(1, parsed.widthEx * exPx)
    const height = Math.max(1, parsed.heightEx * exPx)
    // Baseline: MathJax vertical-align is negative for descent below the
    // text baseline; an inline view's bottom sits on the baseline, so
    // shift down by the descent.
    const descent = Math.max(0, -parsed.verticalAlignEx * exPx)
    const svg = createElement(
      Svg,
      {
        key: "svg",
        width,
        height,
        viewBox: parsed.root.attrs.viewBox,
        color,
        style: display ? undefined : { transform: [{ translateY: descent }] },
        accessibilityRole: "image",
        accessibilityLabel: tex,
        ...(display
          ? {}
          : {
              onLongPress: copy,
              accessibilityActions: [{ name: "copy", label: "Copy formula" }],
              onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => {
                if (event.nativeEvent.actionName === "copy") copy()
              },
            }),
      },
      parsed.root.children.map((child, index) => svgNodeElement(child, idPrefix, `n-${index}`)),
    )
    body = display
      ? createElement(
          ScrollView,
          {
            key: "scroll",
            horizontal: true,
            contentContainerStyle: { flexGrow: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 8 },
          },
          svg,
        )
      : svg
  } else {
    body = display ? createElement(View, { key: "fallback" }, fallbackTexts) : fallbackTexts
  }

  if (!display) {
    // Inline: a fragment of mono fallback Texts or the inline Svg, both
    // nested inside the paragraph <Text> by the transform. A11y props ride
    // on the Svg (typeset) — Android may merge it into the paragraph node,
    // which the design accepts and the harness asserts at element level.
    return createElement(Fragment, { key: "inline" }, body)
  }

  return createElement(
    View,
    {
      key: "block",
      style: { marginVertical: 8 },
      accessibilityRole: "image",
      accessibilityLabel: tex,
    },
    createElement(
      View,
      { key: "header", style: { flexDirection: "row", justifyContent: "flex-end" } },
      createElement(
        TouchableOpacity,
        { key: "copy", onPress: copy, hitSlop: 8, testID: "math-copy-button" },
        createElement(
          Text,
          { key: "copy-label", style: { fontSize: 11, color: "#8b5cf6", fontWeight: "600" } },
          props.copied ? "Copied!" : "Copy",
        ),
      ),
    ),
    body,
  )
}

export function MathView({ mathTex, mathDisplay, source, copyMarker }: MathViewProps) {
  const { isDark } = useAppTheme()
  const [result, setResult] = useState<MathResult | null>(null)
  const [copied, setCopied] = useState(false)
  const rawId = useId()
  const idPrefix = `mjx${rawId.replace(/[^A-Za-z0-9]/g, "")}`

  useEffect(() => {
    setResult(null)
    // Every typeset mount goes through the view-budgeted queue — cache hit,
    // first conversion, and completion swap alike. Unmount drops the
    // not-yet-granted request.
    return requestMathMount(mathTex, mathDisplay, setResult)
  }, [mathTex, mathDisplay])

  const onCopyPress = () => {
    void makeMathCopyHandler(source, copyMarker)().then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const tree = mathViewTree({
    tex: mathTex,
    source,
    display: mathDisplay,
    result,
    fontScale: PixelRatio.getFontScale(),
    color: isDark ? "#e5e5e5" : "#0a0a0a",
    idPrefix,
    copyMarker,
    copied,
    onCopyPress,
  })
  // Inline tree is a fragment wrapper for the harness; render its children
  // directly so the Svg/Texts nest inside the paragraph <Text>.
  if (!mathDisplay) return <>{(tree.props as { children?: ReactNode }).children}</>
  return tree
}

export function MathBlock(props: Omit<MathViewProps, "mathDisplay"> & { mathDisplay?: boolean }) {
  return <MathView {...props} mathDisplay={true} />
}
