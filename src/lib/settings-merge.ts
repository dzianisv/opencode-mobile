// Pure settings helpers extracted from stores/settings.ts so the clamp + the
// forward-compatible merge (the upgrade path: stored data from an older app
// version that predates a newer notification category) are unit-testable without
// pulling in zustand / expo-secure-store.

export function clampPageSize(size: number): number {
  return Math.max(10, Math.min(200, size))
}

/**
 * Merge stored settings over defaults. Stored values win, but any top-level field
 * or notification category missing from storage falls back to its default — so a
 * user upgrading to a build with a new setting gets that setting's default rather
 * than `undefined`. Defaults are passed in to keep this module dependency-free.
 */
export function mergeStoredSettings<T extends { notifications: Record<string, boolean> }>(
  defaults: T,
  parsed: Partial<T>,
): T {
  return {
    ...defaults,
    ...parsed,
    notifications: { ...defaults.notifications, ...parsed.notifications },
  }
}

export type ChatDisplayMode = "full" | "compact" | "messages" | "ultra"

const CHAT_DISPLAY_MODES: readonly ChatDisplayMode[] = ["full", "compact", "messages", "ultra"]

export interface ChatDisplayResolution {
  chatDisplayMode: ChatDisplayMode
  chatDisplayHintSeen: boolean
  /** True when load() must write the resolved values back immediately. */
  persistNow: boolean
}

/**
 * Dual default for the chat display mode (issue #320, PRD §4): one DEFAULTS
 * object cannot yield two defaults through the merge, so load() resolves the
 * mode explicitly from what was stored:
 * - no stored settings at all (fresh install) -> "compact", hint already
 *   seen (fresh installs never see the hint), persisted immediately;
 * - stored settings without a valid chatDisplayMode key (existing install
 *   upgrading) -> "full" (no surprise change) with the one-time hint armed
 *   (chatDisplayHintSeen = false), both persisted immediately so the armed
 *   state survives an unrelated settings write before the first session open;
 * - a stored chatDisplayMode -> that value wins; the hint shows only when a
 *   stored chatDisplayHintSeen === false armed it.
 */
export function resolveChatDisplay(
  parsed: { chatDisplayMode?: unknown; chatDisplayHintSeen?: unknown } | null,
): ChatDisplayResolution {
  if (parsed === null) {
    return { chatDisplayMode: "compact", chatDisplayHintSeen: true, persistNow: true }
  }
  const stored = parsed.chatDisplayMode
  if (typeof stored === "string" && (CHAT_DISPLAY_MODES as readonly string[]).includes(stored)) {
    return {
      chatDisplayMode: stored as ChatDisplayMode,
      chatDisplayHintSeen: parsed.chatDisplayHintSeen !== false,
      persistNow: false,
    }
  }
  return { chatDisplayMode: "full", chatDisplayHintSeen: false, persistNow: true }
}
