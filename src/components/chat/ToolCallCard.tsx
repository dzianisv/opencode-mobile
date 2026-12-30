import { useAppTheme } from "../../hooks/useAppTheme"
import { useState, useCallback } from "react"
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Platform } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import type { Part } from "../../lib/sdk"
import { boundedStringify, displaySliceParts, displaySliceToolOutput, formatSize } from "../../lib/part-caps"
import { boundForDisplay, chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_LIST_ITEMS } from "../../lib/text-bounds"
import { DiffView } from "./DiffView"

const TOOL_ICONS: Record<string, string> = {
  read: "glasses-outline",
  list: "list-outline",
  glob: "search-outline",
  grep: "search-outline",
  webfetch: "globe-outline",
  edit: "code-slash-outline",
  write: "create-outline",
  apply_patch: "git-merge-outline",
  bash: "terminal-outline",
  task: "git-branch-outline",
  todowrite: "checkbox-outline",
  todoread: "checkbox-outline",
  question: "chatbubble-ellipses-outline",
  codesearch: "search-outline",
  websearch: "globe-outline",
}

const mono = Platform.OS === "ios" ? "Menlo" : "monospace"

function statusColor(status: string): string {
  if (status === "completed") return "#22c55e"
  if (status === "error") return "#ef4444"
  if (status === "running") return "#f59e0b"
  return "#888888"
}

// --- Tool-specific detail renderers ---
// Render caps composed (#331 §3 + #335): #331's display slices decide
// the reveal window for tool bodies; #335's per-Text bounds decide the
// measure inside it (chunked lines, bounded meta inputs). Meta sites
// (file, URL, pattern, title, error) keep boundForDisplay inputs —
// numberOfLines alone does not bound measure cost, since a single line
// still has to be line-broken before it can be ellipsized. Full tool
// input/output stays reachable through the message selection sheet.

// Display slice (#331 §3): every tool string renders at most 64 Ki
// chars (head 32 + marker + tail 32); the marker names the truncation.
// The slice replaces the old numberOfLines caps on detail texts: the
// retained tail must stay reachable, not ellipsized away.
function useDisplaySlice(): (text: string) => string {
  const { t } = useTranslation()
  return (text: string) => displaySliceToolOutput(text, t("session.toolOutputTruncated", { size: formatSize(text.length) }))
}

// Bounded line rendering for sliced tool strings (#331 §3): head shows
// its first 100 lines (+100 per tap), tail shows its last 100 lines
// (+100 per tap revealing earlier lines), so both ends of a 64 Ki
// slice are reachable without mounting thousands of lines at once.
const LINE_STEP = 100

function LineBlock({ lines, isDark }: { lines: string[]; isDark: boolean }) {
  return (
    <>
      {lines.map((line, idx) =>
        // Bounded measure (#335): each line renders as lossless chunks
        // so no single Text measures more than MAX_TEXT_CHARS.
        chunkText(line).map((chunk, chunkIdx) => (
          <Text key={`${idx}-${chunkIdx}`} style={[s.codePre, isDark && s.codePteDark]} selectable>
            {chunk.length > 0 ? chunk : " "}
          </Text>
        )),
      )}
    </>
  )
}

function SlicedText({ text, isDark }: { text: string; isDark: boolean }) {
  const { t } = useTranslation()
  const [headLines, setHeadLines] = useState(20)
  const [tailLines, setTailLines] = useState(40)
  const marker = t("session.toolOutputTruncated", { size: formatSize(text.length) })
  const parts = displaySliceParts(text, marker)
  const showMore = (onPress: () => void) => (
    <TouchableOpacity onPress={onPress} hitSlop={8}>
      <Text style={s.loadText}>{t("session.showMore")}</Text>
    </TouchableOpacity>
  )
  if (!parts) {
    const lines = text.split("\n")
    return (
      <>
        <LineBlock lines={lines.slice(0, headLines)} isDark={isDark} />
        {lines.length > headLines && showMore(() => setHeadLines((n) => n + LINE_STEP))}
      </>
    )
  }
  const head = parts.head.split("\n")
  const tail = parts.tail.split("\n")
  return (
    <>
      <LineBlock lines={head.slice(0, headLines)} isDark={isDark} />
      {head.length > headLines && showMore(() => setHeadLines((n) => n + LINE_STEP))}
      <Text style={[s.codePre, isDark && s.codePteDark]} selectable>
        {parts.marker}
      </Text>
      {tail.length > tailLines && showMore(() => setTailLines((n) => n + LINE_STEP))}
      <LineBlock lines={tail.slice(tail.length - tailLines)} isDark={isDark} />
    </>
  )
}


function BashDetail({ input, output, isDark }: { input: unknown; output: unknown; isDark: boolean }) {
  const cmd = typeof input === "object" && input !== null ? (input as Record<string, unknown>).command : undefined
  const out = typeof output === "string" ? output : undefined
  const [cmdWindows, setCmdWindows] = useState(1)
  // Bounded measure (#335) with a stepped reveal (#331 + #345): the
  // command renders as lossless chunks — the "$ " prompt on the first
  // chunk — at most MAX_INITIAL_CHUNKS initially, one more window per
  // tap, so no tap mounts an unbounded batch. Chunking is lossless; the
  // full command also stays reachable through the selection sheet.
  const cmdChunks = typeof cmd === "string" ? chunkText(cmd) : []
  const visibleCmdChunks = cmdChunks.slice(0, MAX_INITIAL_CHUNKS * cmdWindows)
  return (
    <View style={s.detailSection}>
      {typeof cmd === "string" && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark]}>
          {visibleCmdChunks.map((chunk, index) => (
            <Text key={index} style={[s.codePre, isDark && s.codePteDark]} selectable>
              {index === 0 ? <Text style={s.codePrompt}>$ </Text> : null}
              {chunk}
            </Text>
          ))}
          {visibleCmdChunks.length < cmdChunks.length && (
            <TouchableOpacity onPress={() => setCmdWindows((w) => w + 1)} testID="tool-bash-cmd-expand" hitSlop={8}>
              <Text style={[s.showMore, isDark && s.showMoreDark]}>Show more</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
      {out !== undefined && out.length > 0 && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark, { marginTop: 6 }]}>
          <SlicedText text={out} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function ReadDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const file = typeof input === "object" && input !== null ? (input as Record<string, unknown>).filePath : undefined
  const offset = typeof input === "object" && input !== null ? (input as Record<string, unknown>).offset : undefined
  const limit = typeof input === "object" && input !== null ? (input as Record<string, unknown>).limit : undefined
  const range = offset || limit ? ` (${offset || 0}..${limit || "end"})` : ""
  return (
    <View style={s.detailSection}>
      {typeof file === "string" && (
        <Text style={[s.detailFile, isDark && s.detailFileDark]} selectable numberOfLines={2}>
          {boundForDisplay(file, 1000)}
          {range}
        </Text>
      )}
    </View>
  )
}

function WriteDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const file = typeof input === "object" && input !== null ? (input as Record<string, unknown>).filePath : undefined
  const rawContent = typeof input === "object" && input !== null ? (input as Record<string, unknown>).content : undefined
  const content = typeof rawContent === "string" ? rawContent : undefined
  return (
    <View style={s.detailSection}>
      {typeof file === "string" && (
        <Text style={[s.detailFile, isDark && s.detailFileDark]} selectable numberOfLines={2}>
          {boundForDisplay(file, 1000)}
        </Text>
      )}
      {typeof content === "string" && content.length > 0 && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark, { marginTop: 6 }]}>
          <SlicedText text={content} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function EditDetail({ input, output, isDark }: { input: unknown; output: unknown; isDark: boolean }) {
  const slice = useDisplaySlice()
  const file = typeof input === "object" && input !== null ? (input as Record<string, unknown>).filePath : undefined
  const old = typeof input === "object" && input !== null ? (input as Record<string, unknown>).oldString : undefined
  const replacement =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>).newString : undefined

  // If we have old/new strings, show as diff (inputs display-sliced,
  // #331 §3 — the diff computation itself is bounded by the slice).
  if (typeof old === "string" && typeof replacement === "string") {
    return (
      <View style={s.detailSection}>
        {typeof file === "string" && (
          <Text style={[s.detailFile, isDark && s.detailFileDark]} selectable numberOfLines={2}>
            {boundForDisplay(file, 1000)}
          </Text>
        )}
        <DiffView before={slice(old)} after={slice(replacement)} isDark={isDark} />
      </View>
    )
  }

  // Fallback: show raw output
  const text = typeof output === "string" ? output : boundedStringify(output)
  return (
    <View style={s.detailSection}>
      {typeof file === "string" && (
        <Text style={[s.detailFile, isDark && s.detailFileDark]} selectable numberOfLines={2}>
          {boundForDisplay(file, 1000)}
        </Text>
      )}
      {text && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark, { marginTop: 6 }]}>
          <SlicedText text={text} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function PatchDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const rawPatch = typeof input === "object" && input !== null ? (input as Record<string, unknown>).patch : undefined
  const patch = typeof rawPatch === "string" ? rawPatch : undefined
  return (
    <View style={s.detailSection}>
      {typeof patch === "string" && patch.length > 0 && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark]}>
          <SlicedText text={patch} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function GlobGrepDetail({ input, output, isDark }: { input: unknown; output: unknown; isDark: boolean }) {
  const { t } = useTranslation()
  const pattern = typeof input === "object" && input !== null ? (input as Record<string, unknown>).pattern : undefined
  const path = typeof input === "object" && input !== null ? (input as Record<string, unknown>).path : undefined
  const results = typeof output === "string" ? output : undefined
  return (
    <View style={s.detailSection}>
      {typeof pattern === "string" && (
        <Text style={[s.detailMeta, isDark && s.detailMetaDark]}>
          {/* Bounded display input (#335): the meta line had no cap, so
              a huge pattern/path was one unbounded measure. The full
              pattern stays reachable in the selection sheet. */}
          {typeof path === "string"
            ? t("chat.toolCallCard.patternWithPath", { pattern: boundForDisplay(pattern, 1000), path: boundForDisplay(path, 1000) })
            : t("chat.toolCallCard.patternOnly", { pattern: boundForDisplay(pattern, 1000) })}
        </Text>
      )}
      {results && results.length > 0 && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark, { marginTop: 6 }]}>
          <SlicedText text={results} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function WebfetchDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const url = typeof input === "object" && input !== null ? (input as Record<string, unknown>).url : undefined
  return (
    <View style={s.detailSection}>
      {typeof url === "string" && (
        <Text style={[s.detailFile, isDark && s.detailFileDark, { color: "#8b5cf6" }]} selectable numberOfLines={3}>
          {boundForDisplay(url, 1000)}
        </Text>
      )}
    </View>
  )
}

function TaskDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const [descWindows, setDescWindows] = useState(1)
  const description =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>).description : undefined
  const rawPrompt = typeof input === "object" && input !== null ? (input as Record<string, unknown>).prompt : undefined
  const prompt = typeof rawPrompt === "string" ? rawPrompt : undefined
  const descChunks = typeof description === "string" ? chunkText(description) : []
  return (
    <View style={s.detailSection}>
      {/* Bounded split rendering (issue #335): the description had no cap.
          Chunks stack as sibling Texts, so the full description stays
          visible while each measure stays bounded. Bounded mount batch
          (issue #345): chunks window instead of mounting all at once. */}
      {descChunks.slice(0, MAX_INITIAL_CHUNKS * descWindows).map((chunk, index) => (
        <Text key={index} style={[s.detailMeta, isDark && s.detailMetaDark]}>
          {chunk}
        </Text>
      ))}
      {descChunks.length > MAX_INITIAL_CHUNKS * descWindows && (
        <TouchableOpacity onPress={() => setDescWindows((w) => w + 1)} testID="tool-task-desc-expand" hitSlop={8}>
          <Text style={[s.showMore, isDark && s.showMoreDark]}>Show more</Text>
        </TouchableOpacity>
      )}
      {typeof prompt === "string" && prompt.length > 0 && (
        <View style={[s.codeBlock, isDark && s.codeBlockDark, { marginTop: 6 }]}>
          <SlicedText text={prompt} isDark={isDark} />
        </View>
      )}
    </View>
  )
}

function TodoDetail({ input, isDark }: { input: unknown; isDark: boolean }) {
  const [windows, setWindows] = useState(1)
  const todos = typeof input === "object" && input !== null ? (input as Record<string, unknown>).todos : undefined
  if (!Array.isArray(todos)) return null
  // Bounded mount batch (#345) over the node-budgeted array (#331):
  // rows mount in windows of MAX_INITIAL_LIST_ITEMS instead of all at
  // once on card expand, so a hostile list cannot flood the layout
  // pass; every row stays reachable.
  const visible = todos.slice(0, MAX_INITIAL_LIST_ITEMS * windows)
  return (
    <View style={s.detailSection}>
      {visible.map((t, i) => {
        const item = t as Record<string, unknown>
        const done = item.status === "completed"
        return (
          <View key={String(item.id || i)} style={s.todoRow}>
            <Ionicons
              name={done ? "checkbox" : "square-outline"}
              size={16}
              color={done ? "#22c55e" : isDark ? "#666666" : "#999999"}
            />
            <Text style={[s.todoText, isDark && s.todoTextDark, done && s.todoDone]} numberOfLines={2}>
              {boundForDisplay(String(item.content || item.title || ""), 1000)}
            </Text>
          </View>
        )
      })}
      {visible.length < todos.length && (
        <TouchableOpacity onPress={() => setWindows((w) => w + 1)} testID="todos-show-more" hitSlop={8}>
          <Text style={[s.showMore, isDark && s.showMoreDark]}>{`Show more (${todos.length - visible.length} more)`}</Text>
        </TouchableOpacity>
      )}
    </View>
  )
}

function GenericDetail({ input, output, isDark }: { input: unknown; output: unknown; isDark: boolean }) {
  // Bounded stringify (#331 §3): ≤256 Ki total, per-string/array/object
  // caps — never JSON.stringify on unbounded retained values.
  const raw =
    typeof output === "string"
      ? output
      : output !== undefined && output !== null
        ? boundedStringify(output)
        : typeof input === "object" && input !== null
          ? boundedStringify(input)
          : undefined
  const text = raw
  if (!text || text.length === 0) return null
  return (
    <View style={s.detailSection}>
      <View style={[s.codeBlock, isDark && s.codeBlockDark]}>
        <SlicedText text={text} isDark={isDark} />
      </View>
    </View>
  )
}

function ToolDetail({ tool, isDark }: { tool: Part; isDark: boolean }) {
  const name = tool.tool || ""
  const input = tool.state?.input
  const output = tool.state?.output

  // Truncated input (#331 §3): the tool-specific renderers read fields
  // that may have been sliced away — dispatch to the generic bounded
  // view before the tool-name switch.
  if (tool.truncated?.inputTruncated) {
    return <GenericDetail input={input} output={output} isDark={isDark} />
  }

  switch (name) {
    case "bash":
      return <BashDetail input={input} output={output} isDark={isDark} />
    case "read":
      return <ReadDetail input={input} isDark={isDark} />
    case "write":
      return <WriteDetail input={input} isDark={isDark} />
    case "edit":
      return <EditDetail input={input} output={output} isDark={isDark} />
    case "apply_patch":
      return <PatchDetail input={input} isDark={isDark} />
    case "glob":
    case "grep":
    case "list":
    case "codesearch":
      return <GlobGrepDetail input={input} output={output} isDark={isDark} />
    case "webfetch":
    case "websearch":
      return <WebfetchDetail input={input} isDark={isDark} />
    case "task":
      return <TaskDetail input={input} isDark={isDark} />
    case "todowrite":
      return <TodoDetail input={input} isDark={isDark} />
    default:
      return <GenericDetail input={input} output={output} isDark={isDark} />
  }
}

// --- Error display ---
function ErrorBanner({ message, isDark }: { message: string; isDark: boolean }) {
  return (
    <View style={[s.errorBanner, isDark && s.errorBannerDark]}>
      <Ionicons name="alert-circle" size={14} color="#ef4444" />
      <Text style={s.errorText} numberOfLines={3} selectable>
        {boundForDisplay(message, 1000)}
      </Text>
    </View>
  )
}

// --- Duration display ---
function duration(start?: number, end?: number): string | null {
  if (!start || !end) return null
  const ms = end - start
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// --- Main component ---
interface Props {
  tool: Part
  isDark: boolean
  // Load full / Load part (#331 §2.4) for truncated or stubbed tool parts.
  onLoadFull?: (partID: string) => void
  // Failed-hydration note (#331 fold-in): set when Load full / Load part
  // could not fetch this part, so the footer explains why the part is
  // still truncated instead of failing silently.
  couldntLoad?: boolean
}

export function ToolCallCard({ tool, isDark, onLoadFull, couldntLoad }: Props) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const [expanded, setExpanded] = useState(false)
  const icon = (tool.tool && TOOL_ICONS[tool.tool]) || "extension-puzzle-outline"
  const status = tool.state?.status || "pending"
  const color = statusColor(status)
  const error = tool.state?.error?.message
  const elapsed = duration(tool.state?.time?.start, tool.state?.time?.end)
  const hasDetail = tool.state?.input !== undefined || tool.state?.output !== undefined || error

  const toggle = useCallback(() => {
    if (hasDetail) setExpanded((v) => !v)
  }, [hasDetail])

  return (
    <TouchableOpacity
      style={[
        s.card,
        isDark && s.cardDark,
        isAmoled && s.cardAmoled,
        status === "error" && s.cardError,
        status === "error" && isDark && s.cardErrorDark,
      ]}
      onPress={toggle}
      activeOpacity={hasDetail ? 0.7 : 1}
    >
      {/* Header row */}
      <View style={s.header}>
        <View style={s.headerLeft}>
          <Ionicons name={icon as any} size={16} color={color} />
          <Text style={[s.name, isDark && s.nameDark]} numberOfLines={1}>
            {boundForDisplay(tool.state?.title || tool.tool || t("chat.toolCallCard.fallbackTitle"), 500)}
          </Text>
          {elapsed && <Text style={[s.elapsed, isDark && s.elapsedDark]}>{elapsed}</Text>}
        </View>
        <View style={s.headerRight}>
          {status === "running" && <ActivityIndicator size="small" color={color} />}
          {status === "completed" && <Ionicons name="checkmark-circle" size={16} color="#22c55e" />}
          {status === "error" && <Ionicons name="close-circle" size={16} color="#ef4444" />}
          {hasDetail && (
            <Ionicons
              name={expanded ? "chevron-up" : "chevron-down"}
              size={16}
              color={isDark ? "#666666" : "#999999"}
            />
          )}
        </View>
      </View>

      {/* Truncation / stub affordance (#331 §2.5): always visible so a
          bounded part never passes as complete. */}
      {tool.truncated && (
        <View
          testID={tool.truncated.stub ? `part-stub-${tool.id}` : `part-truncated-${tool.id}`}
          style={s.truncFooter}
        >
          <Text style={[s.truncText, isDark && s.truncTextDark]}>
            {tool.truncated.stub
              ? t("session.partStub", { size: formatSize(tool.truncated.originalBytes) })
              : t("session.toolOutputTruncated", { size: formatSize(tool.truncated.originalBytes) })}
          </Text>
          {onLoadFull && (
            <TouchableOpacity
              onPress={() => onLoadFull(tool.id)}
              hitSlop={16}
              style={s.loadFullTouch}
              testID={tool.truncated.stub ? `part-load-${tool.id}` : `part-load-full-${tool.id}`}
            >
              <Text style={s.loadText}>{tool.truncated.stub ? t("session.loadPart") : t("session.loadFull")}</Text>
            </TouchableOpacity>
          )}
          {couldntLoad && (
            <Text testID={`part-couldnt-load-${tool.id}`} style={[s.truncText, isDark && s.truncTextDark]}>
              {t("session.couldntLoadPart")}
            </Text>
          )}
        </View>
      )}

      {/* Error banner */}
      {error && !expanded && <ErrorBanner message={error} isDark={isDark} />}

      {/* Expanded detail: flows in the transcript scroll (no nested
          scroll cap) — the detail content is already bounded by the
          display slices, and a nested 300dp window hid the output
          tail (END) behind a second scroll surface. */}
      {expanded && (
        <View style={s.detailScroll} testID={`tool-detail-${tool.id}`}>
          {error && <ErrorBanner message={error} isDark={isDark} />}
          <ToolDetail tool={tool} isDark={isDark} />
        </View>
      )}
    </TouchableOpacity>
  )
}

const s = StyleSheet.create({
  card: {
    backgroundColor: "#ffffff",
    padding: 10,
    borderRadius: 8,
    marginTop: 8,
    borderWidth: 1,
    borderColor: "#f0f0f0",
  },
  cardDark: { backgroundColor: "#2a2a2a", borderColor: "#3a3a3a" },
  cardAmoled: { backgroundColor: "#0a0a0a", borderColor: "#1a1a1a" },
  cardError: { borderColor: "#fecaca" },
  cardErrorDark: { borderColor: "#7f1d1d" },

  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  headerRight: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { fontSize: 13, fontWeight: "500", color: "#0a0a0a", flex: 1 },
  nameDark: { color: "#e5e5e5" },
  elapsed: { fontSize: 11, color: "#999999" },
  elapsedDark: { color: "#666666" },

  // Error
  errorBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    marginTop: 8,
    padding: 8,
    backgroundColor: "#fef2f2",
    borderRadius: 6,
  },
  errorBannerDark: { backgroundColor: "#1a0a0a" },
  errorText: { fontSize: 12, color: "#dc2626", flex: 1, lineHeight: 18 },

  // Detail
  detailScroll: { marginTop: 8 },
  detailSection: { gap: 4 },
  detailFile: {
    fontSize: 12,
    fontFamily: mono,
    color: "#6d28d9",
    backgroundColor: "#f5f3ff",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    overflow: "hidden",
  },
  detailFileDark: { color: "#a78bfa", backgroundColor: "#1a1a2e" },
  detailMeta: { fontSize: 12, color: "#666666", lineHeight: 18 },
  detailMetaDark: { color: "#888888" },

  // Code block
  codeBlock: {
    backgroundColor: "#f8f8f8",
    borderRadius: 6,
    padding: 10,
  },
  codeBlockDark: { backgroundColor: "#1a1a1a" },
  codePre: {
    fontSize: 12,
    fontFamily: mono,
    color: "#0a0a0a",
    lineHeight: 18,
  },
  codePteDark: { color: "#e5e5e5" },
  codePrompt: { color: "#8b5cf6", fontWeight: "700" },

  showMore: { fontSize: 11, color: "#8b5cf6", fontWeight: "600", marginTop: 6 },
  showMoreDark: { color: "#a78bfa" },

  // Truncation footer
  truncFooter: { marginTop: 8 },
  truncText: { fontSize: 12, color: "#666666" },
  truncTextDark: { color: "#888888" },
  loadText: { color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingTop: 4 },
  loadFullTouch: { paddingVertical: 8, paddingHorizontal: 6, minHeight: 36, justifyContent: "center" },

  // Todo
  todoRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingVertical: 3,
  },
  todoText: { fontSize: 13, color: "#0a0a0a", flex: 1, lineHeight: 20 },
  todoTextDark: { color: "#e5e5e5" },
  todoDone: { textDecorationLine: "line-through", color: "#999999" },
})
