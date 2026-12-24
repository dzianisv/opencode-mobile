// Cumulative session cost ($) — the single source of truth for every place
// the UI shows what a session has spent so far (the session header, #293,
// and the SessionInfo pulldown). The server reports cost per assistant
// message (Message.cost) and, on v2, a cumulative session total; the
// session total is that server total when present, else the sum over
// assistant messages, exactly how the terminal UI derives it.
//
// No runtime imports (Message is type-only) so this stays importable from
// plain node --test without the SDK resolve hook.

import type { Message } from "./sdk"

type CostedMessage = Pick<Message, "role" | "cost">

/**
 * Session cost: the server's cumulative total when it sends one (v2
 * session info / session.usage.updated — the same number the desktop UI
 * shows), otherwise the sum of per-assistant-message costs. The server
 * total wins because a fetched message projection can carry only its
 * last step's cost, which made the summed total read $0.04 under the
 * desktop value (#343). User messages never carry a cost.
 */
export function sessionCost(messages: CostedMessage[], serverTotal?: number): number {
  if (serverTotal !== undefined && Number.isFinite(serverTotal)) return serverTotal
  let total = 0
  for (const msg of messages) {
    if (msg.role !== "assistant") continue
    if (msg.cost) total += msg.cost
  }
  return total
}

/**
 * Format a cost for display: "$1.23" at $1+, otherwise up to 4 decimals
 * with trailing zeros trimmed (min 2dp) so $0.0143 stays exact instead of
 * rounding to $0.01, and $0.10 reads as $0.10, not $0.1.
 */
export function formatSessionCost(cost: number): string {
  if (cost >= 1) return `$${cost.toFixed(2)}`
  let text = cost.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")
  if (/^\d+\.\d$/.test(text)) text += "0"
  return `$${text}`
}

/**
 * Header text for a session, or null when there is no cost to show: a
 * session with no priced assistant messages renders nothing — never
 * "$0.00" and never an error.
 */
export function sessionCostText(messages: CostedMessage[], serverTotal?: number): string | null {
  const total = sessionCost(messages, serverTotal)
  if (total <= 0) return null
  return formatSessionCost(total)
}
