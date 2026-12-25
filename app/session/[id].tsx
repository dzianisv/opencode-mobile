import { useAppTheme } from "../../src/hooks/useAppTheme"
import { useEffect, useLayoutEffect, useReducer, useRef, useState, useCallback, useMemo } from "react"
import {
  View,
  Text,
  FlatList,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
  ActivityIndicator,
  Alert,
  ToastAndroid,
  useWindowDimensions,
  type CellRendererProps,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from "react-native"
import { useLocalSearchParams, Stack, useRouter, useFocusEffect, useNavigation } from "expo-router"
import { Ionicons } from "@expo/vector-icons"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useTranslation } from "react-i18next"
import * as ImagePicker from "expo-image-picker"
import * as ImageManipulator from "expo-image-manipulator"
import * as Clipboard from "expo-clipboard"
import type BottomSheet from "@gorhom/bottom-sheet"
import {
  MessageBubble,
  SequenceRow,
  PermissionPrompt,
  QuestionPrompt,
  StatusIndicator,
  SlashPopover,
  ModelPicker,
  VariantPicker,
  ImageAttachments,
  SessionInfo,
  MessageTextSheet,
  SubagentSection,
  type SlashCommand,
  type Attachment,
} from "../../src/components/chat"
import { useSessions } from "../../src/stores/sessions"
import { useEvents, refreshPending } from "../../src/stores/events"
import { useConnections } from "../../src/stores/connections"
import { useAuth } from "../../src/stores/auth"
import { useCatalog } from "../../src/stores/catalog"
import { useSettings } from "../../src/stores/settings"
import { useSpeech } from "../../src/lib/speech"
import { messagePartsToSelectableText } from "../../src/lib/message-text"
import { boundForDisplay, chunkText } from "../../src/lib/text-bounds"
import { isAtBottom, shouldAutoScroll, shouldShowScrollButton, transcriptSignature } from "../../src/lib/auto-scroll"
import { MessageNavigation } from "../../src/lib/message-navigation"
import {
  anchorReferenceDelta,
  anchorReferencePair,
  anchorWithinRow,
  buildLayoutTable,
  buildMessageRows,
  indexAtOffset,
  layoutForIndex,
  loadOlderDistTrigger,
  isOldestRowViewable,
  edgeIntentNext,
  recordMeasuredHeight,
  type LayoutTable,
  type MessageRow,
} from "../../src/lib/list-layout"
import type { Message, Part } from "../../src/lib/sdk"
import {
  jsKeyboardPaddingApplies,
  keyboardPadding,
  keyboardVerticalOffset,
} from "../../src/lib/keyboard-offset"
import { composerMaxHeight, estimateMessageRowHeightPx } from "../../src/lib/session-layout"
import { sessionCostText } from "../../src/lib/session-cost"
import {
  anchoredMemberAtIntraOffset,
  buildSequenceIndex,
  collapseSequences,
  estimateSequenceHeaderPx,
  estimateSequenceRowHeightPx,
  initialSequenceState,
  mapDisplayRowKey,
  messageDisplayRows,
  messageNeighbors,
  messageRowKey,
  mountedSequenceMembers,
  sequenceHeightVersion,
  sequenceMemberTopOffset,
  sequenceStateReducer,
  showMoreState,
  withMemberSignature,
  SEQUENCE_SHOW_MORE_PX,
  type AnchorCellLayout,
  type DisplayRow,
  type SequenceEntry,
} from "../../src/lib/chat-sequence-collapse"
import { resolveLocale } from "../../src/lib/i18n/locale-resolve"
import { deviceLocaleTags } from "../../src/lib/i18n/config"

// --- Builtin slash commands ---
const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    trigger: "new",
    title: "New Session",
    description: "Start a new session",
    icon: "add-circle-outline",
    type: "builtin",
  },
  {
    trigger: "model",
    title: "Switch Model",
    description: "Choose a different model",
    icon: "hardware-chip-outline",
    type: "builtin",
  },
  {
    trigger: "agent",
    title: "Switch Agent",
    description: "Cycle to next agent",
    icon: "person-outline",
    type: "builtin",
  },
]

function getShortDir(dir?: string): string | null {
  if (!dir) return null
  const parts = dir.split("/").filter(Boolean)
  return parts[parts.length - 1] || null
}

type Row = MessageRow<Message, Part[]>
// Display rows (#360): in Ultra Compact a sequence of empty assistant
// steps is one row; in every mode keys are namespaced (msg:{id} /
// seq:{oldestId}) so ids can never collide across row kinds.
type Display = DisplayRow<Message, Part[]>

// Scroll-anchor identity (#360 AC8): the anchor carries the anchored
// MEMBER id, not only its display-row key — the row key changes kind
// across mode switch / paging prepend / split / merge (msg:{id} <->
// seq:{oldestId}), and compensation must follow the member.
function displayMemberIds(row: Display): string[] {
  return row.kind === "sequence" ? row.members.map((member) => member.message.id) : [row.row.message.id]
}

interface AnchorSnapshot {
  ids: string[]
  table: LayoutTable
  display: Display[]
  sequences: Map<string, SequenceEntry>
  memberHeights: Map<string, number>
  headerHeights: Map<string, number>
  memberSignatures: Readonly<Record<string, string>>
  fontScale: number
}

// Intra-cell layout of an expanded sequence for anchor references:
// measured header/member heights when available, §6 estimates until
// then. Header/show-more margins (16) are part of the cell geometry.
function anchorCellForRow(
  row: Display,
  entry: SequenceEntry | undefined,
  memberHeights: ReadonlyMap<string, number>,
  headerHeights: ReadonlyMap<string, number>,
  memberSignatures: Readonly<Record<string, string>>,
  fontScale: number,
): AnchorCellLayout | null {
  if (row.kind !== "sequence" || !entry?.expanded) return null
  const mounted = mountedSequenceMembers(row.members, entry)
  const showMore = showMoreState(entry)
  return {
    headerHeight:
      (headerHeights.get(row.key) ?? estimateSequenceHeaderPx(row.summary.hasSubline, fontScale)) + 16,
    showMoreAboveHeight:
      showMore.visible && entry.windowAnchor === "tail" ? SEQUENCE_SHOW_MORE_PX + 16 : 0,
    mountedMemberIds: mounted.map((member) => member.message.id),
    memberHeights: Object.fromEntries(
      mounted.map((member) => {
        const key = messageRowKey(member.message.id)
        const measured = memberHeights.get(`${key}|${memberSignatures[key] ?? "default"}`)
        return [key, measured ?? estimateMessageRowHeightPx(member.message, member.parts)] as const
      }),
    ),
  }
}

// Stable empty data for the route/store mismatch state (#357 recurrence):
// a fresh [] per render would re-run the list window update on every
// store set() while this screen is stacked unfocused.
const EMPTY_ROWS: Row[] = []
const EMPTY_DISPLAY: Display[] = []

// Stable FlatList props (#262): VirtualizedList re-runs its window update
// whenever a prop changes identity, and per-render literals (inline
// keyExtractor, a fresh maintainVisibleContentPosition object) feed the
// nested-update cascade behind "Maximum update depth exceeded".
// Module-level values never change identity across renders.
//
// Round 2 (#262): maintainVisibleContentPosition is REMOVED. Its JS-side
// pending-scroll freeze and native cell-anchor offset shifts are feedback
// inputs to the same window update (Stage 1 round 2, sweep item 11).
// The insert-jump it compensated is handled by the nav-anchor offset
// compensation below (layout effect on the metrics table), which moves
// the scroll offset by exactly the anchor row's table-offset delta.

function messageKeyExtractor(item: Display): string {
  return item.key
}

// Must match s.messageList paddingTop so getItemLayout offsets line up
// with measured cell frames (a cell's layout.y includes content padding).
const MESSAGE_LIST_TOP_PADDING = 16

export default function SessionScreen() {
  const { id, directory } = useLocalSearchParams<{ id: string; directory?: string }>()
  const router = useRouter()
  const { isDark, isAmoled } = useAppTheme()
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()
  const { locale, showMessageTimestamps } = useSettings()
  // Timestamps follow the resolved app locale (same resolution the UI
  // catalogs use), not the raw device locale: under "system" an unsupported
  // device tag (fr-FR) or a regional variant (zh-TW, en-GB) must format in
  // the catalog locale the UI actually renders in.
  const timestampLocale = resolveLocale(locale, deviceLocaleTags())

  const flatListRef = useRef<FlatList<Display>>(null)
  const modelSheetRef = useRef<BottomSheet>(null)
  const variantSheetRef = useRef<BottomSheet>(null)
  const [input, setInput] = useState("")
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [showInfo, setShowInfo] = useState(false)

  // Chat display mode (issue #320): the mode is a global setting; group
  // expansion lives here in a set keyed by message id so it survives
  // FlatList cell recycling while scrolling and resets on app restart.
  // Collapsed is always the initial state in Compact/Messages Only.
  const chatDisplayMode = useSettings((state) => state.chatDisplayMode)
  const chatDisplayHintSeen = useSettings((state) => state.chatDisplayHintSeen)
  const settingsLoaded = useSettings((state) => state.loaded)
  const setChatDisplayMode = useSettings((state) => state.setChatDisplayMode)
  const dismissChatDisplayHint = useSettings((state) => state.dismissChatDisplayHint)
  // Chip expansion keys are msg:{id} in all modes (#360 §4.4): one key
  // function, shared across mode switches, collision-free vs seq: keys.
  const [expandedActivity, setExpandedActivity] = useState<ReadonlySet<string>>(() => new Set())
  const toggleActivity = useCallback((messageID: string) => {
    const key = messageRowKey(messageID)
    setExpandedActivity((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  // Ultra Compact sequence expansion/window state (#360 §4.4): the pure
  // reducer owns seq:{id} entries; the chip set above owns only msg: keys.
  const [seqState, dispatchSeq] = useReducer(sequenceStateReducer, chatDisplayMode, initialSequenceState)
  const toggleSequence = useCallback((key: string) => dispatchSeq({ type: "toggle", key }), [])
  const showMoreSequence = useCallback((key: string) => dispatchSeq({ type: "showMore", key }), [])
  const sequenceCellMounted = useCallback((key: string) => dispatchSeq({ type: "cellMounted", key }), [])
  const sequenceCellUnmounted = useCallback((key: string) => dispatchSeq({ type: "cellUnmounted", key }), [])
  // Member structural signatures for sequence height versions (#360 §6),
  // reported by expanded members only, deduplicated here.
  const [memberSignatures, setMemberSignatures] = useState<Readonly<Record<string, string>>>({})
  const onMemberSignature = useCallback((messageID: string, signature: string) => {
    setMemberSignatures((prev) => withMemberSignature(prev, messageID, signature))
  }, [])
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions()
  const [keyboardHeight, setKeyboardHeight] = useState(() => Keyboard.metrics()?.height ?? 0)
  const [keyboardY, setKeyboardY] = useState<number | null>(null)

  useEffect(() => {
    if (Platform.OS !== "android") return
    const show = Keyboard.addListener("keyboardDidShow", (event) => {
      setKeyboardHeight(event.endCoordinates.height)
      setKeyboardY(event.endCoordinates.screenY)
    })
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      setKeyboardHeight(0)
      setKeyboardY(null)
    })
    // Close the render-to-effect race: listeners are attached first, then the
    // current native metrics become the source of truth.
    setKeyboardHeight(Keyboard.metrics()?.height ?? 0)
    return () => {
      show.remove()
      hide.remove()
    }
  }, [])

  const inputMaxHeight = composerMaxHeight(Platform.OS, windowHeight, keyboardY, insets.top, fontScale)
  // Exactly one layer applies the IME height: JS padding below API 35, the
  // native IME-insets listener in MainActivity on API 35+.
  const jsKeyboardPadding = jsKeyboardPaddingApplies(Platform.OS, Platform.Version)
    ? keyboardPadding(Platform.OS, keyboardHeight)
    : 0
  // Raw text of the message opened in the full-screen selection sheet
  const [textSheet, setTextSheet] = useState<string | null>(null)

  // Selector-narrowed store subscriptions (#262 round 2): a whole-store
  // subscription re-renders this screen — and re-runs VirtualizedList's
  // window update — on ANY store set(), including per-token sessions/
  // events churn unrelated to the fields read here. Each selector below
  // re-renders only when its own field changes.
  const currentSession = useSessions((s) => s.currentSession)
  const messages = useSessions((s) => s.messages)
  const parts = useSessions((s) => s.parts)
  const storeLoading = useSessions((s) => s.isLoading)
  // Route/store binding gate (#357 recurrence, docs/transcript-list.md
  // invariant 4): currentSession/messages are a single global store, and
  // stacked screens stay mounted under a pushed one. Rendering rows
  // while the store is bound to a DIFFERENT session made every unfocused
  // transcript churn cells (Fabric mount moves) during/after push/pop
  // transitions — moves against views the transition still retained,
  // the OPENCODE-MOBILE-7 producer. Rows render only when the store is
  // bound to this route's id; a mismatch is empty data under the opaque
  // loading overlay, so the previous session's rows never show either.
  const sessionBound = currentSession?.id === id
  const isLoading = storeLoading || !sessionBound
  const loadingMore = useSessions((s) => s.loadingMore)
  const hasMore = useSessions((s) => s.hasMore)
  const droppedParts = useSessions((s) => s.droppedParts)
  const historyLimited = useSessions((s) => s.historyLimited)
  const couldntLoad = useSessions((s) => s.couldntLoad)
  const error = useSessions((s) => s.error)
  const selectSession = useSessions((s) => s.selectSession)
  const sendMessage = useSessions((s) => s.sendMessage)
  const abortSession = useSessions((s) => s.abortSession)
  const loadOlderMessages = useSessions((s) => s.loadOlderMessages)
  const revertToMessage = useSessions((s) => s.revertToMessage)
  const unrevertSession = useSessions((s) => s.unrevertSession)

  // Derive sending state for this specific session
  const isSending = useSessions((s) => !!(currentSession && s.sending[currentSession.id]))
  const sessionStatus = useEvents((s) => (currentSession?.id ? s.sessionStatus[currentSession.id] : undefined))
  const isAgentRunning = sessionStatus ? sessionStatus.type !== "idle" : isSending

  const authenticateForMessage = useAuth((s) => s.authenticateForMessage)
  const client = useConnections((s) => s.client)
  const clientForDirectory = useConnections((s) => s.clientForDirectory)

  // Use directory-aware client for sessions that belong to a project other than the active one
  const sessionClient = useMemo(
    () => (currentSession?.directory ? (clientForDirectory(currentSession.directory) ?? client) : client),
    [currentSession?.directory, clientForDirectory, client],
  )

  // Catalog (selector-narrowed, #262 round 2 — see sessions note above)
  const catalogAgents = useCatalog((s) => s.agents)
  const catalogCommands = useCatalog((s) => s.commands)
  const catalogProviders = useCatalog((s) => s.providers)
  const agents = Array.isArray(catalogAgents) ? catalogAgents : []
  const serverCommands = Array.isArray(catalogCommands) ? catalogCommands : []
  const providers = Array.isArray(catalogProviders) ? catalogProviders : []
  const agent = useCatalog((s) => s.agent) || ""
  const model = useCatalog((s) => s.model)
  const setModel = useCatalog((s) => s.setModel)
  const variant = useCatalog((s) => s.variant)
  const setVariant = useCatalog((s) => s.setVariant)
  const cycleAgent = useCatalog((s) => s.cycleAgent)

  // Permission & question state
  const sessionID = currentSession?.id
  const permissions = useEvents((s) => (sessionID ? s.permissions[sessionID] : undefined)) || []
  const questions = useEvents((s) => (sessionID ? s.questions[sessionID] : undefined)) || []

  const shortDir = getShortDir(currentSession?.directory)
  const [showScrollButton, setShowScrollButton] = useState(false)

  // Message navigation (#214) — docked strip, not floating controls.
  // `nav` is the placement-independent navigation math ported from draft
  // PR #215 (src/lib/message-navigation.ts); that PR's floating placement
  // and paddingRight:76 gutter were UX-rejected and are not carried over.
  // `navigation` is already taken by expo-router's useNavigation below,
  // hence the short name.
  const nav = useRef(new MessageNavigation()).current
  const navAttempts = useRef(0)
  // Set by a Previous tap at the oldest loaded message while older pages
  // exist: the load is in flight, advance into the new batch when it lands.
  const pendingNavLoad = useRef(false)
  // Index into nav.ids (newest first) of the current navigable message;
  // -1 while unknown. Mirrored into state so the strip counter and the
  // Previous/Next disabled states re-render on scroll and content change.
  const [currentNavIndex, setCurrentNavIndex] = useState(-1)
  // Ref mirror of currentNavIndex (#262 round 2): the index is computed
  // OUTSIDE the state updater and dispatched only on an actual change.
  // The old functional-updater shape could not eager-bail, so every
  // throttled scroll event scheduled a screen render (and a list window
  // update) even when the index was unchanged.
  const currentNavIndexRef = useRef(-1)
  const dispatchNavIndex = useCallback(() => {
    const next = nav.current()
    if (currentNavIndexRef.current !== next) {
      currentNavIndexRef.current = next
      setCurrentNavIndex(next)
    }
  }, [nav])
  // Last drag start (#262 round 2): auto-follow is suppressed briefly
  // after the user grabs the list, so a token landing inside the 100ms
  // scroll-throttle window cannot yank the list back to the bottom on a
  // stale offset reading.
  const lastDragAtRef = useRef(0)
  // Live scroll offset for the auto-follow effect and the anchor
  // compensation above: refs, not state, so scroll frames never
  // re-render the screen.
  const scrollOffsetRef = useRef(0)
  const nearEndRef = useRef(false)
  // Live list metrics for the parked-edge load-older recovery (#331):
  // content size and viewport height tracked outside scroll events
  // (onContentSizeChange / onLayout are not throttled), so the chain
  // trigger can compute distance-to-end on a timer even when the
  // trailing scroll event was throttled away at the pinned edge.
  const contentSizeRef = useRef(0)
  const viewportHeightRef = useRef(0)
  // Event-consistent distance-to-end (from the last scroll event's own
  // metrics) and native viewability of the oldest row. Content-size
  // arithmetic across separately-updated refs overstates the distance
  // by the cumulative row-height estimate error (run 47966596556:
  // measured dist=8095px at the pinned edge), which starved every
  // distance band; viewability is native-measured and cannot drift.
  const distToEndRef = useRef(Number.POSITIVE_INFINITY)
  // Last user-driven scroll event time: insert-jump compensation must
  // not fight an active user scroll (see compensation effect).
  const lastUserScrollAtRef = useRef(0)
  const oldestViewableRef = useRef(false)
  const messageCountRef = useRef(0)
  const viewabilityConfigRef = useRef({ itemVisiblePercentThreshold: 1 })
  const onViewableItemsChangedRef = useRef(
    ({ viewableItems }: { viewableItems: Array<{ index: number | null }> }) => {
      oldestViewableRef.current = isOldestRowViewable(
        viewableItems.map((v) => v.index ?? -1),
        messageCountRef.current,
      )
    },
  )
  const parkedOffsetRef = useRef(0)
  const parkedTicksRef = useRef(0)
  // Edge intent (#331 hp7b, run 48050495239): once an edge trigger
  // engages, paging intent holds across prepends (a fallback prepend
  // adds ~66 viewports, so distance bands alone stall the chain
  // until full re-traversal). Anchor = offset at engagement; intent
  // clears when the reader scrolls back toward newer past the
  // deadband, when older pages run out, or when interval retries
  // stop producing growth (refused/stalled load).
  const edgeIntentRef = useRef(false)
  const edgeIntentAnchorRef = useRef(0)
  const edgeIntentStallRef = useRef(0)
  const edgeIntentLengthRef = useRef(-1)

  // Stable list metrics (#262, see src/lib/list-layout.ts): row wrappers
  // keep identity per message id across streamed tokens, measured heights
  // are cached by id, and the getItemLayout table is rebuilt at most once
  // per animation frame after a real height change — never synchronously
  // from a layout callback.
  const rowCache = useRef(new Map<string, Row>()).current
  const heightCache = useRef(new Map<string, number>()).current
  // Measured member/header heights for intra-cell anchor offsets (#360
  // AC8): members keyed msg:{id} + structural signature, headers by
  // sequence key. Estimates stand in until first measurement (§6).
  const memberHeightCache = useRef(new Map<string, number>()).current
  const headerHeightCache = useRef(new Map<string, number>()).current
  const [layoutVersion, setLayoutVersion] = useState(0)
  const layoutRaf = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  const seekRaf = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  // Ref mirror of showScrollButton so handleScroll only dispatches the
  // setter when the boolean actually flips (#262 cascade breaker).
  const showScrollButtonRef = useRef(false)

  const scheduleLayoutBump = useCallback(() => {
    if (layoutRaf.current != null) return
    layoutRaf.current = requestAnimationFrame(() => {
      layoutRaf.current = null
      setLayoutVersion((v) => v + 1)
    })
  }, [])

  const recordHeight = useCallback(
    (messageId: string, height: number) => {
      if (recordMeasuredHeight(heightCache, messageId, height)) scheduleLayoutBump()
    },
    [heightCache, scheduleLayoutBump],
  )

  const cancelScheduledSeek = useCallback(() => {
    if (seekRaf.current != null) {
      cancelAnimationFrame(seekRaf.current)
      seekRaf.current = null
    }
  }, [])

  // SSE reconnect banner
  const reconnectAttempts = useEvents((s) => s.reconnectAttempts)
  const lastDisconnectReason = useEvents((s) => s.lastDisconnectReason)
  const [showConnectedFlash, setShowConnectedFlash] = useState(false)
  const prevReconnecting = useRef(false)

  // Voice input — transcript appends to the text input on completion
  const speech = useSpeech(
    useCallback((text: string) => {
      setInput((prev) => (prev ? prev + " " + text : text))
    }, []),
  )

  // Surface speech recognition failures (e.g. mic permission denied). Keyed
  // on the error value itself so it only fires once per distinct error, not
  // on every re-render while it remains set.
  useEffect(() => {
    if (!speech.error) return
    Alert.alert(t("session.alerts.speechErrorTitle"), t("session.alerts.speechErrorMessage"))
  }, [speech.error, t])

  // Slash command state
  const slashActive = input.startsWith("/") && !input.includes(" ")
  const slashQuery = slashActive ? input.slice(1) : ""

  const allCommands = useMemo<SlashCommand[]>(() => {
    const custom: SlashCommand[] = serverCommands.map((cmd) => ({
      trigger: cmd.name,
      title: cmd.name,
      description: cmd.description,
      icon: "code-slash-outline",
      type: "custom",
    }))
    return [...custom, ...BUILTIN_COMMANDS]
  }, [serverCommands])

  // While a revert is pending, the reverted message and everything after it
  // still exist server-side (cleanup only runs on the next prompt/unrevert)
  // — hide them client-side so editing feels immediate. Message IDs are
  // lexicographically sortable, same comparison the TUI uses. Optimistic
  // "temp-" IDs (assigned client-side before the server responds, see
  // sendMessage) aren't part of that sort order — always keep them so a
  // message sent concurrently with a revert isn't hidden.
  const revertMessageID = currentSession?.revert?.messageID

  // Inverted FlatList: data is reversed (newest first) so newest renders
  // at bottom. Wrappers are reused per message id while the message and
  // its parts are unchanged (#262): without this every streamed token
  // minted fresh row objects for the whole transcript, defeating cell
  // bail-outs and feeding VirtualizedList's window-update cascade.
  const messageData = useMemo(
    () =>
      sessionBound
        ? buildMessageRows(messages || [], parts, rowCache, (msg) =>
            !revertMessageID || msg.id.startsWith("temp-") || msg.id < revertMessageID,
          )
        : EMPTY_ROWS,
    [sessionBound, messages, parts, revertMessageID, rowCache],
  )

  // Display rows (#360): Ultra Compact collapses runs of >= 2 empty
  // assistant steps into one sequence row (formation over oldest-first
  // rows, reversed for the inverted list); other modes keep one row per
  // message with namespaced keys. The collapse cache keeps unchanged
  // display rows referentially stable across streamed tokens (#262).
  const sequenceCache = useRef(new Map<string, unknown>()).current
  const displayData = useMemo<Display[]>(() => {
    if (!sessionBound) return EMPTY_DISPLAY
    if (chatDisplayMode !== "ultra") return messageDisplayRows(messageData, sequenceCache)
    const oldestFirst = [...messageData].reverse()
    return collapseSequences(oldestFirst, droppedParts, sequenceCache).reverse()
  }, [sessionBound, messageData, chatDisplayMode, droppedParts, sequenceCache])

  // Sequence reducer wiring (#360 §4.4): membership/modeEnter/sessionReset
  // dispatch synchronously during render (render-phase state adjustment)
  // before ultra cells mount, guarded by a dispatch signature so an
  // unchanged index never re-dispatches. Mode switches dispatch only on
  // ultra-boundary crossings.
  const sequenceIndex = useMemo(
    () =>
      chatDisplayMode === "ultra" && sessionBound
        ? buildSequenceIndex([...displayData].reverse(), [...messageData].reverse(), droppedParts)
        : null,
    [chatDisplayMode, sessionBound, displayData, messageData, droppedParts],
  )
  const [seqDispatch, setSeqDispatch] = useState<{ key: string; sessionId: string }>({ key: "", sessionId: "" })
  const seqDispatchKey = `${id}|${chatDisplayMode}|${sequenceIndex ? JSON.stringify(sequenceIndex) : ""}`
  if (seqDispatchKey !== seqDispatch.key) {
    const sessionChanged = seqDispatch.sessionId !== "" && seqDispatch.sessionId !== id
    setSeqDispatch({ key: seqDispatchKey, sessionId: id })
    if (sessionChanged) dispatchSeq({ type: "sessionReset", mode: chatDisplayMode })
    if (chatDisplayMode === "ultra" && sequenceIndex) {
      if (sessionChanged || seqState.mode === "ultra") {
        dispatchSeq({ type: "membership", nextIndex: sequenceIndex })
      } else {
        dispatchSeq({ type: "modeEnter", nextIndex: sequenceIndex })
      }
    } else if (!sessionChanged && seqState.mode === "ultra") {
      dispatchSeq({ type: "modeExit", toMode: chatDisplayMode })
    }
  }

  // Staging (#360 §4.4): expanded, cell-mounted sequences mount the rest
  // of their window target at most +20 member bubbles per frame.
  useEffect(() => {
    if (seqState.mode !== "ultra") return
    const pending = [...seqState.sequences.entries()].filter(
      ([key, entry]) =>
        entry.expanded &&
        seqState.mountedCells.has(key) &&
        entry.mountedCount < Math.min(entry.targetWindowCount, entry.total),
    )
    if (pending.length === 0) return
    const raf = requestAnimationFrame(() => {
      for (const [key] of pending) dispatchSeq({ type: "stagingTick", key })
    })
    return () => cancelAnimationFrame(raf)
  }, [seqState])

  // Stable metrics source for VirtualizedList (#262): prefix-sum offsets
  // over the id-keyed height cache, snapshotted per render pass. Measured
  // frames still win inside the list for mounted cells; this table makes
  // unmounted and index-shifted cells deterministic instead of estimate-
  // and jitter-driven, so the window update bails instead of nesting.
  const layoutIds = useMemo(() => displayData.map((row) => row.key), [displayData])
  // Per-row content-derived height estimates for unmeasured rows
  // (#331): a capped huge bubble estimated at the constant fallback
  // jumps the content size by its full height on first measurement.
  // Sequence estimates (#360 §6) use the anchor-end target subset, not
  // mounted count, so staging never shifts offsets.
  const rowEstimates = useMemo(
    () =>
      new Map(
        displayData.map((row) => {
          if (row.kind === "message") {
            return [row.key, estimateMessageRowHeightPx(row.row.message, row.row.parts)] as const
          }
          const entry = seqState.sequences.get(row.key)
          const target = entry ? Math.min(entry.targetWindowCount, row.members.length) : 0
          const subset =
            entry?.windowAnchor === "tail" ? row.members.slice(row.members.length - target) : row.members.slice(0, target)
          return [
            row.key,
            estimateSequenceRowHeightPx({
              expanded: !!entry?.expanded,
              hasSubline: row.summary.hasSubline,
              fontScale,
              memberEstimates: subset.map((member) => estimateMessageRowHeightPx(member.message, member.parts)),
              eventualShowMore: !!entry && entry.targetWindowCount < entry.total,
            }),
          ] as const
        }),
      ),
    [displayData, seqState.sequences, fontScale],
  )
  // Measured heights key by display-row key + content-addressed version
  // for sequences (#360 §6); plain rows keep their msg: key.
  const heightKeyByDisplay = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of displayData) {
      if (row.kind === "message") {
        map.set(row.key, row.key)
        continue
      }
      const entry = seqState.sequences.get(row.key)
      const mounted = mountedSequenceMembers(row.members, entry)
      map.set(
        row.key,
        `${row.key}|${sequenceHeightVersion({
          expanded: !!entry?.expanded,
          mountedMemberIds: mounted.map((member) => member.message.id),
          eventualShowMore: !!entry && entry.targetWindowCount < entry.total,
          hasSubline: row.summary.hasSubline,
          memberSignatures,
          fontScale,
          width: windowWidth,
        })}`,
      )
    }
    return map
  }, [displayData, seqState.sequences, memberSignatures, fontScale, windowWidth])
  const heightKeyRef = useRef(heightKeyByDisplay)
  heightKeyRef.current = heightKeyByDisplay
  const layoutTable = useMemo(() => {
    const heights = new Map<string, number>()
    for (const [displayKey, heightKey] of heightKeyByDisplay) {
      const height = heightCache.get(heightKey)
      if (height !== undefined) heights.set(displayKey, height)
    }
    return buildLayoutTable(layoutIds, heights, MESSAGE_LIST_TOP_PADDING, undefined, rowEstimates)
  }, [layoutIds, layoutVersion, heightCache, rowEstimates, heightKeyByDisplay])
  // Orphan measured-height entries are pruned when their key/version
  // ceases to exist (#360 §6).
  useLayoutEffect(() => {
    const live = new Set(heightKeyByDisplay.values())
    for (const key of heightCache.keys()) {
      if (!live.has(key)) heightCache.delete(key)
    }
    const liveMembers = new Set(displayData.flatMap((row) => displayMemberIds(row).map(messageRowKey)))
    for (const key of memberHeightCache.keys()) {
      if (!liveMembers.has(key.split("|")[0])) memberHeightCache.delete(key)
    }
    const liveSequences = new Set(
      displayData.filter((row) => row.kind === "sequence").map((row) => row.key),
    )
    for (const key of headerHeightCache.keys()) {
      if (!liveSequences.has(key)) headerHeightCache.delete(key)
    }
  }, [heightKeyByDisplay, heightCache, displayData, memberHeightCache, headerHeightCache])
  const getItemLayout = useCallback(
    (_data: ArrayLike<Display> | null | undefined, index: number) => layoutForIndex(layoutTable, index),
    [layoutTable],
  )

  // Insert-jump compensation replacing maintainVisibleContentPosition
  // (#262 round 2, see the module note above): when the metrics table
  // moves the anchor row's offset — a turn inserted at index 0, the
  // streaming cell growing, a deletion — a reader scrolled up into
  // history keeps their place by shifting the scroll offset by exactly
  // that delta. The anchor is the row at the viewport's newest edge,
  // refreshed on every scroll event. Compensation is skipped while
  // following at the bottom (auto-follow owns the offset there) and
  // while a seek is in flight (the seek re-derives its destination
  // from measured frames). The scroll event it produces lands on
  // ref-guarded handlers and cannot rebuild the table, so it cannot
  // cycle; anchor identity dispatch is change-guarded the same way.
  const layoutRef = useRef<AnchorSnapshot | null>(null)
  const anchorRef = useRef<{ id: string; memberId: string | null; offset: number } | null>(null)
  // Reducer anchor/nav identity dispatch guards (#360 §4.4): dispatch
  // anchorUpdate/navUpdate only when the recorded member/row changes,
  // never per scroll frame.
  const lastAnchorDispatchRef = useRef("")
  const lastNavDispatchRef = useRef("")
  const messageIdsOldestFirst = useMemo(
    () => [...messageData].reverse().map((row) => row.message.id),
    [messageData],
  )
  const messageIdsRef = useRef<string[]>([])
  messageIdsRef.current = messageIdsOldestFirst
  const dispatchAnchorIdentity = useCallback((memberId: string, rowKey: string) => {
    const guard = `${rowKey}|${memberId}`
    if (lastAnchorDispatchRef.current === guard) return
    lastAnchorDispatchRef.current = guard
    dispatchSeq({
      type: "anchorUpdate",
      memberId,
      rowKey,
      ...messageNeighbors(messageIdsRef.current, memberId),
    })
  }, [])
  // Capture the scroll anchor from a layout snapshot: row at the
  // viewport's newest edge; inside an expanded sequence, the mounted
  // member at the reference offset (header/show-more area -> oldest
  // mounted, §6); collapsed sequence -> oldest member; plain bubble
  // -> itself. Records member identity in the reducer too.
  const captureAnchor = useCallback(
    (snapshot: AnchorSnapshot, scrollOffset: number) => {
      const index = indexAtOffset(snapshot.table, scrollOffset)
      const row = snapshot.display[index]
      if (!row || snapshot.ids[index] !== row.key) return
      const cell = anchorCellForRow(
        row,
        snapshot.sequences.get(row.key),
        snapshot.memberHeights,
        snapshot.headerHeights,
        snapshot.memberSignatures,
        snapshot.fontScale,
      )
      let memberId = displayMemberIds(row)[0]
      if (cell) {
        const intraOffset = snapshot.table.lengths[index] - (scrollOffset - snapshot.table.offsets[index])
        memberId = anchoredMemberAtIntraOffset(cell, intraOffset) ?? memberId
      }
      anchorRef.current = {
        id: row.key,
        memberId,
        offset:
          snapshot.table.offsets[index] +
          anchorWithinRow(
            snapshot.table.lengths[index],
            cell ? sequenceMemberTopOffset(cell, memberId) : null,
          ),
      }
      dispatchAnchorIdentity(memberId, row.key)
    },
    [dispatchAnchorIdentity],
  )
  // Anchor/nav identity across formation and mode changes (#360 §6):
  // nav target/anchor remap by member identity before nav sync reads
  // them. The scroll anchor is NOT remapped here — compensation below
  // carries its prev-key -> next-key pair, or the delta is null on
  // every cross-kind transition (AC8).
  const prevDisplayRef = useRef<Display[]>(EMPTY_DISPLAY)
  useLayoutEffect(() => {
    const prev = prevDisplayRef.current
    prevDisplayRef.current = displayData
    if (prev === displayData || prev.length === 0) return
    const remap = (key: string | undefined) =>
      key ? (mapDisplayRowKey(prev, displayData, key) ?? key) : key
    if (nav.target) nav.target = remap(nav.target)
    if (nav.anchor) nav.anchor = { ...nav.anchor, id: remap(nav.anchor.id)! }
  }, [displayData, nav])
  useLayoutEffect(() => {
    const prev = layoutRef.current
    const snapshot: AnchorSnapshot = {
      ids: layoutIds,
      table: layoutTable,
      display: displayData,
      sequences: seqState.sequences,
      memberHeights: new Map(memberHeightCache),
      headerHeights: new Map(headerHeightCache),
      memberSignatures,
      fontScale,
    }
    layoutRef.current = snapshot
    if (!prev || !anchorRef.current) return
    if (nav.target) return
    if (isAtBottom(scrollOffsetRef.current)) return
    // Never fight an active user scroll: measurement refinements
    // (estimate -> actual) of rows above the anchor shrink the
    // anchor's table offset on every fast-scroll batch, and
    // compensating each batch pulls the offset back by the swipe's
    // own progress — the list freezes short of the older edge
    // (hp5/hp7b, run 47991072663: offset pinned 6021px from the end
    // for 30 min under continuous swipes). While the user is
    // scrolling the native offset is user-owned; re-anchor at the
    // current offset so the next stationary compensation (insertion
    // / streaming growth) measures from here.
    if (Date.now() - lastUserScrollAtRef.current < 600) {
      captureAnchor(snapshot, scrollOffsetRef.current)
      return
    }
    // Anchor compensation (AC8): follow the anchored member from its
    // previous display row to its containing next row, carrying the
    // prev-key -> next-key pair plus intra-cell member offsets (tail
    // show-more / live-append slide move the member inside the cell).
    // Whenever either side is a sequence the within-row reference
    // applies on every rebuild — same-key length growth below the
    // member (staging settle, live append, show-more, estimate ->
    // measured) moves the reference by the growth even though key and
    // intra-cell top are unchanged. Plain -> plain keeps the #262
    // row-offset delta. Reference falls back to the row top edge when
    // the member is not mounted on a side (collapsed, slid out, not
    // yet staged). Pair construction: anchorReferencePair.
    const prevRow = prev.display.find((row) => row.key === anchorRef.current!.id)
    const memberId =
      anchorRef.current.memberId ?? (prevRow ? displayMemberIds(prevRow)[0] : null)
    const sameRow = displayData.find((row) => row.key === prevRow?.key)
    const nextRow =
      (memberId && sameRow && displayMemberIds(sameRow).includes(memberId)
        ? sameRow
        : memberId
          ? displayData.find((row) => displayMemberIds(row).includes(memberId))
          : undefined) ??
      displayData.find(
        (row) => row.key === mapDisplayRowKey(prev.display, displayData, anchorRef.current!.id),
      )
    if (!prevRow || !nextRow || !memberId) {
      captureAnchor(snapshot, scrollOffsetRef.current)
      return
    }
    const prevIndex = prev.ids.indexOf(prevRow.key)
    const nextIndex = layoutIds.indexOf(nextRow.key)
    if (prevIndex < 0 || nextIndex < 0) {
      captureAnchor(snapshot, scrollOffsetRef.current)
      return
    }
    const prevCell = anchorCellForRow(
      prevRow,
      prev.sequences.get(prevRow.key),
      prev.memberHeights,
      prev.headerHeights,
      prev.memberSignatures,
      prev.fontScale,
    )
    const nextCell = anchorCellForRow(
      nextRow,
      seqState.sequences.get(nextRow.key),
      memberHeightCache,
      headerHeightCache,
      memberSignatures,
      fontScale,
    )
    const prevIntra = prevCell ? sequenceMemberTopOffset(prevCell, memberId) : null
    const nextIntra = nextCell ? sequenceMemberTopOffset(nextCell, memberId) : null
    const pair = anchorReferencePair(
      {
        rowKey: prevRow.key,
        kind: prevRow.kind,
        rowLength: prev.table.lengths[prevIndex],
        intraTop: prevIntra,
      },
      {
        rowKey: nextRow.key,
        kind: nextRow.kind,
        rowLength: layoutTable.lengths[nextIndex],
        intraTop: nextIntra,
      },
    )
    const delta = anchorReferenceDelta(prev.ids, prev.table, layoutIds, layoutTable, pair.prev, pair.next)
    if (delta === null) {
      captureAnchor(snapshot, scrollOffsetRef.current)
      return
    }
    // Identity migrates even when no pixel shift is needed.
    anchorRef.current = {
      id: nextRow.key,
      memberId,
      offset: layoutTable.offsets[nextIndex] + pair.next.withinRow,
    }
    dispatchAnchorIdentity(memberId, nextRow.key)
    if (Math.abs(delta) <= 0.5) return
    const nextOffset = Math.max(0, scrollOffsetRef.current + delta)
    // nav.expected makes observe() accept this programmatic offset and
    // ignore stale scroll callbacks queued before it.
    nav.expected = nextOffset
    scrollOffsetRef.current = nextOffset
    if (nav.anchor && nav.anchor.id === nextRow.key) {
      nav.anchor = { ...nav.anchor, offset: nextOffset }
    }
    flatListRef.current?.scrollToOffset({ offset: nextOffset, animated: false })
  }, [
    layoutTable,
    layoutIds,
    displayData,
    seqState.sequences,
    memberSignatures,
    fontScale,
    memberHeightCache,
    headerHeightCache,
    captureAnchor,
    dispatchAnchorIdentity,
    nav,
  ])

  // Navigable set (#214 AF-3): user + assistant messages with visible
  // content. The SDK types roles as "user" | "assistant" only, and
  // MessageBubble renders a visible bubble (role header at minimum) for
  // every message, so there are no in-list invisible rows to skip —
  // banners, status and prompts all live outside the FlatList. The filter
  // stays as the explicit predicate so a future role can't silently join
  // the navigation set.
  // Display-row keys (#360 §6): a sequence is one navigable stop.
  const navigableIds = useMemo(
    () =>
      displayData
        .filter(
          (item) =>
            item.kind === "sequence" || item.row.message.role === "user" || item.row.message.role === "assistant",
        )
        .map((item) => item.key),
    [displayData],
  )
  // Sync the navigation model in a layout effect, never during render
  // (#262 round 2): render-phase mutation of the object scroll/layout
  // handlers read made current() order-dependent within a commit.
  // Layout effects run before paint and before the passive effects
  // below that read nav.current(), so no reader sees a stale id set.
  useLayoutEffect(() => {
    nav.sync(navigableIds)
  }, [navigableIds, nav])
  // Nav identity into the reducer (#360 §4.4): navUpdate on scroll/nav
  // current-row change (guarded), so mode re-entry and membership
  // reconciliation consume a real nav record, member identity retained.
  useEffect(() => {
    if (currentNavIndex < 0) return
    const rowKey = navigableIds[currentNavIndex]
    const row = rowKey ? displayData.find((item) => item.key === rowKey) : undefined
    if (!row) return
    const memberId = displayMemberIds(row)[0]
    const guard = `${row.key}|${memberId}`
    if (lastNavDispatchRef.current === guard) return
    lastNavDispatchRef.current = guard
    dispatchSeq({
      type: "navUpdate",
      memberId,
      rowKey: row.key,
      ...messageNeighbors(messageIdsRef.current, memberId),
    })
  }, [currentNavIndex, navigableIds, displayData])

  // Scroll-event-driven seek (#262 round 2): each attempt is driven by
  // an event that can actually change the outcome — the target's frame
  // landing (scheduleSeek from cell onLayout), a scroll event (the
  // list moved; handleScroll re-drives), or a metrics-table rebuild
  // (the effect below). The old 100ms polling timer phase-locked with
  // the 100ms scroll throttle and kept the window fill active across
  // token/turn boundaries. Attempts stay capped inside nav.seek.
  const seekMessage = useCallback(() => {
    if (flatListRef.current) nav.seek(flatListRef.current, navAttempts.current++)
  }, [nav])

  // Seek execution deferred out of cell onLayout (#262): a scroll issued
  // synchronously inside the layout callback re-enters VirtualizedList's
  // window update mid-commit. Layout callbacks only record the frame and
  // schedule; the seek runs coalesced after the layout commit. Taps call
  // seekMessage directly — discrete events, not layout callbacks.
  const scheduleSeek = useCallback(() => {
    if (seekRaf.current != null) return
    seekRaf.current = requestAnimationFrame(() => {
      seekRaf.current = null
      seekMessage()
    })
  }, [seekMessage])

  // A metrics-table rebuild can move the seek destination (estimate →
  // measured) without a scroll or layout event for the target cell:
  // re-drive a pending seek from the table change itself.
  useEffect(() => {
    if (nav.target) scheduleSeek()
  }, [layoutTable, nav, scheduleSeek])

  // Cell renderer that records each row's measured frame for navigation.
  // Frames arrive via onLayout as rows mount or resize (streaming growth)
  // and are dropped when a row unmounts; a pending seek resumes as soon as
  // its target's frame lands (see seekMessage above).
  const MessageCell = useCallback(
    (props: CellRendererProps<Display>) => {
      const displayKey = props.item.key
      const { onLayout, ...cell } = props
      useEffect(() => () => {
        nav.frames.delete(displayKey)
      }, [displayKey, nav])
      return (
        <View
          {...cell}
          onLayout={(event) => {
            nav.frames.set(displayKey, event.nativeEvent.layout)
            // Heights key by display key + sequence height version (#360 §6).
            recordHeight(heightKeyRef.current.get(displayKey) ?? displayKey, event.nativeEvent.layout.height)
            onLayout?.(event)
            if (nav.target === displayKey) scheduleSeek()
          }}
        >
          {props.children}
        </View>
      )
    },
    [nav, recordHeight, scheduleSeek],
  )

  // New session: drop any in-flight seek, target and anchor — the frames
  // belong to the previous transcript.
  useEffect(() => {
    nav.manual()
    nav.frames.clear()
    pendingNavLoad.current = false
    currentNavIndexRef.current = -1
    setCurrentNavIndex(-1)
    anchorRef.current = null
    layoutRef.current = null
    // Heights and row wrappers belong to the previous transcript; temp-
    // ids can collide across sessions, so neither cache carries over.
    rowCache.clear()
    heightCache.clear()
    memberHeightCache.clear()
    headerHeightCache.clear()
    lastAnchorDispatchRef.current = ""
    lastNavDispatchRef.current = ""
    sequenceCache.clear()
    setMemberSignatures({})
    setLayoutVersion((v) => v + 1)
    return () => {
      cancelScheduledSeek()
      if (layoutRaf.current != null) {
        cancelAnimationFrame(layoutRaf.current)
        layoutRaf.current = null
      }
    }
  }, [id, nav, rowCache, heightCache, sequenceCache, cancelScheduledSeek])

  // Tracks the latest composer text without pulling `input` into startEditFlow's
  // deps — kept as a plain ref assignment (not state) so the callback stays
  // referentially stable across keystrokes for MessageBubble's memo comparator.
  const inputRef = useRef(input)
  inputRef.current = input

  const applyRevertResult = useCallback((result: Awaited<ReturnType<typeof revertToMessage>>) => {
    if (!result.ok) {
      if (result.reason === "too-large") {
        // Byte-bound guard (#331 §2.6): the server-side revert stands,
        // but the composer is left untouched — prefilling a truncated
        // prefix would silently lose the unloaded content on resend.
        Alert.alert(t("session.alerts.editFailedTitle"), t("session.revertTooLarge"))
      } else if (result.reason === "unsupported") {
        Alert.alert(t("session.alerts.notSupportedTitle"), t("session.alerts.notSupportedMessage"))
      } else if (result.reason === "auth") {
        Alert.alert(t("session.alerts.revertAuthFailedTitle"), t("session.alerts.revertAuthFailedMessage"))
      } else {
        Alert.alert(t("session.alerts.editFailedTitle"), t("session.alerts.editFailedMessage"))
      }
      return
    }
    setInput(result.text)
    // Restore attachments in the same shape the composer's own picker
    // functions (pickFromLibrary/pickFromCamera/pasteFromClipboard) use.
    setAttachments(
      result.files
        .filter((f): f is typeof f & { url: string; mime: string } => !!f.url && !!f.mime)
        .map((f) => ({ uri: f.url, mime: f.mime, filename: f.filename })),
    )
  }, [t])

  // Full-screen selectable view: native text selection can't be trusted inside
  // FlatList rows on Android (react-native#46999), so selection happens in a
  // plain ScrollView outside the list. Reached from the assistant bubble's
  // "Select text" button (a tap — assistant bubbles have no long-press) and
  // from the user bubble's long-press action sheet. Covers the whole message:
  // assistant text, reasoning and tool calls (name/input/result/error), not
  // just text parts. Stable so MessageBubble's memo comparator can bail early.
  const openSelectTextSheet = useCallback(
    (messageID: string) => {
      const state = useSessions.getState()
      const messageParts = state.parts[messageID] || []
      setTextSheet(
        messagePartsToSelectableText(
          messageParts,
          {
            thinking: t("session.sheet.thinking"),
            tool: t("session.sheet.tool"),
            input: t("session.sheet.input"),
            result: t("session.sheet.result"),
            error: t("session.sheet.error"),
            file: t("session.sheet.file"),
            truncated: (size) => t("session.partTruncatedCopy", { size }),
            stub: (size) => t("session.partStub", { size }),
            fileTooLarge: (size) => t("session.imageTooLarge", { size }),
            partsDropped: (count) => t("session.partsDropped", { count }),
            sheetTruncated: t("session.sheetTruncated"),
          },
          state.droppedParts[messageID] ?? 0,
        ),
      )
    },
    [t],
  )

  // Editing a user message reverts the session to it and loads it into the
  // composer. Reached from the user bubble's "Edit" button and from its
  // long-press action sheet. Stable so MessageBubble's memo comparator bails.
  const startEditFlow = useCallback(
    (messageID: string) => {
      const doRevert = async () => {
        const result = await useSessions.getState().revertToMessage(messageID)
        applyRevertResult(result)
      }
      // Editing overwrites the composer — don't silently clobber an
      // in-progress unsent draft.
      if (inputRef.current.trim()) {
        Alert.alert(
          t("session.alerts.replaceDraftTitle"),
          t("session.alerts.replaceDraftMessage"),
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("session.actions.replace"), style: "destructive", onPress: doRevert },
          ],
          { cancelable: false },
        )
        return
      }
      doRevert()
    },
    [applyRevertResult, t],
  )

  // Message actions live in the bubble header as buttons (Select text / Edit),
  // so there is no long-press action sheet here any more — holding a message
  // must not pop a menu, because a long-press on the bubble competed with
  // horizontal scrolling in code blocks and with text selection.

  const scrollToBottom = useCallback(
    (animated = true) => {
      // Latest resets the logical viewport before its native callback
      // arrives, so a stale scroll event queued mid-jump can't resurrect
      // the old position (see the "Latest resets" regression in
      // message-navigation.test.ts).
      nav.manual(0)
      cancelScheduledSeek()
      flatListRef.current?.scrollToOffset({ offset: 0, animated })
    },
    [nav, cancelScheduledSeek],
  )

  // Follow new content (issue #155: "Message cannot be scrolled automatically").
  //
  // scrollToBottom() was previously only wired to the manual scroll button, so
  // nothing followed an arriving or streaming message. New messages are
  // inserted at index 0 of this inverted list, so without an explicit
  // scroll they would park just outside the viewport; the anchor
  // compensation above holds a scrolled-up reader's place instead, and
  // this effect follows only a reader already at the bottom.
  //
  // Only when the user is already at the bottom: someone who scrolled up to
  // read history must not be yanked back down mid-sentence. See
  // src/lib/auto-scroll.ts.
  const newest = messageData[0]
  const contentSignature = transcriptSignature(
    messageData.length,
    newest ? (newest.parts || []).reduce((n, part) => n + (part.text?.length ?? 0), 0) : 0,
  )
  const prevSignatureRef = useRef<string | null>(null)
  useEffect(() => {
    const auto = shouldAutoScroll({
      offsetY: scrollOffsetRef.current,
      previousSignature: prevSignatureRef.current,
      currentSignature: contentSignature,
      // #262 round 2: the offset ref is throttle-stale for up to 100ms
      // after a drag starts; suppress follow briefly so a token landing
      // in that window cannot yank the list on a stale reading.
      dragSuppressed: Date.now() - lastDragAtRef.current < 150,
    })
    prevSignatureRef.current = contentSignature
    // Non-animated follow (#262): an animated scroll per streamed token
    // emits a scroll-event stream that keeps re-entering the list's
    // window update. The explicit Latest tap keeps its animation.
    if (auto) scrollToBottom(false)
  }, [contentSignature, scrollToBottom])

  // Re-select on every focus, not just mount. currentSession/messages/
  // permissions are a single global store, and the native stack keeps screens
  // underneath a pushed one mounted. Without re-selecting on focus, navigating
  // to another session and back would leave this screen bound to the *other*
  // session's data (and its permission/question prompts) — so a user could
  // approve the wrong session's tool call. useFocusEffect re-binds this screen
  // to its own session whenever it becomes visible again.
  useFocusEffect(
    useCallback(() => {
      if (!id) return
      // Refresh the agent/model catalog for this session's project so a stale
      // agent from another project can't be sent (and error) here.
      useCatalog.getState().load(directory)
      selectSession(id, directory).then(() => {
        // Re-fetch pending permissions/questions from the server to recover from
        // missed SSE events or failed optimistic removals
        const connState = useConnections.getState()
        const c = directory ? (connState.clientForDirectory(directory) ?? connState.client) : connState.client
        if (c) refreshPending(c, id)
      })
    }, [id, directory]),
  )

  // Sync model chip from latest assistant message
  useEffect(() => {
    if (!messages || messages.length === 0) return
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role === "assistant" && msg.providerID && msg.modelID) {
        setModel({ providerID: msg.providerID, modelID: msg.modelID })
        return
      }
      if (msg.role === "user" && msg.model) {
        setModel(msg.model)
        return
      }
    }
  }, [currentSession?.id, messages?.length])

  // Slash command handler
  const handleSlashSelect = useCallback(
    (cmd: SlashCommand) => {
      if (cmd.type === "builtin") {
        switch (cmd.trigger) {
          case "new":
            router.back()
            return
          case "model":
            setInput("")
            modelSheetRef.current?.expand()
            return
          case "agent":
            setInput("")
            cycleAgent()
            return
        }
      }
      setInput(`/${cmd.trigger} `)
    },
    [router, cycleAgent],
  )

  // --- Image picking ---

  // Convert any image (including HEIC/HEIF from iOS) to guaranteed JPEG bytes
  const MAX_DIMENSION = 1568 // Anthropic recommended max
  async function toJpeg(uri: string, width: number, height: number): Promise<Attachment> {
    const actions: ImageManipulator.Action[] = []
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      const scale = MAX_DIMENSION / Math.max(width, height)
      actions.push({ resize: { width: Math.round(width * scale), height: Math.round(height * scale) } })
    }
    const result = await ImageManipulator.manipulateAsync(uri, actions, {
      format: ImageManipulator.SaveFormat.JPEG,
      compress: 0.8,
      base64: true,
    })
    return {
      uri: result.uri,
      mime: "image/jpeg",
      filename: "image.jpg",
      width: result.width,
      height: result.height,
      base64: result.base64 || undefined,
    }
  }

  const pickFromLibrary = useCallback(async () => {
    let result: ImagePicker.ImagePickerResult
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: 10,
        quality: 1, // full quality - we compress in manipulator
      })
    } catch (err) {
      console.error("Failed to launch image library:", err)
      Alert.alert(t("session.alerts.imageFailedTitle"), t("session.alerts.imageFailedMessage"))
      return
    }
    if (result.canceled) return
    const settled = await Promise.allSettled(result.assets.map((a) => toJpeg(a.uri, a.width, a.height)))
    const items = settled.filter((r) => r.status === "fulfilled").map((r) => r.value)
    if (items.length) setAttachments((prev) => [...prev, ...items])
    if (settled.some((r) => r.status === "rejected")) {
      console.error(
        "Failed to process image(s):",
        settled.filter((r) => r.status === "rejected").map((r) => r.reason),
      )
      Alert.alert(t("session.alerts.imageFailedTitle"), t("session.alerts.imageFailedMessage"))
    }
  }, [t])

  const pickFromCamera = useCallback(async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync()
    if (!perm.granted) {
      Alert.alert(t("session.alerts.cameraPermissionTitle"), t("session.alerts.cameraPermissionMessage"))
      return
    }
    let result: ImagePicker.ImagePickerResult
    try {
      result = await ImagePicker.launchCameraAsync({ quality: 1 })
    } catch (err) {
      console.error("Failed to launch camera:", err)
      Alert.alert(t("session.alerts.imageFailedTitle"), t("session.alerts.imageFailedMessage"))
      return
    }
    if (result.canceled) return
    const a = result.assets[0]
    try {
      const item = await toJpeg(a.uri, a.width, a.height)
      setAttachments((prev) => [...prev, item])
    } catch (err) {
      console.error("Failed to process photo:", err)
      Alert.alert(t("session.alerts.imageFailedTitle"), t("session.alerts.imageFailedMessage"))
    }
  }, [t])

  const pasteFromClipboard = useCallback(async () => {
    // Try image first
    const hasImage = await Clipboard.hasImageAsync()
    if (hasImage) {
      const img = await Clipboard.getImageAsync({ format: "png" })
      if (img?.data) {
        const uri = img.data.startsWith("data:") ? img.data : `data:image/png;base64,${img.data}`
        const item = await toJpeg(uri, img.size.width, img.size.height)
        setAttachments((prev) => [...prev, item])
        return
      }
    }
    // Fall back to text
    const hasText = await Clipboard.hasStringAsync()
    if (hasText) {
      const text = await Clipboard.getStringAsync()
      if (text) {
        setInput((prev) => prev + text)
        return
      }
    }
    Alert.alert(t("session.alerts.emptyClipboardTitle"), t("session.alerts.emptyClipboardMessage"))
  }, [t])

  const removeAttachment = useCallback((index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index))
  }, [])

  // --- Send ---
  const handleSend = async () => {
    if (!input.trim() && attachments.length === 0) return
    const authenticated = await authenticateForMessage()
    if (!authenticated) {
      Alert.alert(t("session.alerts.authRequiredTitle"), t("session.alerts.authRequiredMessage"))
      return
    }

    const text = input.trim()
    const files = [...attachments]
    setInput("")
    setAttachments([])

    // Server slash commands (no attachments for commands)
    if (text.startsWith("/") && files.length === 0) {
      const [cmdName, ...args] = text.split(" ")
      const name = cmdName.slice(1)
      const match = serverCommands.find((c) => c.name === name)
      if (match && sessionClient && currentSession) {
        sessionClient.session
          .command(currentSession.id, {
            command: name,
            arguments: args.join(" "),
            agent,
            model: model ? `${model.providerID}/${model.modelID}` : undefined,
          })
          .catch((err) => console.error("Command failed:", err))
        return
      }
    }

    // Messages are queued server-side when the session is busy.
    // No need to abort - just send and it will be processed after current response.
    try {
      await sendMessage(text, model || undefined, agent || undefined, files, variant || undefined)
    } catch (err) {
      console.error("Send failed:", err)
      // Restore the user's text and attachments so their input isn't lost.
      setInput((prev) => (prev ? prev : text))
      setAttachments((prev) => (prev.length ? prev : files))
      Alert.alert(t("session.alerts.sendFailedTitle"), t("session.alerts.sendFailedMessage"))
    }
  }

  // Debounce: onEndReached can fire multiple times during a single scroll gesture
  const loadingTriggered = useRef(false)
  const handleLoadMore = useCallback(() => {
    nearEndRef.current = true
    if (hasMore && !loadingMore && !loadingTriggered.current) {
      loadingTriggered.current = true
      loadOlderMessages()
    }
  }, [hasMore, loadingMore, loadOlderMessages])

  // Reset trigger when loading finishes
  useEffect(() => {
    if (!loadingMore) loadingTriggered.current = false
  }, [loadingMore])

  // In inverted mode, offset 0 = bottom (newest message). The live
  // offset lives in scrollOffsetRef (declared with the nav refs above):
  // the auto-scroll effect needs the current position without taking
  // `offsetY` as a dependency, which would re-run it on every scroll
  // frame.
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent
      scrollOffsetRef.current = contentOffset.y
      contentSizeRef.current = contentSize.height
      viewportHeightRef.current = layoutMeasurement.height
      distToEndRef.current = contentSize.height - contentOffset.y - layoutMeasurement.height
      // End engagement for the load-older chain, wide hysteresis:
      // engage within 2 viewports of the end, disengage only beyond
      // 12 viewports. A prepend grows the distance-to-end by its own
      // height (~4 viewports per page) with no native compensation in
      // an inverted list; the old 0.5/4 bands dropped the engagement
      // on that growth and the chain stalled with hasMore=true
      // (hp5/hp7b, runs 47888885355 + 47934540362: viewport parked
      // ~3.5 viewports from the end, zero fetches for 30 min). The
      // 24-viewport disengage keeps the latch across prepends while
      // still releasing a reader who scrolls back to newer content.
      const distToEnd = contentSize.height - contentOffset.y - layoutMeasurement.height
      if (distToEnd < layoutMeasurement.height * 2) {
        nearEndRef.current = true
        // Scroll-driven load trigger: VirtualizedList fires
        // onEndReached once per content length, and a prepend can
        // consume that one firing while a load is still in flight
        // (guard-blocked) or before engagement re-arms — after
        // which no further scroll event re-fires it and paging
        // stalls at the parked edge. Triggering from the scroll
        // stream itself (same guards) makes re-engagement by
        // scrolling sufficient to resume paging.
        handleLoadMore()
      } else if (distToEnd > layoutMeasurement.height * 24) nearEndRef.current = false
      if (
        edgeIntentRef.current &&
        !edgeIntentNext(
          true,
          false,
          contentOffset.y,
          edgeIntentAnchorRef.current,
          layoutMeasurement.height,
          true,
        )
      ) {
        edgeIntentRef.current = false
        edgeIntentStallRef.current = 0
      }
      if (nav.expected === undefined || Math.abs(nav.expected - contentOffset.y) > 1) {
        lastUserScrollAtRef.current = Date.now()
      }
      nav.observe(contentOffset.y, layoutMeasurement.height)
      // The strip and auto-follow share one threshold
      // (AT_BOTTOM_THRESHOLD_PX inside shouldShowScrollButton) — the strip
      // appears exactly when auto-follow stops, no drift between the two.
      // Ref-guarded (#262): dispatch only on an actual flip, so a scroll
      // stream at a steady position never re-renders the screen.
      const show = shouldShowScrollButton(contentOffset.y)
      if (showScrollButtonRef.current !== show) {
        showScrollButtonRef.current = show
        setShowScrollButton(show)
      }
      // Ref-guarded (#262 round 2): dispatch only on an actual index
      // change — the functional-updater shape rendered the screen (and
      // re-ran the list window update) on every scroll event.
      dispatchNavIndex()
      // Anchor for insert-jump compensation: the row at the viewport's
      // newest edge under the current metrics table.
      const layout = layoutRef.current
      if (layout) captureAnchor(layout, contentOffset.y)
      // Scroll-event-driven seek (#262 round 2): the list moved, so a
      // pending seek gets its next attempt from this event (coalesced
      // through scheduleSeek's RAF), not from a polling timer.
      if (nav.target) scheduleSeek()
    },
    [nav, dispatchNavIndex, scheduleSeek, handleLoadMore, captureAnchor],
  )

  const moveMessage = (direction: 1 | -1) => {
    // Previous at the oldest loaded message with older pages still on the
    // server: load the next batch instead of going nowhere, then advance
    // into it when it lands (see the effect below). handleLoadMore owns the
    // loadingTriggered guard, so a tap can't double-load.
    if (direction === 1 && nav.ids.length > 0 && nav.current() === nav.ids.length - 1 && hasMore) {
      pendingNavLoad.current = true
      handleLoadMore()
      return
    }
    if (nav.move(direction) === undefined) return
    navAttempts.current = 0
    dispatchNavIndex()
    seekMessage()
  }

  // Previous tapped at the oldest loaded message while older pages exist:
  // the batch has landed — advance into it, unless the user scrolled
  // manually while it loaded (onScrollBeginDrag clears the flag, so the
  // tap's target is stale and no jump happens).
  useEffect(() => {
    if (!pendingNavLoad.current || loadingMore) return
    pendingNavLoad.current = false
    if (nav.move(1) === undefined) return
    navAttempts.current = 0
    dispatchNavIndex()
    seekMessage()
  }, [messageData, loadingMore, nav, seekMessage, dispatchNavIndex])

  // Content changed (streaming append, batch landed, revert): re-derive the
  // current message from the same id, so the counter stays anchored while
  // the list shifts underneath it. Ref-guarded (#262 round 2): the old
  // functional updater dispatched a render per token even when the
  // index was unchanged.
  useEffect(() => {
    dispatchNavIndex()
  }, [messageData, dispatchNavIndex])

  // Load-older chaining (#331): onEndReached fires once per content
  // length, and a prepend can leave the viewport parked at the end
  // with no further scroll event to refire it (the list does not move
  // when already at its edge), stalling history paging mid-way. While
  // the reader stays near the end, chain the next page whenever a
  // load actually grew the list; a failed load (no growth) does not
  // rechain, and scrolling away from the end stops the chain. Nearness
  // is read from live metrics as well as the engagement flag: the
  // flag can be lost to a disengaging scroll sample during a prepend
  // or fling (hp5/hp7b), while the metrics still show the reader at
  // the edge.
  const chainedCountRef = useRef(-1)
  useEffect(() => {
    if (!hasMore || loadingMore) return
    const distToEnd = distToEndRef.current
    // stableTicks=2 (the parked band): this effect only rechains on
    // actual growth, and growth means the reader was at the edge when
    // the load fired — post-prepend distance is the prepend height,
    // which must not stall the chain (fallback window growth prepends
    // ~6 viewports per step). Scrolling away grows the distance past
    // the band and stops the chain.
    const engaged =
      nearEndRef.current ||
      oldestViewableRef.current ||
      loadOlderDistTrigger(distToEnd, viewportHeightRef.current, 2, scrollOffsetRef.current)
    if (engaged) {
      edgeIntentRef.current = true
      edgeIntentAnchorRef.current = scrollOffsetRef.current
      edgeIntentStallRef.current = 0
    }
    if (
      !edgeIntentNext(
        edgeIntentRef.current,
        engaged,
        scrollOffsetRef.current,
        edgeIntentAnchorRef.current,
        viewportHeightRef.current,
        hasMore,
      )
    )
      return
    if (messageData.length === chainedCountRef.current) return
    chainedCountRef.current = messageData.length
    edgeIntentLengthRef.current = messageData.length
    edgeIntentStallRef.current = 0
    if (engaged) {
      loadOlderMessages()
      return
    }
    // Intent-only chaining is paced (#331 hp1, run 48114941906):
    // firing the next fetch the instant a prepend lands overlaps
    // its parse + retention pass with rendering the prepended
    // cells, and the burst composition pushed native peak to
    // 207.5 MiB (settled 171) vs 144.1 with traversal-paced
    // chaining. A short settle delay keeps intent chaining
    // (hp7b reaches exhaustion in ~160 steps) without stacking
    // transients; intent is re-checked at fire time.
    let timer: ReturnType<typeof setTimeout>
    const attempt = () => {
      if (
        !edgeIntentNext(
          edgeIntentRef.current,
          false,
          scrollOffsetRef.current,
          edgeIntentAnchorRef.current,
          viewportHeightRef.current,
          true,
        )
      )
        return
      // Pause intent fetching while the reader is actively
      // scrolling (#331 hp1, runs 48114941906/48142580329):
      // intent prepends landing mid-fling stack parse +
      // retention + layout-table rebuilds on top of traversal
      // rendering (native peak 213 MiB vs 118-144 pre-intent).
      // Fetch when the scroll settles; engaged-at-edge fires
      // stay immediate.
      if (Date.now() - lastUserScrollAtRef.current < 1000) {
        timer = setTimeout(attempt, 800)
        return
      }
      loadOlderMessages()
    }
    timer = setTimeout(attempt, 800)
    return () => clearTimeout(timer)
  }, [messageData.length, hasMore, loadingMore, loadOlderMessages])

  useEffect(() => {
    messageCountRef.current = displayData.length
  }, [displayData.length])

  // Parked-at-edge re-trigger: a discarded load (anchor moved under
  // the flight) leaves the list length unchanged, so neither the
  // chain effect nor onEndReached refires, and at the pinned edge no
  // scroll events arrive to re-trigger either — paging would stall
  // with older pages still on the server. Re-attempt periodically
  // while the reader is engaged OR the live metrics place them at
  // the edge (loadOlderDistTrigger, incl. parked-offset detection
  // for a lost trailing scroll event); the store's single-flight +
  // loading guards make redundant calls no-ops.
  useEffect(() => {
    if (!hasMore) return
    const timer = setInterval(() => {
      // No loadingMore guard here: the store single-flights healthy
      // calls and its stuck-flight watchdog needs the call to arrive
      // to abandon a wedged flight.
      const offset = scrollOffsetRef.current
      if (Math.abs(offset - parkedOffsetRef.current) <= 1) parkedTicksRef.current++
      else {
        parkedOffsetRef.current = offset
        parkedTicksRef.current = 0
      }
      const distToEnd = distToEndRef.current
      const engaged =
        nearEndRef.current ||
        oldestViewableRef.current ||
        loadOlderDistTrigger(distToEnd, viewportHeightRef.current, parkedTicksRef.current, offset)
      if (engaged) {
        edgeIntentRef.current = true
        edgeIntentAnchorRef.current = offset
        edgeIntentStallRef.current = 0
      }
      // Intent retries stop when they stop producing growth (refused
      // fallback estimate, wedged flight): two growth-free interval
      // fires clear intent; the growth-keyed chain effect remains
      // the primary driver while loads land.
      if (edgeIntentRef.current && messageCountRef.current !== edgeIntentLengthRef.current) {
        edgeIntentLengthRef.current = messageCountRef.current
        edgeIntentStallRef.current = 0
      }
      const intentFire =
        edgeIntentNext(
          edgeIntentRef.current,
          engaged,
          offset,
          edgeIntentAnchorRef.current,
          viewportHeightRef.current,
          true,
        ) &&
        edgeIntentStallRef.current < 2 &&
        Date.now() - lastUserScrollAtRef.current >= 1000
      const fire = engaged || intentFire
      if (fire && !engaged) edgeIntentStallRef.current++
      if (fire) {
        loadOlderMessages()
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [hasMore, loadingMore, loadOlderMessages])

  // Stable FlatList callbacks (#262): inline props change identity every
  // render and re-run VirtualizedList's window update per streamed token.
  const handleListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height
      nav.observe(nav.offset, event.nativeEvent.layout.height)
    },
    [nav],
  )

  const handleContentSizeChange = useCallback((_width: number, height: number) => {
    contentSizeRef.current = height
  }, [])

  const handleScrollBeginDrag = useCallback(() => {
    // The user took over: drop any pending seek/advance and re-anchor
    // from the viewport from here on. lastDragAtRef suppresses
    // auto-follow while the scroll-throttle window catches up (#262
    // round 2).
    lastDragAtRef.current = Date.now()
    pendingNavLoad.current = false
    nav.manual()
    cancelScheduledSeek()
  }, [nav, cancelScheduledSeek])

  const handleScrollToIndexFailed = useCallback(
    ({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
      // Estimated jump toward the target so its rows mount; the seek
      // retry loop (seekMessage) settles on the real frame once the
      // target renders. Retained for safety, but unreachable while
      // getItemLayout is present: VirtualizedList only calls
      // onScrollToIndexFailed when no getItemLayout is supplied.
      flatListRef.current?.scrollToOffset({ offset: averageItemLength * index, animated: false })
    },
    [],
  )

  // Hydration actions (#331 §2.4): stable so MessageBubble's memo
  // comparator bails on unchanged rows.
  const loadFullPart = useCallback((messageID: string, partID: string) => {
    void useSessions.getState().hydrateMessage(messageID, partID)
  }, [])
  const loadWholeMessage = useCallback((messageID: string) => {
    void useSessions.getState().hydrateMessage(messageID)
  }, [])

  const renderBubble = useCallback(
    (item: Row, inSequence: boolean) => (
      <MessageBubble
        message={item.message}
        parts={item.parts}
        isDark={isDark}
        showTimestamp={showMessageTimestamps}
        timestampLocale={timestampLocale}
        onSelectText={openSelectTextSheet}
        onEdit={startEditFlow}
        droppedCount={droppedParts[item.message.id] ?? 0}
        onLoadFull={loadFullPart}
        onLoadPart={loadFullPart}
        onLoadMessage={loadWholeMessage}
        couldntLoad={couldntLoad}
        // Ultra bubbles render with Messages Only semantics (#360 §4.4
        // invariant): the screen never passes "ultra" into a bubble.
        displayMode={chatDisplayMode === "ultra" ? "messages" : chatDisplayMode}
        activityExpanded={expandedActivity.has(messageRowKey(item.message.id))}
        onToggleActivity={toggleActivity}
        onMemberSignature={inSequence ? onMemberSignature : undefined}
      />
    ),
    [isDark, showMessageTimestamps, timestampLocale, openSelectTextSheet, startEditFlow, droppedParts, couldntLoad, loadFullPart, loadWholeMessage, chatDisplayMode, expandedActivity, toggleActivity, onMemberSignature],
  )

  const memberSignaturesRef = useRef(memberSignatures)
  memberSignaturesRef.current = memberSignatures
  const onSequenceHeaderLayout = useCallback(
    (key: string, height: number) => {
      recordMeasuredHeight(headerHeightCache, key, height)
    },
    [headerHeightCache],
  )
  const onSequenceMemberLayout = useCallback(
    (messageId: string, height: number) => {
      const key = messageRowKey(messageId)
      recordMeasuredHeight(
        memberHeightCache,
        `${key}|${memberSignaturesRef.current[key] ?? "default"}`,
        height,
      )
    },
    [memberHeightCache],
  )

  const renderMessage = useCallback(
    ({ item }: { item: Display }) => {
      if (item.kind === "message") return renderBubble(item.row, false)
      const entry = seqState.sequences.get(item.key)
      const showMore = showMoreState(entry)
      return (
        <SequenceRow
          rowKey={item.key}
          summary={item.summary}
          expanded={!!entry?.expanded}
          mountedMembers={mountedSequenceMembers(item.members, entry)}
          windowAnchor={entry?.windowAnchor ?? null}
          showMoreVisible={showMore.visible}
          showMoreRemaining={showMore.remaining}
          isDark={isDark}
          onToggle={toggleSequence}
          onShowMore={showMoreSequence}
          onCellMounted={sequenceCellMounted}
          onCellUnmounted={sequenceCellUnmounted}
          onHeaderLayout={onSequenceHeaderLayout}
          onMemberLayout={onSequenceMemberLayout}
          renderMember={(member) => renderBubble(member, true)}
        />
      )
    },
    [renderBubble, seqState.sequences, isDark, toggleSequence, showMoreSequence, sequenceCellMounted, sequenceCellUnmounted, onSequenceHeaderLayout, onSequenceMemberLayout],
  )

  // Stable footer element: identity changes only when the loading state
  // or theme actually changes, not per streamed token.
  const listFooter = useMemo(
    () =>
      loadingMore ? (
        <View style={s.loadingMore}>
          <ActivityIndicator size="small" color={isDark ? "#888888" : "#666666"} />
          <Text style={[s.loadingMoreText, isDark && s.metaDark]}>{t("session.loadingOlder")}</Text>
        </View>
      ) : historyLimited ? (
        // History-truncation surface (#331 §4): older rows were dropped
        // by retention or the fallback refused — say so at the top of
        // the transcript instead of silently ending history.
        <View style={s.loadingMore}>
          <Text testID="history-limited" style={[s.loadingMoreText, isDark && s.metaDark]}>
            {t(historyLimited === "server-window" ? "session.historyLimitServer" : "session.historyLimitRows")}
          </Text>
        </View>
      ) : null,
    [loadingMore, historyLimited, isDark, t],
  )

  // Detect reconnecting → stable transition for the "Connected ✓" flash.
  // reconnectAttempts and lastDisconnectAt reset in the same set() call, so we
  // can't use lastDisconnectAt alone; a useRef tracks the prior reconnecting state.
  useEffect(() => {
    const isReconnecting = reconnectAttempts > 0
    if (prevReconnecting.current && !isReconnecting) {
      setShowConnectedFlash(true)
      const t = setTimeout(() => setShowConnectedFlash(false), 2000)
      return () => clearTimeout(t)
    }
    prevReconnecting.current = isReconnecting
  }, [reconnectAttempts])

  const handlePermissionReply = async (requestID: string, reply: "once" | "always" | "reject") => {
    if (!sessionClient || !sessionID) return
    // Snapshot for rollback
    const snapshot = useEvents.getState().permissions[sessionID] || []
    // Optimistically remove from UI
    useEvents.setState((state) => ({
      permissions: {
        ...state.permissions,
        [sessionID]: snapshot.filter((p) => p.id !== requestID),
      },
    }))
    try {
      await sessionClient.permission.reply(requestID, reply)
    } catch (err) {
      console.error("Permission reply failed:", err)
      // Restore the prompt so the user can retry
      useEvents.setState((state) => ({
        permissions: { ...state.permissions, [sessionID]: snapshot },
      }))
      Alert.alert(t("session.alerts.replyFailedTitle"), t("session.alerts.replyFailedMessage"))
    }
  }

  const handleQuestionReply = async (requestID: string, answers: string[][]) => {
    if (!sessionClient || !sessionID) return
    const snapshot = useEvents.getState().questions[sessionID] || []
    useEvents.setState((state) => ({
      questions: {
        ...state.questions,
        [sessionID]: snapshot.filter((q) => q.id !== requestID),
      },
    }))
    try {
      await sessionClient.question.reply(requestID, answers)
    } catch (err) {
      console.error("Question reply failed:", err)
      useEvents.setState((state) => ({
        questions: { ...state.questions, [sessionID]: snapshot },
      }))
      Alert.alert(t("session.alerts.replyFailedTitle"), t("session.alerts.replyFailedMessage"))
    }
  }

  const handleQuestionReject = async (requestID: string) => {
    if (!sessionClient || !sessionID) return
    const snapshot = useEvents.getState().questions[sessionID] || []
    useEvents.setState((state) => ({
      questions: {
        ...state.questions,
        [sessionID]: snapshot.filter((q) => q.id !== requestID),
      },
    }))
    try {
      await sessionClient.question.reject(requestID)
    } catch (err) {
      console.error("Question reject failed:", err)
      useEvents.setState((state) => ({
        questions: { ...state.questions, [sessionID]: snapshot },
      }))
      Alert.alert(t("session.alerts.rejectFailedTitle"), t("session.alerts.rejectFailedMessage"))
    }
  }

  // Copy helper for the error banners (#214 AF-4): copy the full error
  // text to the clipboard and confirm with a toast.
  const copyTextWithToast = useCallback(async (text: string) => {
    await Clipboard.setStringAsync(text)
    if (Platform.OS === "android") ToastAndroid.show(t("session.actions.copied"), ToastAndroid.SHORT)
  }, [t])

  const handleModelSelect = useCallback(
    (providerID: string, modelID: string) => {
      setModel({ providerID, modelID })
    },
    [setModel],
  )

  // Current agent display
  const currentAgent = agents.find((a) => a.name === agent)
  const agentColor = currentAgent?.color || "#8b5cf6"
  const modelLabel = model?.modelID ? model.modelID.split("/").pop() || model.modelID : "default"

  // Variants for current model (for reasoning effort picker)
  const currentModelVariants = useMemo(() => {
    if (!model) return undefined
    const provider = providers.find((p) => p.id === model.providerID)
    const found = provider?.models.find((m) => m.id === model.modelID)
    return found?.variants
  }, [model, providers])

  // Docked navigation strip (#214) — derived state for the strip below.
  // nav.ids is newest-first (messageData order); N counts from the oldest,
  // so N = total - index. The strip shows only when scrolled past the
  // auto-follow threshold with more than one message to walk between —
  // a single-message session never shows it.
  const navTotal = navigableIds.length
  const navIndex = currentNavIndex >= 0 ? currentNavIndex : nav.current()
  const navCurrent = navIndex >= 0 ? navTotal - navIndex : 1
  const prevDisabled = navIndex < 0 || (navIndex >= navTotal - 1 && !hasMore)
  const nextDisabled = navIndex <= 0
  const prevLoading = loadingMore && navIndex >= navTotal - 1 && navIndex >= 0
  const navStripVisible = !isLoading && showScrollButton && navTotal > 1
  const compactNav = windowWidth < 360
  // Full text for the reconnect banner's Copy action: attempt line + last
  // error line, exactly what the banner shows.
  const reconnectCopyText = lastDisconnectReason
    ? `${t("session.banners.reconnecting", { attempt: reconnectAttempts })}\n${t("session.banners.lastError", { error: lastDisconnectReason })}`
    : t("session.banners.reconnecting", { attempt: reconnectAttempts })

  const navigation = useNavigation()

  // Session cost in the header (#293): cumulative $ spent so far, summed
  // from assistant messages — the same total SessionInfo shows, but visible
  // without opening it. Null until the first priced assistant message
  // lands (the header slot then renders an invisible placeholder, #325).
  // A string dep, so the header only reconfigures when the displayed cost
  // changes — not on every streamed token.
  const costText = useMemo(() => sessionCostText(messages ?? [], currentSession?.cost), [messages, currentSession?.cost])

  // Header gating (#325, Sentry OPENCODE-MOBILE-6): a native header-config
  // update must never be pushed (a) for a different session than this
  // route, (b) while this screen is not focused, or (c) inside the native
  // push/pop transition window. Each setOptions runs react-native-screens'
  // ScreenStackHeaderConfig.onUpdate sweep+re-add, whose unguarded
  // toolbar.addView throws "child already has a parent" when it
  // interleaves with Fabric insert/remove during a transition. Proven
  // trigger (Stage 2, run 46856851756): the ungated effect fired at mount
  // with the previous session's title/badge/cost (52 of 102 fires
  // cross-session), then again ~0.5s later when the store resolved.
  //
  // Round 2 (Stage 6 FAIL, run 46884250114): round 1 gated on React state
  // (headerFocused/headerSettled), but state lags the navigation events.
  // The push transitionEnd settled the gate, Back started the pop, and the
  // store-resolution effect fired setOptions into the pop window before
  // blur->disarm state landed. The guards below are refs updated
  // synchronously inside the navigation listeners, so they are already
  // correct when any later effect runs: beforeRemove is emitted
  // synchronously during the pop dispatch (before the state update), and
  // transitionStart/blur update their refs in the same tick they fire.
  // Applies are excluded during transitions in BOTH directions and while
  // closing; dep changes landing mid-transition are deferred (latest deps
  // kept in headerDepsRef) and applied on transitionEnd (non-closing) or
  // by the bounded 600ms-from-focus fallback, which re-checks the refs at
  // fire time so it can never apply into a pop. When an underlying screen
  // regains focus after a pop, focus re-arms it and the pop's
  // transitionEnd (closing=false for the appearing screen) applies its
  // own re-selected header; a closing screen never applies again after
  // beforeRemove.
  const focusedRef = useRef(false)
  const closingRef = useRef(false)
  const transitioningRef = useRef(false)
  const settledRef = useRef(false)
  const headerDepsRef = useRef<{
    sessionId: string | undefined
    title: string | undefined
    shortDir: string | null
    costText: string | null
    showInfo: boolean
    isDark: boolean
    isAmoled: boolean
    isAgentRunning: boolean
    t: typeof t
  } | null>(null)

  // Latest header deps, refreshed every commit before the apply effect
  // below runs, so a deferred apply always uses the newest values.
  useEffect(() => {
    headerDepsRef.current = {
      sessionId: currentSession?.id,
      title: currentSession?.title,
      shortDir,
      costText,
      showInfo,
      isDark,
      isAmoled,
      isAgentRunning,
      t,
    }
  })

  // Header options are set via effect, not inline <Stack.Screen>: this screen
  // re-renders on every streamed message, and inline options pushed a native
  // header-config update each render. The gates above keep that update out
  // of the transition window and off other sessions' values (#325).
  // headerRight keeps a constant child structure — directory badge, cost,
  // and stats toggle are always mounted; absent values render an invisible
  // placeholder (space-reserving, hidden from accessibility) so only text
  // content changes across dep steps and Fabric never inserts/removes
  // header children during a transition.
  const applyHeader = useCallback(() => {
    if (!focusedRef.current || closingRef.current || transitioningRef.current || !settledRef.current) return
    const deps = headerDepsRef.current
    if (!deps || deps.sessionId !== id) return
    if (!navigation.isFocused()) return
    navigation.setOptions({
      title: deps.title || deps.t("session.titleFallback"),
      headerTitle: () => (
        <View style={s.headerTitle}>
          <Text
            numberOfLines={1}
            style={[s.headerTitleText, deps.isDark && s.headerTitleTextDark]}
          >
            {deps.title || deps.t("session.titleFallback")}
          </Text>
          {deps.isAgentRunning && (
            <ActivityIndicator
              size="small"
              color="#3B82F6"
              accessibilityLabel={deps.t("chat.statusIndicator.working")}
            />
          )}
        </View>
      ),
      headerRight: () => (
        <View style={s.headerRight}>
          <View
            style={[s.dirBadge, deps.isDark && s.dirBadgeDark, deps.isAmoled && s.dirBadgeAmoled, !deps.shortDir && s.headerSlotHidden]}
            accessibilityElementsHidden={!deps.shortDir}
            importantForAccessibility={deps.shortDir ? "auto" : "no-hide-descendants"}
          >
            <Ionicons name="folder-outline" size={14} color={deps.isDark ? "#888888" : "#666666"} />
            <Text style={[s.dirText, deps.isDark && s.dirTextDark]}>{deps.shortDir ?? " "}</Text>
          </View>
          <Text
            testID="session-cost"
            style={[s.costText, deps.isDark && s.costTextDark, !deps.costText && s.headerSlotHidden]}
            accessibilityElementsHidden={!deps.costText}
            importantForAccessibility={deps.costText ? "auto" : "no-hide-descendants"}
          >
            {deps.costText ?? " "}
          </Text>
          <TouchableOpacity testID="session-info-toggle" onPress={() => setShowInfo((v) => !v)} hitSlop={8}>
            <Ionicons
              name={deps.showInfo ? "stats-chart" : "stats-chart-outline"}
              size={20}
              color={deps.showInfo ? "#3b82f6" : deps.isDark ? "#888888" : "#666666"}
            />
          </TouchableOpacity>
        </View>
      ),
    })
  }, [navigation, id])

  // Synchronous navigation guards (#325 round 2). Registered once; every
  // listener updates refs immediately, never state. transitionStart /
  // transitionEnd payloads are { data: { closing } } in the installed
  // native-stack types; the flat shape is handled defensively.
  useEffect(() => {
    let fallback: ReturnType<typeof setTimeout> | undefined
    let fallbackRetries = 0
    const clearFallback = () => {
      if (fallback) clearTimeout(fallback)
      fallback = undefined
    }
    const armFallback = () => {
      clearFallback()
      fallbackRetries = 0
      const fire = () => {
        fallback = undefined
        // Re-check the refs at fire time: a fallback landing during a
        // pop (closing) or after blur must not apply.
        if (!focusedRef.current || closingRef.current) return
        if (transitioningRef.current) {
          // Still mid-transition past the bound: wait for transitionEnd,
          // re-checking periodically in case the event never arrives.
          fallbackRetries += 1
          if (fallbackRetries <= 20) fallback = setTimeout(fire, 600)
          return
        }
        settledRef.current = true
        applyHeader()
      }
      fallback = setTimeout(fire, 600)
    }
    const closingOf = (e: { data?: { closing?: boolean }; closing?: boolean }) =>
      (e.data?.closing ?? e.closing) === true
    const onFocus = () => {
      focusedRef.current = true
      closingRef.current = false
      settledRef.current = false
      armFallback()
    }
    const onBlur = () => {
      focusedRef.current = false
      settledRef.current = false
      clearFallback()
    }
    const onTransitionStart = (e: { data?: { closing?: boolean }; closing?: boolean }) => {
      transitioningRef.current = true
      closingRef.current = closingOf(e)
      settledRef.current = false
      if (closingRef.current) clearFallback()
    }
    const onTransitionEnd = (e: { data?: { closing?: boolean }; closing?: boolean }) => {
      transitioningRef.current = false
      if (closingOf(e)) {
        // This screen disappeared: never apply again.
        closingRef.current = true
        settledRef.current = false
        clearFallback()
        return
      }
      closingRef.current = false
      settledRef.current = true
      clearFallback()
      applyHeader()
    }
    const onBeforeRemove = () => {
      closingRef.current = true
      settledRef.current = false
      clearFallback()
    }
    if (navigation.isFocused()) onFocus()
    const unsubFocus = navigation.addListener("focus", onFocus)
    const unsubBlur = navigation.addListener("blur", onBlur)
    // expo-router's useNavigation typing lacks the native-stack event
    // map, so subscribe through a narrow cast for these events.
    const nav = navigation as unknown as {
      addListener: (
        event: "transitionStart" | "transitionEnd" | "beforeRemove",
        listener: (e: { data?: { closing?: boolean }; closing?: boolean }) => void,
      ) => () => void
    }
    const unsubStart = nav.addListener("transitionStart", onTransitionStart)
    const unsubEnd = nav.addListener("transitionEnd", onTransitionEnd)
    const unsubRemove = nav.addListener("beforeRemove", onBeforeRemove)
    return () => {
      clearFallback()
      unsubFocus()
      unsubBlur()
      unsubStart()
      unsubEnd()
      unsubRemove()
    }
  }, [navigation, applyHeader])

  // Dep changes while focused, settled, and not transitioning apply
  // immediately; mid-transition or closing changes only refresh
  // headerDepsRef (above) and apply on transitionEnd / fallback.
  useEffect(() => {
    applyHeader()
  }, [applyHeader, currentSession?.id, currentSession?.title, shortDir, costText, showInfo, isDark, isAmoled, isAgentRunning, t])

  return (
    <>
      <KeyboardAvoidingView
        style={[
          s.container,
          isDark && s.containerDark,
          isAmoled && { backgroundColor: "#000000" },
          Platform.OS === "android" && { paddingBottom: jsKeyboardPadding },
        ]}
        // iOS keeps behavior="padding" with its established offset (90).
        // Android applies the IME-reported height directly as bottom
        // padding (see keyboard-offset.ts): RN 0.81 retains a non-zero
        // vertical offset as stale padding after keyboardDidHide, so
        // Android uses behavior={undefined} and the hide listener above
        // explicitly resets the padding to zero. On Android 15+ the
        // native IME-insets listener in MainActivity owns the IME height
        // instead, so the JS padding stays off there — exactly one layer
        // applies it on every API level.
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={keyboardVerticalOffset(Platform.OS, insets.top)}
      >
        {/* Session info pulldown */}
        <SessionInfo
          session={currentSession}
          messages={messages || []}
          providers={providers}
          visible={showInfo}
          isDark={isDark}
          hasMore={hasMore}
          loadingAll={loadingMore}
          onLoadAll={() => {
            if (hasMore && !loadingMore) loadOlderMessages()
          }}
          onScrollToTop={() => {
            nav.manual()
            cancelScheduledSeek()
            flatListRef.current?.scrollToEnd({ animated: true })
          }}
          onClose={() => setShowInfo(false)}
          historyLimited={historyLimited}
        />

        {/* Full-screen selectable text (message action sheet -> "Select text") */}
        <MessageTextSheet visible={textSheet !== null} text={textSheet ?? ""} onClose={() => setTextSheet(null)} />

        {/* Session error (agent run failed) — session.error SSE event sets
            this while the user is viewing the session. Dismissible; also
            cleared by the next send. */}
        {error && (
          <View style={[s.banner, s.bannerError]}>
            {/* Bounded split rendering (issue #335): the session error
                string is server-controlled and unbounded; chunks keep each
                measure bounded. Copy still copies the full raw error. */}
            {chunkText(error).map((chunk, index) => (
              <Text key={index} style={s.bannerText}>
                {chunk}
              </Text>
            ))}
            <View style={s.bannerErrorRow}>
              <Text style={[s.bannerText, s.bannerErrorNext]}>{t("session.banners.errorNextAction")}</Text>
              <View style={s.bannerErrorActions}>
                <TouchableOpacity onPress={() => copyTextWithToast(error)} hitSlop={8}>
                  <Text style={s.bannerErrorAction}>{t("session.actions.copy")}</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => useSessions.setState({ error: null })} hitSlop={8}>
                  <Text style={s.bannerErrorAction}>{t("session.banners.dismiss")}</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}

        {/* SSE reconnect/connected banner */}
        {reconnectAttempts > 0 && (
          <View style={[s.banner, s.bannerReconnecting, s.bannerRow]}>
            <View style={s.bannerTextCol}>
              <Text style={s.bannerText}>{t("session.banners.reconnecting", { attempt: reconnectAttempts })}</Text>
              {lastDisconnectReason && (
                <Text style={[s.bannerText, s.bannerSubText]} numberOfLines={2}>
                  {t("session.banners.lastError", { error: boundForDisplay(lastDisconnectReason, 1000) })}
                </Text>
              )}
            </View>
            <TouchableOpacity
              style={s.bannerCopyPill}
              onPress={() => copyTextWithToast(reconnectCopyText)}
              accessibilityRole="button"
              accessibilityLabel={t("session.actions.copy")}
              hitSlop={8}
            >
              <Text style={s.bannerCopyText}>{t("session.actions.copy")}</Text>
            </TouchableOpacity>
          </View>
        )}
        {showConnectedFlash && reconnectAttempts === 0 && (
          <View style={[s.banner, s.bannerConnected]}>
            <Text style={s.bannerText}>{t("session.banners.connected")}</Text>
          </View>
        )}

        {/* Pending revert (from "Edit message") — offer a way back before it's
            cleaned up by the next prompt. */}
        {revertMessageID && (
          <View style={[s.banner, s.bannerRevert]}>
            <Text style={s.bannerText}>{t("session.banners.reverted")}</Text>
            <TouchableOpacity
              onPress={() => {
                unrevertSession()
                // The composer was prefilled with the reverted message's text/
                // attachments (see applyRevertResult) — clear it so Undo doesn't
                // leave a stale draft that could be sent as a duplicate.
                setInput("")
                setAttachments([])
              }}
              hitSlop={8}
            >
              <Text style={s.bannerAction}>{t("session.banners.undo")}</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Subagent children (#187) — above the message list, outside the
            FlatList. Read-only; a load failure shows its own error + retry
            and never blocks the transcript. */}
        {id ? <SubagentSection parentId={id} isDark={isDark} /> : null}

        {/* One-time chat display hint (issue #320, S13): upgrading installs
            keep Full; this banner surfaces the new modes once, on the first
            session-screen open. Any action persists chatDisplayHintSeen, so
            it never shows again. Fresh installs start on Compact and never
            see it (their hint flag is already seen). */}
        {settingsLoaded && !chatDisplayHintSeen && (
          <View style={[s.banner, s.bannerHint]} testID="chat-display-hint">
            <View style={s.bannerHintRow}>
              <Text style={[s.bannerText, s.bannerHintText]}>{t("session.displayHint.message")}</Text>
              <TouchableOpacity
                onPress={() => void dismissChatDisplayHint()}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t("common.close")}
                testID="chat-display-hint-dismiss"
              >
                <Ionicons name="close" size={18} color="#ffffff" />
              </TouchableOpacity>
            </View>
            <View style={s.bannerHintActions}>
              <TouchableOpacity
                style={s.bannerHintPrimary}
                onPress={() => {
                  // Sequential persists: the hint dismissal writes after the
                  // mode write settles, so the two SecureStore writes never
                  // race. finally keeps the dismissal unconditional.
                  void setChatDisplayMode("compact").finally(() => void dismissChatDisplayHint())
                }}
                accessibilityRole="button"
                testID="chat-display-hint-try-compact"
              >
                <Text style={s.bannerHintPrimaryText}>{t("session.displayHint.tryCompact")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={s.bannerHintSecondary}
                onPress={() => void dismissChatDisplayHint()}
                accessibilityRole="button"
                testID="chat-display-hint-keep-full"
              >
                <Text style={s.bannerHintSecondaryText}>{t("session.displayHint.keepFull")}</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* The transcript list stays mounted across isLoading toggles
            (#357): swapping spinner<->list unmounted and remounted the
            whole inverted list on every cold session select (and SSE
            flips isLoading back), churning a full mount batch inside
            the push-transition window — the entry window every
            OPENCODE-MOBILE-7 event fired in. The spinner is an opaque
            overlay instead, so the previous session's rows are never
            visible behind it while the next session loads. isLoading
            also covers the route/store mismatch above (empty data), so
            an unfocused stacked screen shows the overlay, not churn. */}
        <View style={s.listWrap}>
          <FlatList
            ref={flatListRef}
            data={displayData}
            inverted
            // No Android clipping detach/reattach on the transcript
            // (#357): removeClippedSubviews defaults to true on
            // Android, and its allChildren/removeViewInLayout state
            // machine over height-churning inverted cells can leave a
            // child with mParent set but absent from its old parent's
            // array — the state that defeats RN's addViewAt guard and
            // throws child-already-has-parent (OPENCODE-MOBILE-7).
            // Mount cost stays bounded by windowSize/maxToRenderPerBatch
            // below; clipping only detached already-mounted cells.
            // Invariants: docs/transcript-list.md.
            removeClippedSubviews={false}
            CellRendererComponent={MessageCell}
            getItemLayout={getItemLayout}
            onLayout={handleListLayout}
            onContentSizeChange={handleContentSizeChange}
      onViewableItemsChanged={onViewableItemsChangedRef.current}
      viewabilityConfig={viewabilityConfigRef.current}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollToIndexFailed={handleScrollToIndexFailed}
            keyExtractor={messageKeyExtractor}
            renderItem={renderMessage}
            contentContainerStyle={s.messageList}
            onScroll={handleScroll}
            scrollEventThrottle={100}
            // Bounded mount batch (issue #345): RN's default mounts 10
            // rows per batch; with per-row views bounded (text-bounds),
            // 5 rows keeps the worst-case mount/detach batch near
            // 5 × MAX_INITIAL_VIEWS instead of twice that. Composed
            // with the #331 mounted-window bound below (windowSize 7):
            // the tighter batch (5) replaces #331's 10.
            maxToRenderPerBatch={5}
            onEndReached={handleLoadMore}
            onEndReachedThreshold={0.5}
            // Bounded mounted window (#331): the default 21-viewport
            // window mounts ~200 bubbles; window updates on long
            // transcripts then cost seconds on slow devices. Seven
            // viewports keeps scroll smooth with a third of the
            // mounted cells.
            windowSize={7}
            // No maintainVisibleContentPosition (#262 round 2): its
            // pending-scroll freeze + native anchor shifts feed the
            // window-update cascade. Insert-jump compensation is the
            // anchor layout effect above.
            ListFooterComponent={listFooter}
          />
          {/* Empty state rendered OUTSIDE the inverted list to avoid the
              inverted transform mirroring its text/icon (see #ui-mirror).
              Hidden while loading: the overlay below owns that state. */}
          {!isLoading && displayData.length === 0 && (
            <View style={s.emptyOverlay} pointerEvents="none">
              <Ionicons name="chatbubble-outline" size={48} color={isDark ? "#444444" : "#cccccc"} />
              <Text style={[s.emptyText, isDark && s.metaDark]}>{t("session.empty.title")}</Text>
              <Text style={[s.emptyHint, isDark && s.metaDark]}>{t("session.empty.hint")}</Text>
            </View>
          )}
          {isLoading && (
            <View style={[s.loadingOverlay, isDark && s.loadingOverlayDark, isAmoled && s.loadingOverlayAmoled]}>
              <ActivityIndicator size="large" color={isDark ? "#ffffff" : "#0a0a0a"} />
            </View>
          )}
        </View>

        {/* Message navigation strip (#214) — one in-flow row below the
            list, above StatusIndicator. It can never cover message text:
            in-flow layout has no overlap by construction. Strip taps are
            plain button presses: they never blur the composer or dismiss
            the keyboard. Below 360dp Previous/Next collapse to icon-only;
            the counter and Latest keep their labels. */}
        {navStripVisible && (
          <View style={[s.navStrip, isDark && s.navStripDark, isAmoled && s.navStripAmoled]}>
            <TouchableOpacity
              style={[s.navPill, isDark && s.navPillDark, prevDisabled && s.navPillDisabled]}
              onPress={() => moveMessage(1)}
              disabled={prevDisabled}
              accessibilityRole="button"
              accessibilityLabel={t("session.nav.previousLabel")}
              accessibilityState={{ disabled: prevDisabled }}
              testID="nav-previous"
            >
              {prevLoading ? (
                <ActivityIndicator size="small" color={isDark ? "#888888" : "#666666"} />
              ) : (
                <>
                  <Ionicons name="chevron-up" size={18} color={isDark ? "#ffffff" : "#0a0a0a"} />
                  {!compactNav && (
                    <Text style={[s.navPillText, isDark && s.navPillTextDark]}>{t("session.nav.previous")}</Text>
                  )}
                </>
              )}
            </TouchableOpacity>
            <Text
              style={[s.navCounter, isDark && s.navCounterDark]}
              accessible
              accessibilityRole="text"
              accessibilityLabel={t("session.nav.counterLabel", { current: navCurrent, total: navTotal })}
            >
              {t("session.nav.counter", { current: navCurrent, total: `${navTotal}${hasMore ? "+" : ""}` })}
            </Text>
            <TouchableOpacity
              style={[s.navPill, isDark && s.navPillDark, nextDisabled && s.navPillDisabled]}
              onPress={() => moveMessage(-1)}
              disabled={nextDisabled}
              accessibilityRole="button"
              accessibilityLabel={t("session.nav.nextLabel")}
              accessibilityState={{ disabled: nextDisabled }}
              testID="nav-next"
            >
              {!compactNav && (
                <Text style={[s.navPillText, isDark && s.navPillTextDark]}>{t("session.nav.next")}</Text>
              )}
              <Ionicons name="chevron-down" size={18} color={isDark ? "#ffffff" : "#0a0a0a"} />
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.navPill, s.navLatest, isDark && s.navLatestDark]}
              onPress={() => scrollToBottom(true)}
              accessibilityRole="button"
              accessibilityLabel={t("session.nav.latestLabel")}
              testID="nav-latest"
            >
              <View style={s.navDoubleCaret}>
                <Ionicons
                  name="chevron-down"
                  size={14}
                  style={{ marginBottom: -7 }}
                  color={isDark ? "#0a0a0a" : "#ffffff"}
                />
                <Ionicons name="chevron-down" size={14} color={isDark ? "#0a0a0a" : "#ffffff"} />
              </View>
              <Text style={[s.navPillText, s.navLatestText, isDark && s.navLatestTextDark]}>
                {t("session.nav.latest")}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Status */}
        {currentSession && <StatusIndicator sessionID={currentSession.id} isDark={isDark} />}

        {/* Permissions */}
        {permissions.map((perm) => (
          <PermissionPrompt
            key={perm.id}
            permission={perm}
            isDark={isDark}
            onReply={(reply) => handlePermissionReply(perm.id, reply)}
          />
        ))}

        {/* Questions */}
        {questions.map((q) => (
          <QuestionPrompt
            key={q.id}
            request={q}
            isDark={isDark}
            onReply={(answers) => handleQuestionReply(q.id, answers)}
            onReject={() => handleQuestionReject(q.id)}
          />
        ))}

        {/* Slash popover */}
        {slashActive && (
          <SlashPopover query={slashQuery} commands={allCommands} isDark={isDark} onSelect={handleSlashSelect} />
        )}

        {/* Agent/model toolbar */}
        <View style={[s.toolbar, isDark && s.toolbarDark, isAmoled && s.toolbarAmoled]}>
          <TouchableOpacity
            style={[s.agentChip, { borderColor: agentColor }]}
            onPress={() => cycleAgent()}
            onLongPress={() => cycleAgent(-1)}
          >
            <View style={[s.agentDot, { backgroundColor: agentColor }]} />
            <Text style={[s.agentLabel, isDark && s.textWhite]} numberOfLines={1}>
              {boundForDisplay(agent || "build", 200)}
            </Text>
            <Ionicons name="swap-horizontal-outline" size={12} color={isDark ? "#888888" : "#666666"} />
          </TouchableOpacity>

          <TouchableOpacity
            style={[s.modelChip, isDark && s.modelChipDark, isAmoled && s.modelChipAmoled]}
            onPress={() => modelSheetRef.current?.expand()}
            testID="model-chip"
          >
            <Ionicons name="hardware-chip-outline" size={14} color={isDark ? "#888888" : "#666666"} />
            <Text style={[s.modelLabel, isDark && s.metaDark]} numberOfLines={1}>
              {boundForDisplay(modelLabel, 200)}
            </Text>
          </TouchableOpacity>

          {currentModelVariants && Object.keys(currentModelVariants).length > 0 && (
            <TouchableOpacity
              style={[s.variantChip, isDark && s.variantChipDark, isAmoled && s.variantChipAmoled, variant && s.variantChipActive]}
              onPress={() => variantSheetRef.current?.expand()}
              testID="variant-chip"
            >
              <Ionicons name="flash-outline" size={14} color={variant ? "#8b5cf6" : isDark ? "#888888" : "#666666"} />
              <Text style={[s.variantLabel, isDark && s.metaDark, variant && s.variantLabelActive]} numberOfLines={1}>
                {variant ? boundForDisplay(variant.charAt(0).toUpperCase() + variant.slice(1), 200) : t("session.toolbar.auto")}
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Attachment preview */}
        <ImageAttachments attachments={attachments} isDark={isDark} onRemove={removeAttachment} />

        {/* Input */}
        <View
          style={[s.inputContainer, isDark && s.inputContainerDark, isAmoled && s.inputContainerAmoled, { paddingBottom: Math.max(12, insets.bottom) }]}
        >
          <View style={s.inputRow}>
            {/* Attach button */}
            <TouchableOpacity style={s.attachBtn} onPress={pickFromLibrary} onLongPress={pickFromCamera}>
              <Ionicons name="add-circle-outline" size={26} color={isDark ? "#888888" : "#666666"} />
            </TouchableOpacity>

            {/* Clipboard paste button */}
            <TouchableOpacity style={s.attachBtn} onPress={pasteFromClipboard}>
              <Ionicons name="clipboard-outline" size={22} color={isDark ? "#888888" : "#666666"} />
            </TouchableOpacity>

            <TextInput
              style={[s.input, isDark && s.inputDark, isAmoled && s.inputAmoled, speech.listening && s.inputListening, { maxHeight: inputMaxHeight }]}
              placeholder={
                speech.listening
                  ? t("session.input.placeholderListening")
                  : isSending
                    ? t("session.input.placeholderFollowUp")
                    : t("session.input.placeholderDefault")
              }
              placeholderTextColor={speech.listening ? "#ef4444" : isDark ? "#666666" : "#999999"}
              keyboardAppearance={isDark ? "dark" : "light"}
              value={speech.listening ? speech.transcript : input}
              onChangeText={speech.listening ? undefined : setInput}
              editable={!speech.listening}
              multiline
              scrollEnabled
              // No maxLength: long prompts must not truncate (#234). The
              // echoed message is byte-bounded by the store caps (#331);
              // COMPOSER_MAX_LENGTH still bounds the revert-edit guard.
              testID="chat-message-input"
            />
            {/* Stop button: only when busy and no input */}
            {isSending && !input.trim() && attachments.length === 0 && !speech.listening && (
              <TouchableOpacity style={s.stopBtn} onPress={abortSession}>
                <Ionicons name="stop" size={20} color="#ffffff" />
              </TouchableOpacity>
            )}
            {/* Mic button: when no input, not sending, and not listening */}
            {!isSending && !input.trim() && attachments.length === 0 && !speech.listening && (
              <TouchableOpacity style={s.micBtn} onPress={speech.start}>
                <Ionicons name="mic" size={22} color={isDark ? "#888888" : "#666666"} />
              </TouchableOpacity>
            )}
            {/* Listening indicator: tap to stop */}
            {speech.listening && (
              <TouchableOpacity style={s.micBtnActive} onPress={speech.stop}>
                <Ionicons name="mic" size={22} color="#ffffff" />
              </TouchableOpacity>
            )}
            {/* Send button: when there's input */}
            {!speech.listening && (input.trim() || attachments.length > 0) && (
              <TouchableOpacity style={[s.sendBtn, isDark && s.sendBtnDark, isAmoled && s.sendBtnAmoled]} onPress={handleSend} testID="chat-send-button">
                <Ionicons name="send" size={20} color={isDark ? "#0a0a0a" : "#ffffff"} />
              </TouchableOpacity>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>

      {/* Model picker bottom sheet */}
      <ModelPicker
        sheetRef={modelSheetRef}
        providers={providers}
        selected={model}
        isDark={isDark}
        onSelect={handleModelSelect}
      />

      {/* Reasoning effort (variant) picker bottom sheet */}
      <VariantPicker
        sheetRef={variantSheetRef}
        variants={currentModelVariants}
        selected={variant}
        isDark={isDark}
        onSelect={setVariant}
      />
    </>
  )
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#ffffff" },
  containerDark: { backgroundColor: "#111111" },
  // Opaque (matches container bg) so a cold load never shows the
  // previous session's transcript behind the spinner (#357).
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#ffffff",
  },
  loadingOverlayDark: { backgroundColor: "#111111" },
  loadingOverlayAmoled: { backgroundColor: "#000000" },
  listWrap: { flex: 1, position: "relative" },

  // Messages
  messageList: { padding: 16, paddingBottom: 8 },

  // Message navigation strip (#214) — docked in-flow row below the list.
  // In-flow by construction: it can never overlap message text, which is
  // the defect that killed the floating controls in PR #215.
  navStrip: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    height: 56,
    paddingHorizontal: 12,
    borderTopWidth: 1,
    borderTopColor: "#e5e5e5",
    backgroundColor: "#ffffff",
  },
  navStripDark: { borderTopColor: "#1a1a1a", backgroundColor: "#0a0a0a" },
  navStripAmoled: { borderTopColor: "#1a1a1a", backgroundColor: "#000000" },
  navPill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: "#d4d4d4",
    borderRadius: 22,
  },
  navPillDark: { borderColor: "#404040" },
  navPillDisabled: { opacity: 0.45 },
  navPillText: { fontSize: 14, fontWeight: "600", color: "#0a0a0a" },
  navPillTextDark: { color: "#ffffff" },
  navCounter: { fontSize: 14, fontWeight: "700", color: "#666666" },
  navCounterDark: { color: "#888888" },
  navLatest: { backgroundColor: "#0a0a0a", borderColor: "#0a0a0a" },
  navLatestDark: { backgroundColor: "#ffffff", borderColor: "#ffffff" },
  navLatestText: { color: "#ffffff" },
  navLatestTextDark: { color: "#0a0a0a" },
  // Two stacked chevrons form the double-down Latest caret.
  navDoubleCaret: { flexDirection: "column", alignItems: "center" },

  // Loading more (appears at top in inverted list = ListFooterComponent)
  loadingMore: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 8,
    paddingVertical: 16,
  },
  loadingMoreText: { fontSize: 13, color: "#999999" },

  // Empty state overlay — sits on top of the (empty) inverted list, untransformed,
  // so its text/icon render upright and un-mirrored on Android.
  emptyOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: "center",
    alignItems: "center",
    paddingVertical: 64,
  },

  // Empty
  empty: { flex: 1, justifyContent: "center", alignItems: "center", paddingVertical: 64 },
  emptyText: { fontSize: 16, color: "#999999", marginTop: 12 },
  emptyHint: { fontSize: 13, color: "#bbbbbb", marginTop: 4 },
  metaDark: { color: "#666666" },
  textWhite: { color: "#ffffff" },

  // Toolbar
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: "#e5e5e5",
    backgroundColor: "#ffffff",
  },
  toolbarDark: { borderTopColor: "#1a1a1a", backgroundColor: "#0a0a0a" },
  toolbarAmoled: { borderTopColor: "#1a1a1a", backgroundColor: "#000000" },
  agentChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  agentDot: { width: 8, height: 8, borderRadius: 4 },
  agentLabel: { fontSize: 12, fontWeight: "600", color: "#0a0a0a" },
  modelChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#f5f5f5",
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  modelChipDark: { backgroundColor: "#1a1a1a" },
  modelChipAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },
  modelLabel: { fontSize: 12, color: "#666666", maxWidth: 160 },

  // Variant (reasoning effort) chip
  variantChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#f5f5f5",
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  variantChipDark: { backgroundColor: "#1a1a1a" },
  variantChipAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },
  variantChipActive: { backgroundColor: "#f5f3ff" },
  variantLabel: { fontSize: 12, color: "#666666" },
  variantLabelActive: { color: "#8b5cf6" },

  // Input
  inputContainer: {
    padding: 12,
    borderTopWidth: 1,
    borderTopColor: "#e5e5e5",
    backgroundColor: "#ffffff",
  },
  inputContainerDark: { borderTopColor: "#1a1a1a", backgroundColor: "#0a0a0a" },
  inputContainerAmoled: { borderTopColor: "#1a1a1a", backgroundColor: "#000000" },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
  },
  attachBtn: {
    width: 36,
    height: 40,
    justifyContent: "center",
    alignItems: "center",
  },
  input: {
    flex: 1,
    backgroundColor: "#f5f5f5",
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 16,
    maxHeight: 120,
    color: "#0a0a0a",
  },
  inputDark: { backgroundColor: "#1a1a1a", color: "#ffffff" },
  inputAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },
  inputListening: { borderWidth: 1, borderColor: "#ef4444" },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "#0a0a0a",
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 8,
  },
  sendBtnDark: { backgroundColor: "#ffffff" },
  sendBtnAmoled: { backgroundColor: "#ffffff" },
  sendBtnDisabled: { backgroundColor: "#cccccc" },
  micBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 8,
  },
  micBtnActive: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "#ef4444",
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 8,
  },
  stopBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "#ef4444",
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 8,
  },

  // Header
  headerTitle: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: 220 },
  headerTitleText: { fontSize: 17, fontWeight: "600", color: "#0a0a0a", flexShrink: 1 },
  headerTitleTextDark: { color: "#ffffff" },
  headerRight: { flexDirection: "row", alignItems: "center", gap: 8 },
  dirBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#f5f5f5",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  dirBadgeDark: { backgroundColor: "#1a1a1a" },
  dirBadgeAmoled: { backgroundColor: "#0a0a0a", borderWidth: 1, borderColor: "#1a1a1a" },
  dirText: { fontSize: 12, color: "#666666", fontWeight: "500" },
  dirTextDark: { color: "#888888" },
  costText: { fontSize: 13, color: "#0a0a0a", fontWeight: "600", fontVariant: ["tabular-nums"] },
  costTextDark: { color: "#e5e5e5" },
  // Placeholder for an absent header slot (#325): keeps the headerRight
  // child structure constant while reserving the slot's space.
  headerSlotHidden: { opacity: 0 },

  // SSE reconnect/connected banner
  banner: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    alignItems: "center",
  },
  bannerReconnecting: { backgroundColor: "#92400e" },
  bannerConnected: { backgroundColor: "#065f46" },
  bannerText: { color: "#ffffff", fontSize: 13, fontWeight: "500" },
  // Reconnect banner with last-error line + Copy (#214 AF-4): text column
  // left, Copy pill top-right.
  bannerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12 },
  bannerTextCol: { flex: 1 },
  bannerSubText: { fontSize: 12, color: "#fde68a" },
  bannerCopyPill: {
    backgroundColor: "#fff7ed",
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  bannerCopyText: { color: "#92400e", fontSize: 13, fontWeight: "700" },

  // Session error banner (agent run failed)
  bannerError: {
    backgroundColor: "#991b1b",
    flexDirection: "column",
    alignItems: "stretch",
    gap: 4,
  },
  bannerErrorRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  bannerErrorNext: { flex: 1, color: "#fecaca", fontSize: 12 },
  bannerErrorActions: { flexDirection: "row", gap: 16 },
  bannerErrorAction: { color: "#fecaca", fontSize: 13, fontWeight: "700" },

  // Pending revert (edit message) banner
  bannerRevert: {
    backgroundColor: "#1e3a8a",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  bannerAction: { color: "#93c5fd", fontSize: 13, fontWeight: "700" },

  // One-time chat display hint banner (issue #320, S13)
  bannerHint: {
    backgroundColor: "#4c1d95",
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingVertical: 10,
  },
  bannerHintRow: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  bannerHintText: { flex: 1, lineHeight: 18 },
  bannerHintActions: { flexDirection: "row", gap: 8 },
  bannerHintPrimary: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  bannerHintPrimaryText: { color: "#4c1d95", fontSize: 13, fontWeight: "700" },
  bannerHintSecondary: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#c4b5fd",
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  bannerHintSecondaryText: { color: "#ede9fe", fontSize: 13, fontWeight: "600" },
})
