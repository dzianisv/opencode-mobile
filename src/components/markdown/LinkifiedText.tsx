import { useState, type ReactNode } from "react"
import { Text, TouchableOpacity, type StyleProp, type TextStyle } from "react-native"
import { openLink, splitTextWithUrls } from "./links"
import { chunkText, MAX_INITIAL_CHUNKS, MAX_TEXT_CHARS } from "../../lib/text-bounds"

interface Props {
  text: string
  style?: StyleProp<TextStyle>
  selectable?: boolean
  isDark?: boolean
}

// Plain-text surfaces (user messages) have no markdown renderer, so a bare
// URL in them was inert text. Same link treatment as Markdown (issue #284):
// split the text on URLs and render each URL as a tappable link node.
//
// Bounded measure (issue #335): the whole message used to render as one
// <Text> (or one outer <Text> wrapping every segment), so a long user
// message was one full-string measure on the main thread. Segments are now
// chunked to at most MAX_TEXT_CHARS and grouped into bins of at most
// MAX_TEXT_CHARS total; each bin is one <Text> with the segment spans
// inline inside it, and bins stack as siblings. A message at or under the
// cap is a single bin and renders exactly as before. Link chunks each
// carry the segment's full URL, so every chunk of a long URL stays
// tappable and opens the whole address.
export function LinkifiedText({ text, style, selectable, isDark }: Props) {
  const [windows, setWindows] = useState(1)
  const segments = splitTextWithUrls(text)

  // Flatten segments into bounded spans: plain chunks and link chunks, each
  // at most MAX_TEXT_CHARS, in original order.
  const spans: Array<{ text: string; url?: string }> = []
  for (const segment of segments) {
    for (const chunk of chunkText(segment.text)) {
      spans.push({ text: chunk, url: segment.url })
    }
  }

  // Group spans into bins whose total text fits the cap. Nested spans do
  // not bound measure (the outer Text line-breaks them together), so the
  // bin — not the span — is the unit that has to stay bounded.
  const bins: Array<Array<{ text: string; url?: string }>> = []
  let bin: Array<{ text: string; url?: string }> = []
  let binLength = 0
  for (const span of spans) {
    if (binLength > 0 && binLength + span.text.length > MAX_TEXT_CHARS) {
      bins.push(bin)
      bin = []
      binLength = 0
    }
    bin.push(span)
    binLength += span.text.length
  }
  if (bin.length > 0) bins.push(bin)

  const renderBin = (binSpans: Array<{ text: string; url?: string }>, binIndex: number): ReactNode => (
    <Text key={binIndex} style={style} selectable={selectable}>
      {binSpans.map((span, index) => {
        if (!span.url) return <Text key={index}>{span.text}</Text>
        const url = span.url
        return (
          <Text
            key={index}
            style={{ color: isDark ? "#a78bfa" : "#8b5cf6" }}
            accessibilityRole="link"
            accessibilityHint="Opens in a new window"
            onPress={() => openLink(url)}
          >
            {span.text}
          </Text>
        )
      })}
    </Text>
  )

  if (bins.length <= 1) return renderBin(bins[0] ?? [{ text }], 0)
  // Bounded mount batch (issue #345): a huge pasted prompt mounted every
  // bin in one commit. Bins now window like the other prose surfaces —
  // MAX_INITIAL_CHUNKS initially, each "Show more" tap mounts another
  // window. Lossless: every bin stays reachable.
  const visibleBins = bins.slice(0, MAX_INITIAL_CHUNKS * windows)
  return (
    <>
      {visibleBins.map((binSpans, index) => renderBin(binSpans, index))}
      {visibleBins.length < bins.length && (
        <TouchableOpacity onPress={() => setWindows((w) => w + 1)} testID="linkified-show-more" hitSlop={8}>
          <Text style={{ fontSize: 12, color: isDark ? "#a78bfa" : "#8b5cf6", fontWeight: "600" }}>Show more</Text>
        </TouchableOpacity>
      )}
    </>
  )
}
