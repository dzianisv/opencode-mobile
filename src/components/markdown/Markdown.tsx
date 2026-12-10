import { useAppTheme } from "../../hooks/useAppTheme"
import { cloneElement, isValidElement, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react"
import { View, Text, TouchableOpacity, Platform, type ImageStyle, type StyleProp, type ViewStyle, type TextStyle } from "react-native"
import { useMarkdown, Renderer } from "react-native-marked"
import { useTranslation } from "react-i18next"
import { CodeBlock } from "./CodeBlock"
import { BoundedList } from "./BoundedList"
import { BoundedTable } from "./BoundedTable"
import { MarkdownImage } from "./MarkdownImage"
import { extractSingleUrl, openLink, splitTextWithUrls } from "./links"
import { splitMarkdownChunks } from "../../lib/markdown-chunks"
import { formatSize } from "../../lib/part-caps"
import type { Part } from "../../lib/sdk"
import { chunkText, MAX_INITIAL_VIEWS, MAX_TEXT_CHARS, windowCount } from "../../lib/text-bounds"
import { countBlockViews } from "./count-views"

// react-native-marked's base Renderer hardcodes `selectable` on every plain
// text node it produces (text/strong/em/del/heading/codespan). On Android,
// selectable <Text> nested inside a FlatList row has a long-standing,
// still-unresolved RN bug (facebook/react-native#46999, a reopened
// regression of #28952's fix) where the underlying view's selectable state
// — and, per our own diff-scroll flow (issue #104), its exposure to the
// accessibility tree Maestro/UiAutomator reads from — never gets applied
// correctly. Chat messages here are rendered as rows of the session screen's
// own FlatList (app/session/[id].tsx), so every markdown text node hits
// this. Code content is still copyable via CodeBlock's explicit Copy
// button, so dropping `selectable` on plain text costs little.
// Exported so the key generation can be driven directly (repro/verification
// harness, issue #255) without rendering the component.
export class CustomRenderer extends Renderer {
  // The theme's link style, for nodes the library's Parser never styles as
  // links: a URL inside backticks (codespan) and a bare URL GFM autolink
  // missed (text). The Parser passes the link style to link() itself.
  private linkStyle?: TextStyle
  // Truncation marker for code copies (#331 §3): appended to every code
  // block copy inside a truncated part.
  private copyMarker?: string

  constructor(linkStyle?: TextStyle, copyMarker?: string) {
    super()
    this.linkStyle = linkStyle
    this.copyMarker = copyMarker
  }

  // Base Renderer generates every React key via github-slugger, slugging the
  // same constant string ("react-native-marked-ele") on every call — one new
  // property on the slugger's `occurrences` object per rendered node in a
  // single parse. Past 196,607 nodes Hermes throws RangeError "Property
  // storage exceeds 196607 properties" (issue #255, Sentry
  // OPENCODE-MOBILE-Q). Keys only need to be unique within a parse, so use
  // a cheap counter instead: no per-node storage, no limit to hit. Every
  // base method (list/link/image/table/code/paragraph/...) calls
  // `this.getKey()`, so this one override covers all of them. The renderer
  // is created fresh per `children` value (below), so the counter restarts
  // per parse and keys stay stable for a given value.
  private keyCounter = 0

  getKey(): string {
    return `markdown-key-${this.keyCounter++}`
  }

  // Bounded rendering (issue #335): no string reaches a <Text> longer than
  // MAX_TEXT_CHARS, and no <Text> wraps more than MAX_TEXT_CHARS of visible
  // text in total. Nested <Text> spans do NOT bound Android measure cost —
  // the outer ReactTextView still line-breaks every span together — so
  // bounding has to happen by splitting into sibling <Text> views, each
  // measured on its own. Split rendering is lossless (chunkText), so prose
  // needs no expand tap: every chunk renders, only the measure is split.
  // Content at or under the cap renders exactly as before (one <Text>),
  // so ordinary messages are unchanged.
  private plainText(children: string | ReactNode[], styles?: StyleProp<TextStyle>): ReactNode {
    if (typeof children === "string") {
      if (children.length <= MAX_TEXT_CHARS) {
        return (
          <Text key={this.getKey()} style={styles}>
            {children}
          </Text>
        )
      }
      return chunkText(children).map((chunk) => (
        <Text key={this.getKey()} style={styles}>
          {chunk}
        </Text>
      ))
    }
    return this.boundedText(children, styles)
  }

  // Wrap already-rendered inline children (the Parser's paragraph wrapper
  // calls text() with an array) in one <Text> when their total visible text
  // fits the cap; otherwise split them into sibling <Text> bins of at most
  // MAX_TEXT_CHARS each. Elements that straddle a bin boundary are cloned
  // per bin, so inline styling and link press handlers survive the split.
  private boundedText(children: ReactNode[], styles?: StyleProp<TextStyle>): ReactNode {
    const bins = this.binLeaves(children.flatMap((child) => this.splitNode(child)))
    if (bins.length <= 1) {
      return (
        <Text key={this.getKey()} style={styles}>
          {children}
        </Text>
      )
    }
    return bins.map((bin) => (
      <Text key={this.getKey()} style={styles}>
        {bin}
      </Text>
    ))
  }

  // Split a rendered node into pieces whose visible text is each at most
  // MAX_TEXT_CHARS. Strings chunk directly; elements clone per piece with
  // their props (style, onPress, accessibility) preserved. Non-text leaves
  // (images) pass through with zero text length.
  private splitNode(node: ReactNode): ReactNode[] {
    if (typeof node === "string") {
      return node.length <= MAX_TEXT_CHARS ? [node] : chunkText(node)
    }
    if (Array.isArray(node)) {
      return node.flatMap((child) => this.splitNode(child))
    }
    if (isValidElement(node)) {
      const element = node as ReactElement<{ children?: ReactNode }>
      const kids = element.props.children
      if (typeof kids === "string") {
        if (kids.length <= MAX_TEXT_CHARS) return [node]
        return chunkText(kids).map((chunk) => cloneElement(element, { key: this.getKey() }, chunk))
      }
      if (Array.isArray(kids)) {
        const bins = this.binLeaves(kids.flatMap((kid) => this.splitNode(kid)))
        if (bins.length <= 1) return [node]
        return bins.map((bin) => cloneElement(element, { key: this.getKey() }, bin))
      }
      return [node]
    }
    return [node]
  }

  // Group split leaves into bins of at most MAX_TEXT_CHARS visible chars.
  // Every leaf is already within the cap (splitNode guarantees it), so a
  // bin never overflows: a leaf that would cross the cap starts a new bin.
  private binLeaves(leaves: ReactNode[]): ReactNode[][] {
    const bins: ReactNode[][] = []
    let bin: ReactNode[] = []
    let binLength = 0
    for (const leaf of leaves) {
      const length = this.visibleTextLength(leaf)
      if (binLength > 0 && binLength + length > MAX_TEXT_CHARS) {
        bins.push(bin)
        bin = []
        binLength = 0
      }
      bin.push(leaf)
      binLength += length
    }
    if (bin.length > 0) bins.push(bin)
    return bins
  }

  private visibleTextLength(node: ReactNode): number {
    if (typeof node === "string") return node.length
    if (typeof node === "number") return String(node).length
    if (Array.isArray(node)) return node.reduce((sum, child) => sum + this.visibleTextLength(child), 0)
    if (isValidElement(node)) {
      return this.visibleTextLength((node as ReactElement<{ children?: ReactNode }>).props.children)
    }
    return 0
  }

  code(text: string, language?: string, containerStyle?: ViewStyle, _textStyle?: TextStyle) {
    return (
      <View key={this.getKey()} style={containerStyle}>
        <CodeBlock code={text} language={language} copyMarker={this.copyMarker} />
      </View>
    )
  }

  // Bounded table/list rendering (issue #345): the base Renderer's
  // MDTable/MDList mount every row/item eagerly, so one table or list block
  // alone can mount thousands of views in a single commit — the
  // mount/detach batch behind Sentry OPENCODE-MOBILE-17. BoundedTable /
  // BoundedList window the count with expand affordances (lossless, #21).
  table(header: ReactNode[][], rows: ReactNode[][][], tableStyle?: ViewStyle, rowStyle?: ViewStyle, cellStyle?: ViewStyle) {
    return <BoundedTable key={this.getKey()} header={header} rows={rows} tableStyle={tableStyle} rowStyle={rowStyle} cellStyle={cellStyle} />
  }

  list(ordered: boolean, li: ReactNode[], listStyle?: ViewStyle, textStyle?: TextStyle, startIndex?: number) {
    return <BoundedList key={this.getKey()} ordered={ordered} li={li} listStyle={listStyle} textStyle={textStyle} startIndex={startIndex} />
  }

  text(text: string | ReactNode[], styles?: TextStyle): ReactNode {
    // A bare URL GFM autolink missed (trailing punctuation, www. without
    // scheme — issue #284) arrives here as a raw string: split it out as a
    // link node instead of leaving it inert. The Parser also calls text()
    // with an already-rendered array (paragraph wrapper) — pass that through
    // untouched, its link tokens are already link nodes.
    if (typeof text !== "string") return this.plainText(text, styles)
    const segments = splitTextWithUrls(text)
    if (!segments.some((segment) => segment.url)) return this.plainText(text, styles)
    // Plain and URL segments both route through the bounded paths, so a
    // long segment on either side of a URL is chunked like any other text.
    return segments.flatMap((segment) => {
      const node = segment.url ? this.link(segment.text, segment.url, this.linkStyle) : this.plainText(segment.text, styles)
      return Array.isArray(node) ? node : [node]
    })
  }

  // Own link handling instead of inheriting the library default (issue
  // #284): same purple link style and accessibilityRole, but the press goes
  // through openLink — canOpenURL guard with an open/copy fallback — and the
  // node is NOT selectable. Selectable <Text> nested in a FlatList row is
  // unreliable on Android (RN#46999, see the header comment), and a link
  // that only selects is a link that never opens.
  link(children: string | ReactNode[], href: string, styles?: TextStyle, _title?: string): ReactNode {
    const makeLink = (kids: ReactNode): ReactNode => (
      <Text key={this.getKey()} style={styles} accessibilityRole="link" accessibilityHint="Opens in a new window" onPress={() => openLink(href)}>
        {kids}
      </Text>
    )
    // Bounded like plain text (issue #335): long link text splits into
    // sibling link <Text>s, each carrying the full href and the same press
    // handler, so every chunk stays tappable and opens the whole URL.
    if (typeof children === "string") {
      if (children.length <= MAX_TEXT_CHARS) return makeLink(children)
      return chunkText(children).map((chunk) => makeLink(chunk))
    }
    const bins = this.binLeaves(children.flatMap((child) => this.splitNode(child)))
    if (bins.length <= 1) return makeLink(children)
    return bins.map((bin) => makeLink(bin))
  }

  // The base Renderer routes escape/html through its selectable getTextNode
  // (verified in react-native-marked 8.0.0's Renderer.tsx: both delegate to
  // getTextNode), which would leave two unbounded, selectable leaf sites
  // outside the bound above. Route them through plainText like every other
  // leaf. br() gets the same treatment so its "\n" node is not selectable
  // either; it is one character, so the bound itself is not at stake there.
  escape(text: string, styles?: TextStyle): ReactNode {
    return this.plainText(text, styles)
  }

  html(text: string | ReactNode[], styles?: TextStyle): ReactNode {
    return this.plainText(text, styles)
  }

  br(): ReactNode {
    return this.plainText("\n", {})
  }

  strong(children: string | ReactNode[], styles?: TextStyle): ReactNode {
    return this.plainText(children, styles)
  }

  em(children: string | ReactNode[], styles?: TextStyle): ReactNode {
    return this.plainText(children, styles)
  }

  del(children: string | ReactNode[], styles?: TextStyle): ReactNode {
    return this.plainText(children, styles)
  }

  heading(text: string | ReactNode[], styles?: TextStyle): ReactNode {
    return this.plainText(text, styles)
  }

  codespan(text: string, styles?: TextStyle): ReactNode {
    // A URL in backticks lexes as a codespan, not a link — the screenshot
    // case in #284. A span that IS a single URL renders as a link (link
    // style + the link() press path), not an inert code box. Anything else
    // keeps the code styling and stays inert; fenced code blocks (code(),
    // above) are untouched.
    const url = extractSingleUrl(text)
    if (url) return this.link(text, url, this.linkStyle)
    return this.plainText(text, [styles, { fontStyle: "normal", fontWeight: "normal" }])
  }

  image(uri: string, alt?: string, style?: ImageStyle, title?: string): ReactNode {
    // .svg keeps the library's MDSvg — its fetch effect is already scoped
    // to [uri], so it does not loop.
    if (uri.endsWith(".svg")) return super.image(uri, alt, style, title)
    // Non-SVG images must NOT use the library's MDImage: its size-fetch
    // effect has no dependency array, so it refetches and setStates after
    // every render — an unbounded re-render loop that trips React's
    // "Maximum update depth exceeded" guard (issue #262, Sentry S/T).
    // MarkdownImage is the same rendering with the fetch scoped to [uri].
    return <MarkdownImage key={this.getKey()} uri={uri} alt={alt || title} style={style} />
  }
}

const mono = Platform.OS === "ios" ? "Menlo" : "monospace"

// Exported so the regression tests assert the real shipped styles instead
// of a hardcoded copy that drifts (issue #292).
export const lightTheme = {
  text: { color: "#0a0a0a", fontSize: 15, lineHeight: 22 },
  paragraph: { marginTop: 0, marginBottom: 8 },
  h1: { fontSize: 22, fontWeight: "700" as const, color: "#0a0a0a", marginBottom: 8, marginTop: 12 },
  h2: { fontSize: 19, fontWeight: "600" as const, color: "#0a0a0a", marginBottom: 6, marginTop: 10 },
  h3: { fontSize: 16, fontWeight: "600" as const, color: "#0a0a0a", marginBottom: 4, marginTop: 8 },
  link: { color: "#8b5cf6" },
  blockquote: {
    backgroundColor: "transparent",
    borderLeftWidth: 3,
    borderLeftColor: "#d1d5db",
    paddingLeft: 12,
    paddingVertical: 2,
    marginVertical: 4,
  },
  code: {
    backgroundColor: "#e8e5f0",
    color: "#6d28d9",
    fontFamily: mono,
    fontSize: 13,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  codespan: {
    // #292: subtle neutral gray fill, no outline — the previous pale
    // lavender (#e8e5f0) read as a white box against the assistant bubble
    // (#f0f0ff). No borderWidth is set by the library default either; the
    // explicit 0 pins the no-outline requirement.
    backgroundColor: "#e8e8e8",
    color: "#6d28d9",
    fontFamily: mono,
    fontSize: 13,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 3,
    borderWidth: 0,
  },
  list: { marginBottom: 4 },
  li: { marginBottom: 2 },
  hr: { backgroundColor: "#e5e5e5", height: 1, marginVertical: 12 },
  strong: { fontWeight: "700" as const },
  em: { fontStyle: "italic" as const },
  strikethrough: { textDecorationLine: "line-through" as const },
  image: { borderRadius: 8 },
}

export const darkTheme = {
  ...lightTheme,
  text: { ...lightTheme.text, color: "#e5e5e5" },
  h1: { ...lightTheme.h1, color: "#ffffff" },
  h2: { ...lightTheme.h2, color: "#ffffff" },
  h3: { ...lightTheme.h3, color: "#ffffff" },
  link: { color: "#a78bfa" },
  blockquote: {
    ...lightTheme.blockquote,
    borderLeftColor: "#4a4a5a",
  },
  code: {
    ...lightTheme.code,
    backgroundColor: "#2a2040",
    color: "#c4b5fd",
  },
  codespan: {
    ...lightTheme.codespan,
    backgroundColor: "#333333",
    color: "#c4b5fd",
    borderWidth: 0,
  },
  hr: { ...lightTheme.hr, backgroundColor: "#2a2a2a" },
}

export const amoledTheme = {
  ...darkTheme,
  blockquote: { ...darkTheme.blockquote, borderLeftColor: "#1a1a1a" },
  code: { ...darkTheme.code, backgroundColor: "#0a0a0a" },
  codespan: { ...darkTheme.codespan, backgroundColor: "#0a0a0a" },
  hr: { ...darkTheme.hr, backgroundColor: "#1a1a1a" },
}

// Re-exported so the regression tests drive the real counter the
// windowing below uses (implementation: ./count-views).
export { countBlockViews } from "./count-views"

interface Props {
  children: string
  // True while the message is still streaming. A live message renders in
  // full: generation-rate commits add a few views each, and windowing the
  // tail the user is watching would hide it. The mount-batch risk (#345)
  // is a completed message mounting/recycling at once, which the windows
  // below bound.
  live?: boolean
  // Byte-bound truncation affordance (#331 §3): when the part was
  // truncated, the head renders as markdown, then a marker row with a
  // Load-full action, then the retained tail as plain text.
  truncated?: Part["truncated"]
  partID?: string
  onLoadFull?: (partID: string) => void
  // Failed-hydration note (#331 fold-in): renders in the marker row when
  // Load full could not fetch this part.
  couldntLoad?: boolean
}

// One fence-aware markdown chunk (#331 §3). react-native-marked's default
// <RNMarkdown> export renders blocks inside a FlatList; chat messages are
// rendered inside app/session/[id].tsx's own *inverted* FlatList — nesting
// one VirtualizedList inside another is a known React Native footgun where
// the inner list's content can fail to lay out (issue #104), so the parsed
// blocks render directly with the useMarkdown hook instead.
function MarkdownChunk({
  text,
  theme,
  isDark,
  copyMarker,
  live,
  resetKey,
}: {
  text: string
  theme: typeof lightTheme
  isDark: boolean
  copyMarker?: string
  live?: boolean
  resetKey?: string
}) {
  // Scoping the renderer to `text` restarts the key counter per parse, so
  // keys are deterministic (and stable) for a given value, while
  // re-renders with an unchanged value stay memoized instead of creating
  // a new renderer (see CustomRenderer.getKey, issue #255).
  const renderer = useMemo(() => new CustomRenderer(theme.link, copyMarker), [text, theme.link, copyMarker])
  const elements = useMarkdown(text, {
    renderer,
    styles: theme,
    colorScheme: isDark ? "dark" : "light",
  })
  const [windows, setWindows] = useState(1)
  // Units shown while live stay shown when the stream completes, so the
  // content the user just watched arrive never collapses under them. A
  // later remount (list recycle) starts windowed again.
  const liveUnits = useRef(0)

  useEffect(() => {
    setWindows(1)
    liveUnits.current = 0
  }, [resetKey])

  // Bounded mount batch (issue #345, Sentry OPENCODE-MOBILE-17) inside
  // this byte-capped chunk (#331): every block used to mount in one
  // commit — 2,000 paragraphs mounted 6,000 views at once, and detaching
  // the row cost the same batch. Blocks now window by view budget: the
  // first MAX_INITIAL_VIEWS views mount, each "Show more" tap mounts
  // another window. Lossless (#21): every block stays reachable; Copy
  // paths read raw strings, never this rendering. A single block
  // costlier than the budget (a blockquote wrapping thousands of
  // paragraphs) flattens into its child blocks as window units, so no
  // unit can mount an unbounded batch by itself; only such oversized
  // wrappers lose their wrapper styling.
  const units = useMemo(() => {
    const flatten = (nodes: ReactNode[]): ReactNode[] =>
      nodes.flatMap((node) => {
        if (countBlockViews(node) <= MAX_INITIAL_VIEWS) return [node]
        // Nested arrays (a paragraph's bounded Text bins arrive as one
        // array child) split into their items.
        if (Array.isArray(node)) return flatten(node)
        if (!isValidElement(node)) return [node]
        const kids = (node as ReactElement<{ children?: ReactNode }>).props.children
        if (Array.isArray(kids) && kids.length > 1) return flatten(kids)
        // Descend single-child wrapper chains (a paragraph wrapping its
        // bounded Text bins) until a splittable level is found.
        if (isValidElement(kids)) return flatten([kids])
        if (Array.isArray(kids) && kids.length === 1) return flatten(kids)
        return [node]
      })
    return flatten(elements)
  }, [elements])
  const costs = useMemo(() => units.map((unit) => countBlockViews(unit)), [units])
  if (live) liveUnits.current = units.length
  const shownUnits = live ? units.length : Math.max(windowCount(costs, MAX_INITIAL_VIEWS, windows), Math.min(liveUnits.current, units.length))
  const remainingUnits = units.length - shownUnits

  return (
    <>
      {units.slice(0, shownUnits)}
      {remainingUnits > 0 && (
        <TouchableOpacity
          style={{ paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" }}
          onPress={() => setWindows((w) => w + 1)}
          testID="markdown-show-more"
          hitSlop={8}
        >
          <Text style={{ fontSize: 12, color: isDark ? "#a78bfa" : "#8b5cf6", fontWeight: "600" }}>Show more</Text>
        </TouchableOpacity>
      )}
    </>
  )
}

// 32 Ki chunks (design cap is <=128 Ki): first-chunk parse+render is
// the 30 MiB text leg's 30 s bound on emulator-class hardware.
const CHUNK_CAP = 32 * 1024
const TAIL_LINE_STEP = 40

// Retained tail as bounded line blocks (#331 §3): last 100 lines first
// (+100 per tap revealing earlier lines), so the tail's end is
// reachable without mounting thousands of lines at once.
function TailText({ text, theme, partID }: { text: string; theme: typeof lightTheme; partID?: string }) {
  const { t } = useTranslation()
  const [visibleLines, setVisibleLines] = useState(TAIL_LINE_STEP)
  const [mountedRows, setMountedRows] = useState(TAIL_LINE_STEP)
  const lines = text.split("\n")
  const shown = lines.slice(lines.length - visibleLines)
  // Bounded mount batch (#345) inside the #331 tail window: rows
  // (line × chunk) mount from the end in batches of TAIL_LINE_STEP, so a
  // retained mega-line cannot mount hundreds of chunk Texts in one
  // commit. The tail's end is always in the first batch.
  const rows = shown.flatMap((line, idx) => chunkText(line).map((chunk, chunkIdx) => ({ chunk, idx, chunkIdx })))
  const mounted = rows.slice(rows.length - mountedRows)
  const hasMoreRows = rows.length > mountedRows
  return (
    <View>
      {(lines.length > visibleLines || hasMoreRows) && (
        <TouchableOpacity
          onPress={() => {
            if (hasMoreRows) {
              setMountedRows((n) => n + TAIL_LINE_STEP)
            } else {
              setVisibleLines((n) => n + TAIL_LINE_STEP)
              setMountedRows((n) => n + TAIL_LINE_STEP)
            }
          }}
          hitSlop={8}
          testID={partID ? `markdown-tail-more-${partID}` : undefined}
        >
          <Text style={{ color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingVertical: 6 }}>
            {t("session.showMore")}
          </Text>
        </TouchableOpacity>
      )}
      {mounted.map(({ chunk, idx, chunkIdx }) => (
        // Bounded measure (#335) inside the #331 tail window: each line
        // renders as lossless chunks so no single Text measures more
        // than MAX_TEXT_CHARS, however long the retained line is.
        <Text key={`${idx}-${chunkIdx}`} style={theme.text} selectable={Platform.OS === "ios"}>
          {chunk.length > 0 ? chunk : " "}
        </Text>
      ))}
    </View>
  )
}

export function Markdown({ children, truncated, partID, onLoadFull, live, couldntLoad }: Props) {
  const { t } = useTranslation()
  const { isDark, isAmoled } = useAppTheme()
  const theme = isAmoled ? amoledTheme : isDark ? darkTheme : lightTheme

  const text = children ?? ""
  const headChars = truncated && !truncated.stub ? truncated.headChars : undefined
  const head = headChars !== undefined ? text.slice(0, Math.min(headChars, text.length)) : text
  const tail = headChars !== undefined && headChars < text.length ? text.slice(headChars) : ""

  // Render cap (#331 §3): fence-aware chunks of at most 128 Ki chars,
  // revealed progressively. Follow mode auto-advances while a streaming
  // part grows; a manual Show-more disables follow until the truncation
  // signature or part changes.
  const chunks = useMemo(() => splitMarkdownChunks(head, CHUNK_CAP), [head])
  const [visible, setVisible] = useState(1)
  const followRef = useRef(true)
  const signature = `${partID ?? ""}:${truncated?.originalBytes ?? 0}:${truncated?.headChars ?? -1}:${truncated?.stub ? 1 : 0}`
  const signatureRef = useRef(signature)
  const chunkCountRef = useRef(chunks.length)
  const liveChunks = useRef(0)

  useEffect(() => {
    if (signatureRef.current !== signature) {
      // Hydration / part swap: follow re-arms, reveal restarts.
      signatureRef.current = signature
      followRef.current = true
      chunkCountRef.current = chunks.length
      setVisible(1)
      return
    }
    // Follow mode: auto-advance only when a streaming part grows past
    // the chunk count seen at mount / last reveal.
    if (followRef.current && chunks.length > chunkCountRef.current) {
      setVisible(chunks.length)
    }
    chunkCountRef.current = chunks.length
  }, [chunks.length, signature])

  if (!text.trim() && !truncated) return null

  const copyMarker = truncated ? t("session.partTruncatedCopy", { size: formatSize(truncated.originalBytes) }) : undefined
  // Live retention (#345): chunks shown while streaming stay shown when
  // the stream completes; the follow-mode reveal above covers callers
  // that do not pass `live`.
  if (live) liveChunks.current = chunks.length
  const shownCount = live ? chunks.length : Math.max(Math.max(1, visible), Math.min(liveChunks.current, chunks.length))
  const shown = chunks.slice(0, shownCount)

  return (
    <View style={{ backgroundColor: "transparent" }}>
      {shown.map((chunk, i) => (
        <MarkdownChunk key={i} text={chunk} theme={theme} isDark={isDark} copyMarker={copyMarker} live={live} resetKey={signature} />
      ))}
      {shownCount < chunks.length && (
        <TouchableOpacity
          onPress={() => {
            followRef.current = false
            setVisible(shownCount + 1)
          }}
          hitSlop={8}
          testID={partID ? `markdown-show-more-${partID}` : undefined}
        >
          <Text style={{ color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingVertical: 6 }}>
            {t("session.showMore")}
          </Text>
        </TouchableOpacity>
      )}
      {truncated && (
        <View
          testID={partID ? `part-truncated-${partID}` : undefined}
          style={{
            marginVertical: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: isDark ? "#404040" : "#d4d4d4",
            backgroundColor: isDark ? "#1a1a1a" : "#fafafa",
          }}
        >
          <Text style={{ color: isDark ? "#d4d4d4" : "#525252", fontSize: 13 }}>
            {t("session.partTruncated", { size: formatSize(truncated.originalBytes) })}
          </Text>
          {partID && onLoadFull && (
            <TouchableOpacity onPress={() => onLoadFull(partID)} hitSlop={8} testID={`part-load-full-${partID}`}>
              <Text style={{ color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingTop: 6 }}>
                {t("session.loadFull")}
              </Text>
            </TouchableOpacity>
          )}
          {couldntLoad && (
            <Text
              testID={partID ? `part-couldnt-load-${partID}` : undefined}
              style={{ color: isDark ? "#d4d4d4" : "#525252", fontSize: 13 }}
            >
              {t("session.couldntLoadPart")}
            </Text>
          )}
        </View>
      )}
      {tail.length > 0 && <TailText text={tail} theme={theme} partID={partID} />}
    </View>
  )
}
