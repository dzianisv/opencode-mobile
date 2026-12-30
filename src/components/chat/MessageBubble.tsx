import { useAppTheme } from "../../hooks/useAppTheme"
import { memo, useLayoutEffect, useState } from "react"
import { View, Text, Image, StyleSheet, ScrollView, TouchableOpacity, Dimensions, Platform } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { Markdown, LinkifiedText } from "../markdown"
import { ToolCallCard } from "./ToolCallCard"
import { ReasoningBlock } from "./ReasoningBlock"
import { ActivityGroup } from "./ActivityGroup"
import type { Message, Part } from "../../lib/sdk"
import { hasSelectableContent } from "../../lib/message-text"
import { formatSize } from "../../lib/part-caps"
import { activityPresentation, summarizeActivity, type ChatDisplayMode } from "../../lib/chat-activity-group"
import { StubRow } from "./StubRow"
import { formatMessageTimestamp } from "../../lib/message-timestamp"
import { boundForDisplay, chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_TOOL_CARDS } from "../../lib/text-bounds"

const SCREEN_WIDTH = Dimensions.get("window").width

function isImageMime(mime?: string): boolean {
  return !!mime && mime.startsWith("image/")
}

interface Props {
  message: Message
  parts: Part[]
  isDark: boolean
  showTimestamp?: boolean
  timestampLocale?: string
  // Message actions arrive as buttons in the bubble header (see the header
  // comment in the render). There is deliberately no bubble-wide press or
  // long-press: it competed with horizontal scrolling in code blocks and with
  // text selection, and holding a message no longer pops anything. Handlers are
  // identified by messageID (not a closure over parts) so they stay correct even
  // if the memo below bails on a stale render.
  onSelectText?: (messageID: string) => void
  onEdit?: (messageID: string) => void
  // Byte-bound affordances (#331 §2.5): dropped-part count for this
  // message, hydration actions, and failed-hydration notes.
  droppedCount?: number
  onLoadFull?: (messageID: string, partID: string) => void
  onLoadPart?: (messageID: string, partID: string) => void
  onLoadMessage?: (messageID: string) => void
  couldntLoad?: Record<string, boolean>
  // Chat display mode (issue #320, ultra #360). "full" is the pre-#320
  // rendering, untouched; "compact" folds >= 3 activity parts into one
  // group row; "messages" and "ultra" fold >= 1 into a chip (ultra
  // bubbles render with Messages Only semantics). Defaults to "full" so callers that
  // do not pass a mode (the demo screen) render exactly as before.
  displayMode?: ChatDisplayMode
  // Activity-group expansion, owned by the session screen in a set keyed by
  // message id so it survives FlatList cell recycling (issue #320).
  activityExpanded?: boolean
  onToggleActivity?: (messageID: string) => void
  // Ultra Compact (#360 §6): structural signature report for the sequence
  // height version. One report on mount is mandatory (even when equal to
  // the screen's default), then on change; the screen deduplicates.
  onMemberSignature?: (messageID: string, signature: string) => void
}

// TODO: Replace with streamdown-rn once React 19 types PR lands - it has
// built-in block-level memoization that eliminates re-renders for stable blocks
export const MessageBubble = memo(
  function MessageBubble({
    message,
    parts,
    isDark,
    showTimestamp = false,
    timestampLocale,
    onSelectText,
    onEdit,
    droppedCount = 0,
    onLoadFull,
    onLoadPart,
    onLoadMessage,
    couldntLoad,
    displayMode = "full",
    activityExpanded = false,
    onToggleActivity,
    onMemberSignature,
  }: Props) {
    const { t } = useTranslation()
    const { isAmoled } = useAppTheme()
    const isUser = message.role === "user"
    const timestamp = showTimestamp ? formatMessageTimestamp(message.time.created, timestampLocale) : undefined
    const [toolWindows, setToolWindows] = useState(1)
    const [errorWindows, setErrorWindows] = useState(1)
    // Still streaming (no completion time): render in full — new content
    // arrives incrementally and the user is watching the tail. Completed
    // messages window their mount batch (issue #345).
    const live = !message.time.completed

    // Per-part rendering (#331 §3): each part renders with its own
    // truncation/stub affordance instead of joining text across parts.
    const textParts = parts.filter((p) => p.type === "text")
    const reasoningParts = parts.filter((p) => p.type === "reasoning")
    const toolParts = parts.filter((p) => p.type === "tool")
    const imageParts = parts.filter((p) => p.type === "file" && isImageMime(p.mime) && !!p.url)
    const placeholderParts = parts.filter((p) => p.type === "file" && !p.url && !!p.truncated)
    // Bounded mount batch (issue #345): tool-part count per message is
    // unbounded (a long agent run carries hundreds), and every card mounted
    // in one commit. Completed messages mount MAX_INITIAL_TOOL_CARDS
    // initially; each "Show more" tap mounts another window.
    const visibleTools = live ? toolParts : toolParts.slice(0, MAX_INITIAL_TOOL_CARDS * toolWindows)
    // Chat display mode (issue #320): how this message's activity renders.
    // "direct" is the pre-#320 layout below (reasoning block above the text,
    // one card per tool) — Full mode always takes it, Compact takes it for
    // 1-2 activity parts. "group"/"chip" fold reasoning + tools into an
    // ActivityGroup below the text. User messages never group.
    const presentation = isUser ? "direct" : activityPresentation(displayMode, summarizeActivity(parts).count)
    const reasoning = reasoningParts.map((p) => p.text ?? "").join("")
    const grouped = presentation === "group" || presentation === "chip"

    // Height-version signature (#360 §6): chip presence/expansion, card
    // windows, completion/footer presence, stub ids, tool statuses, and
    // a rendered-line bucket for reasoning only while it is rendered
    // (grouped + expanded) — hidden streaming reasoning never churns it.
    const memberSignature = [
      presentation,
      activityExpanded ? 1 : 0,
      toolWindows,
      errorWindows,
      live ? 1 : 0,
      message.tokens ? 1 : 0,
      toolParts.map((part) => part.state?.status ?? "").join(","),
      grouped && activityExpanded ? Math.ceil(reasoning.length / 44) : 0,
      parts.filter((part) => part.truncated).map((part) => part.id).join(","),
      droppedCount,
    ].join("|")
    useLayoutEffect(() => {
      onMemberSignature?.(message.id, memberSignature)
    }, [message.id, memberSignature, onMemberSignature])

    const loadFull = onLoadFull ? (partID: string) => onLoadFull(message.id, partID) : undefined
    const loadPart = onLoadPart ? (partID: string) => onLoadPart(message.id, partID) : undefined

    return (
      <View
        style={[
          s.bubble,
          isUser ? s.user : s.assistant,
          isUser && isDark && s.userDark,
          isUser && isAmoled && s.userAmoled,
          !isUser && isDark && s.assistantDark,
          !isUser && isAmoled && s.assistantAmoled,
        ]}
        testID={`chat-bubble-${message.role}`}
      >
        {/* Role indicator */}
        <View style={s.header}>
          <Ionicons
            name={isUser ? "person" : "sparkles"}
            size={14}
            color={isUser ? (isDark ? "#ffffff" : "#0a0a0a") : "#8b5cf6"}
          />
          <Text style={[s.role, isUser && s.roleUser, isDark && s.textWhite]}>{isUser ? "You" : "Assistant"}</Text>
          {message.model && (
            <Text style={[s.modelTag, isDark && s.modelTagDark, isAmoled && s.modelTagAmoled]} numberOfLines={1}>
              {boundForDisplay(message.model.modelID, 200)}
            </Text>
          )}
          {!isUser && message.modelID && (
            <Text style={[s.modelTag, isDark && s.modelTagDark, isAmoled && s.modelTagAmoled]} numberOfLines={1}>
              {boundForDisplay(message.modelID, 200)}
            </Text>
          )}
          {/* Message actions are taps in a right-aligned group at the end of the
              header row — "Select text" sits immediately left of "Edit". Nothing
              here is a bubble-wide gesture: a long-press on the bubble competed
              with horizontal scrolling in code blocks and with text selection.
              Labels are explicitly non-selectable so a tap can't be swallowed. */}
          {(onSelectText || onEdit) && (
            <View style={s.actions}>
              {onSelectText && hasSelectableContent(parts) && (
                <TouchableOpacity
                  style={[s.selectChip, isDark && s.selectChipDark]}
                  hitSlop={8}
                  onPress={() => onSelectText(message.id)}
                  testID={`message-select-text-${message.id}`}
                >
                  <Text selectable={false} style={[s.selectChipText, isDark && s.selectChipTextDark]}>
                    Select text
                  </Text>
                </TouchableOpacity>
              )}
              {isUser && onEdit && (
                <TouchableOpacity
                  style={[s.selectChip, isDark && s.selectChipDark]}
                  hitSlop={8}
                  onPress={() => onEdit(message.id)}
                  testID={`message-edit-${message.id}`}
                >
                  <Text selectable={false} style={[s.selectChipText, isDark && s.selectChipTextDark]}>
                    Edit
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {timestamp && (
          <Text style={[s.timestamp, isDark && s.timestampDark]} testID={`message-timestamp-${message.id}`}>
            {timestamp}
          </Text>
        )}

        {/* Image attachments */}
        {imageParts.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={s.imageRow}
            style={s.imageScroll}
          >
            {imageParts.map((fp) => (
              <View key={fp.id} style={s.imageWrap}>
                <Image source={{ uri: fp.url }} style={s.attachedImage} resizeMode="cover" />
                {fp.filename && (
                  <Text style={[s.imageLabel, isDark && s.imageLabelDark]} numberOfLines={1}>
                    {boundForDisplay(fp.filename, 500)}
                  </Text>
                )}
              </View>
            ))}
          </ScrollView>
        )}

        {/* File placeholders (payload not retained, #331 §2.5) */}
        {placeholderParts.map((fp) => (
          <StubRow key={fp.id} part={fp} isDark={isDark} onLoad={loadPart} couldntLoad={!!couldntLoad?.[fp.id]} />
        ))}

        {/* Reasoning (collapsible, per part). In grouped modes reasoning
            renders inside the ActivityGroup below the text (issue #320),
            per part there too so stub/truncation affordances survive. */}
        {!grouped &&
          reasoningParts.map((part) =>
          part.truncated?.stub ? (
            <View key={part.id}>
              {!!part.text && <ReasoningBlock text={part.text} isDark={isDark} />}
              <StubRow part={part} isDark={isDark} onLoad={loadPart} couldntLoad={!!couldntLoad?.[part.id]} />
            </View>
          ) : (
            <ReasoningBlock
              key={part.id}
              text={part.text ?? ""}
              isDark={isDark}
              truncated={part.truncated}
              partID={part.id}
              onLoadFull={loadFull}
              couldntLoad={!!couldntLoad?.[part.id]}
            />
          ),
          )}

        {/* Message text (per part, #331 §3) */}
        {textParts.map((part) => {
          const text = part.text ?? ""
          if (part.truncated?.stub) {
            return (
              <View key={part.id}>
                {text.length > 0 &&
                  (isUser ? (
                    <LinkifiedText text={text} style={[s.messageText, isDark && s.textWhite]} selectable={Platform.OS === "ios"} isDark={isDark} />
                  ) : (
                    <View style={s.markdownWrap}>
                      <Markdown live={live}>{text}</Markdown>
                    </View>
                  ))}
                <StubRow part={part} isDark={isDark} onLoad={loadPart} couldntLoad={!!couldntLoad?.[part.id]} />
              </View>
            )
          }
          if (!isUser) {
            return (
              <View key={part.id} style={s.markdownWrap}>
                <Markdown
                  truncated={part.truncated}
                  partID={part.id}
                  onLoadFull={loadFull}
                  live={live}
                  couldntLoad={!!couldntLoad?.[part.id]}
                >
                  {text}
                </Markdown>
              </View>
            )
          }
          // User text: head + marker + tail split (Android selection in a
          // list row is unreliable, RN#46999 — selection goes through the
          // "Select text" sheet; bare URLs linkify, issue #284).
          const headChars = part.truncated?.headChars
          const head = headChars !== undefined ? text.slice(0, Math.min(headChars, text.length)) : text
          const tail = headChars !== undefined && headChars < text.length ? text.slice(headChars) : ""
          return (
            <View key={part.id}>
              {head.length > 0 && (
                <LinkifiedText text={head} style={[s.messageText, isDark && s.textWhite]} selectable={Platform.OS === "ios"} isDark={isDark} />
              )}
              {part.truncated && (
                <View testID={`part-truncated-${part.id}`} style={[s.stubRow, isDark && s.stubRowDark]}>
                  <Text style={[s.stubText, isDark && s.stubTextDark]}>
                    {t("session.partTruncated", { size: formatSize(part.truncated.originalBytes) })}
                  </Text>
                  {loadFull && (
                    <TouchableOpacity onPress={() => loadFull(part.id)} hitSlop={8} testID={`part-load-full-${part.id}`}>
                      <Text style={s.loadText}>{t("session.loadFull")}</Text>
                    </TouchableOpacity>
                  )}
                  {!!couldntLoad?.[part.id] && (
                    <Text testID={`part-couldnt-load-${part.id}`} style={[s.stubText, isDark && s.stubTextDark]}>
                      {t("session.couldntLoadPart")}
                    </Text>
                  )}
                </View>
              )}
              {tail.length > 0 && (
                <LinkifiedText text={tail} style={[s.messageText, isDark && s.textWhite]} selectable={Platform.OS === "ios"} isDark={isDark} />
              )}
            </View>
          )
        })}

        {/* Tool calls. Grouped modes fold reasoning + tools into one
            ActivityGroup (issue #320); the direct path is the #331
            per-card rendering with hydration affordances. Grouped
            rendering threads the same affordances through (#331 §2.5):
            stub tools load via loadPart, truncated tools/reasoning via
            loadFull, exactly as in direct mode. */}
        {grouped ? (
          <ActivityGroup
            parts={parts}
            reasoning={reasoning}
            reasoningParts={reasoningParts}
            toolParts={toolParts}
            isDark={isDark}
            variant={presentation === "chip" ? "chip" : "group"}
            expanded={activityExpanded}
            onToggle={() => onToggleActivity?.(message.id)}
            live={live}
            onLoadFull={loadFull}
            onLoadPart={loadPart}
            couldntLoad={couldntLoad}
          />
        ) : (
          <>
            {visibleTools.map((tool) => (
              <ToolCallCard
                key={tool.id}
                tool={tool}
                isDark={isDark}
                onLoadFull={tool.truncated?.stub ? loadPart : loadFull}
                couldntLoad={!!couldntLoad?.[tool.id]}
              />
            ))}
            {visibleTools.length < toolParts.length && (
              <TouchableOpacity
                style={s.toolShowMore}
                onPress={() => setToolWindows((w) => w + 1)}
                testID="tool-cards-show-more"
                hitSlop={8}
              >
                <Text style={[s.toolShowMoreText, isDark && s.toolShowMoreTextDark]}>
                  {`Show more tool calls (${toolParts.length - visibleTools.length} more)`}
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}

        {/* Parts dropped by the per-message cap (#331 §2.5) */}
        {droppedCount > 0 && (
          <View testID={`parts-dropped-${message.id}`} style={[s.stubRow, isDark && s.stubRowDark, isAmoled && s.stubRowAmoled]}>
            <Text style={[s.stubText, isDark && s.stubTextDark]}>
              {t("session.partsDropped", { count: droppedCount })}
            </Text>
            {onLoadMessage && (
              <TouchableOpacity onPress={() => onLoadMessage(message.id)} hitSlop={8} testID={`parts-load-${message.id}`}>
                <Text style={s.loadText}>{t("session.loadPart")}</Text>
              </TouchableOpacity>
            )}
            {!!couldntLoad?.[message.id] && (
              <Text testID={`part-couldnt-load-${message.id}`} style={[s.stubText, isDark && s.stubTextDark]}>
                {t("session.couldntLoadPart")}
              </Text>
            )}
          </View>
        )}

        {/* Run-level failure (assistant message carries `error` when the agent
            errored out — provider failure, aborted stream, etc.). Without this
            an errored run looked identical to a successful one when reading
            history; the live case is covered by the session error banner. */}
        {message.error?.message && (
          <View style={[s.errorBlock, isDark && s.errorBlockDark, isAmoled && s.errorBlockAmoled]}>
            {/* Bounded split rendering (issue #335): provider error strings
                can be arbitrarily long; chunks keep each measure bounded.
                Bounded mount batch (issue #345): chunks window like the
                other prose surfaces instead of mounting all at once. */}
            {chunkText(message.error.message)
              .slice(0, MAX_INITIAL_CHUNKS * errorWindows)
              .map((chunk, index) => (
                <Text key={index} style={[s.errorBlockText, isDark && s.errorBlockTextDark]} selectable={Platform.OS === "ios"}>
                  {chunk}
                </Text>
              ))}
            {chunkText(message.error.message).length > MAX_INITIAL_CHUNKS * errorWindows && (
              <TouchableOpacity onPress={() => setErrorWindows((w) => w + 1)} testID="error-show-more" hitSlop={8}>
                <Text style={[s.toolShowMoreText, isDark && s.toolShowMoreTextDark]}>Show more</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {/* Tokens/cost for assistant messages */}
        {!isUser && message.tokens && (
          <Text style={[s.tokens, isDark && s.tokensDark]}>
            {message.tokens.input + message.tokens.output} tokens
            {message.cost ? ` · $${message.cost.toFixed(4)}` : ""}
          </Text>
        )}
      </View>
    )
  },
  (prev, next) => {
    // Only re-render if message content actually changed
    // This prevents completed messages from re-rendering during streaming.
    // The store replaces changed parts/messages with NEW object references,
    // so a reference-equality sweep over every part catches every real change
    // (including tool parts, which have no `.text`) while still skipping
    // unchanged (completed) messages during other messages' streaming.
    if (prev.message !== next.message) return false
    if (prev.isDark !== next.isDark) return false
    if (prev.showTimestamp !== next.showTimestamp) return false
    if (prev.timestampLocale !== next.timestampLocale) return false
    if (prev.onSelectText !== next.onSelectText) return false
    if (prev.onEdit !== next.onEdit) return false
    if (prev.droppedCount !== next.droppedCount) return false
    if (prev.onLoadFull !== next.onLoadFull) return false
    if (prev.onLoadPart !== next.onLoadPart) return false
    if (prev.onLoadMessage !== next.onLoadMessage) return false
    if (prev.couldntLoad !== next.couldntLoad) return false
    // Chat display mode + group expansion (issue #320): a mode switch or a
    // group toggle must re-render even when parts are unchanged. The group
    // summary itself derives from parts, covered by the sweep below.
    if ((prev.displayMode ?? "full") !== (next.displayMode ?? "full")) return false
    if (!!prev.activityExpanded !== !!next.activityExpanded) return false
    if (prev.onToggleActivity !== next.onToggleActivity) return false
    if (prev.onMemberSignature !== next.onMemberSignature) return false
    if (prev.parts.length !== next.parts.length) return false
    for (let i = 0; i < prev.parts.length; i++) {
      if (prev.parts[i] !== next.parts[i]) return false
    }
    return true
  },
)

const s = StyleSheet.create({
  bubble: { marginBottom: 16, padding: 12, borderRadius: 12, maxWidth: "100%" },
  user: { backgroundColor: "#f5f5f5", marginLeft: 32 },
  userDark: { backgroundColor: "#1a1a1a" },
  userAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },
  assistant: { backgroundColor: "#f0f0ff" },
  assistantDark: { backgroundColor: "#1a1a2e" },
  assistantAmoled: { backgroundColor: "#080812", borderWidth: 1, borderColor: "#1a1a1a" },

  header: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 8 },
  role: { fontSize: 13, fontWeight: "600", color: "#666666" },
  roleUser: { color: "#0a0a0a" },
  textWhite: { color: "#ffffff" },
  timestamp: { alignSelf: "flex-end", marginTop: -4, marginBottom: 6, fontSize: 11, color: "#737373" },
  timestampDark: { color: "#a3a3a3" },

  actions: {
    // Pushes the group to the right edge of the header row; the chips inside it
    // stay adjacent in source order (Select text, then Edit).
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  selectChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#d4d4d4",
    flexShrink: 0,
  },
  selectChipDark: { borderColor: "#404040" },
  selectChipText: { fontSize: 11, color: "#525252" },
  selectChipTextDark: { color: "#d4d4d4" },

  modelTag: {
    fontSize: 11,
    color: "#999999",
    backgroundColor: "#e5e5e5",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: "hidden",
  },
  modelTagDark: { backgroundColor: "#2a2a2a", color: "#888888" },
  modelTagAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },

  messageText: { fontSize: 15, lineHeight: 22, color: "#0a0a0a" },
  markdownWrap: { marginHorizontal: -4 },
  toolShowMore: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  toolShowMoreText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
  toolShowMoreTextDark: { color: "#a78bfa" },

  // Stub / truncation rows (#331 §2.5)
  stubRow: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#d4d4d4",
    backgroundColor: "#fafafa",
  },
  stubRowDark: { borderColor: "#404040", backgroundColor: "#1a1a1a" },
  stubRowAmoled: { borderColor: "#1a1a1a", backgroundColor: "#0a0a0a" },
  stubText: { fontSize: 13, color: "#525252" },
  stubTextDark: { color: "#d4d4d4" },
  loadText: { color: "#8b5cf6", fontSize: 13, fontWeight: "600", paddingTop: 6 },

  tokens: { fontSize: 11, color: "#999999", marginTop: 8 },
  tokensDark: { color: "#666666" },

  // Run-level error block inside an assistant bubble
  errorBlock: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  errorBlockDark: { backgroundColor: "#3b1212", borderColor: "#7f1d1d" },
  errorBlockAmoled: { backgroundColor: "#1c0808", borderColor: "#5c1414" },
  errorBlockText: { color: "#b91c1c", fontSize: 13 },
  errorBlockTextDark: { color: "#fca5a5" },

  // Images
  imageScroll: { marginBottom: 8 },
  imageRow: { gap: 8 },
  imageWrap: { alignItems: "center" },
  attachedImage: {
    width: Math.min(200, SCREEN_WIDTH * 0.5),
    height: Math.min(200, SCREEN_WIDTH * 0.5),
    borderRadius: 8,
    backgroundColor: "#e5e5e5",
  },
  imageLabel: { fontSize: 10, color: "#666666", marginTop: 2, maxWidth: 200 },
  imageLabelDark: { color: "#888888" },
})
