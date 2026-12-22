import { isValidElement, type ReactElement, type ReactNode } from "react"
import {
  chunkText,
  MAX_INITIAL_LINES,
  MAX_INITIAL_LIST_ITEMS,
  MAX_INITIAL_TABLE_COLS,
  MAX_INITIAL_VIEWS,
  windowCount,
} from "../../lib/text-bounds"
import { estimateMathViews } from "../../lib/math-segments"
import { mathGrantCost, peekMathCache } from "./math-engine"

// Views one parsed node mounts initially. The walk counts React elements
// (≈ Fabric host views) in the node's tree, expanding the prop-carried
// trees BoundedTable/BoundedList/CodeBlock mount from, mirroring each
// component's initial window exactly: a table counts its visible header
// columns plus its view-budget of rows, a list its item/view-budgeted
// initial items, a code block its header plus its initial chunk-rows.
// The estimate only has to never badly undercount — the budget is a
// batch bound, not layout. Shared by Markdown's block windowing and
// BoundedList/BoundedTable's internal windowing (issue #345) so every
// level bounds by the same counted views.
export function countBlockViews(node: ReactNode): number {
  if (node == null || typeof node !== "object") return 0
  if (Array.isArray(node)) return node.reduce((sum, child) => sum + countBlockViews(child), 0)
  if (!isValidElement(node)) return 0
  const props = (node as ReactElement<Record<string, unknown>>).props
  // Math (issue #361) before the code branch, so a math block is never
  // charged as code. Estimate without converting; on a cache hit charge
  // the actual parsed node count (+ grant overhead) instead.
  if (typeof props.mathTex === "string") {
    const cached = peekMathCache(props.mathTex, props.mathDisplay === true)
    if (cached) return mathGrantCost(cached)
    return estimateMathViews(props.mathTex)
  }
  if (Array.isArray(props.rows) && Array.isArray(props.header)) {
    const header = props.header as ReactNode[]
    const rows = props.rows as ReactNode[][]
    const cols = Math.min(Math.max(1, header.length), MAX_INITIAL_TABLE_COLS)
    const rowCosts = rows.map((row) => countBlockViews(row.slice(0, cols)))
    // Mirror BoundedTable exactly: header cost is the row window's
    // initialCost, so estimate and component cannot drift (#361).
    const headerCost = countBlockViews(header.slice(0, cols))
    const shownRows = windowCount(rowCosts, MAX_INITIAL_VIEWS, 1, headerCost)
    return 3 + headerCost + rowCosts.slice(0, shownRows).reduce((a, b) => a + b, 0)
  }
  if (Array.isArray(props.li)) {
    const items = props.li as ReactNode[]
    const costs = items.map((item) => countBlockViews(item))
    const shown = Math.min(windowCount(costs, MAX_INITIAL_VIEWS, 1), MAX_INITIAL_LIST_ITEMS)
    return 1 + costs.slice(0, shown).reduce((a, b) => a + b, 0)
  }
  if (typeof props.code === "string") {
    const totalRows = (props.code as string).split("\n").reduce((sum, line) => sum + chunkText(line).length, 0)
    return 4 + Math.min(totalRows, MAX_INITIAL_LINES)
  }
  return 1 + countBlockViews(props.children as ReactNode)
}
