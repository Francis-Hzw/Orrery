import { useSyncExternalStore } from "react"
import type { MoaBranchContent } from "@orrery/shared"

/**
 * The seats of one consultation, mirrored out of the transcript.
 *
 * The activity rows already live in the conversation, where they belong: they
 * are part of the record. This store exists for the other question - "what is
 * happening right now" - which a scrolling transcript answers badly. One
 * renderer, two surfaces, and neither re-implements the other.
 *
 * Only the newest panel is kept. A seat id is `${panelId}-r${i}`, so the prefix
 * both groups one consultation and says which is latest; without that rule the
 * board would fill up with seats from a panel five turns ago and look like it
 * was still working.
 */
export interface SubagentPanel {
  panelId: string
  seats: MoaBranchContent[]
}

let current: SubagentPanel | null = null
const listeners = new Set<() => void>()

function panelOf(branchId: string): string {
  const at = branchId.lastIndexOf("-")
  return at > 0 ? branchId.slice(0, at) : branchId
}

/** Aggregator last, references in the order they were asked. */
function order(seats: MoaBranchContent[]): MoaBranchContent[] {
  return [...seats].sort((left, right) => rank(left) - rank(right))
}

function rank(seat: MoaBranchContent): number {
  return seat.role === "aggregator" ? Number.MAX_SAFE_INTEGER : seat.index
}

export function recordBranch(seat: MoaBranchContent): void {
  const panelId = panelOf(seat.branchId)

  if (current === null || current.panelId !== panelId) {
    current = { panelId, seats: order([seat]) }
  } else {
    const others = current.seats.filter((entry) => entry.branchId !== seat.branchId)
    current = { panelId, seats: order([...others, seat]) }
  }

  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function snapshot(): SubagentPanel | null {
  return current
}

export function useSubagentPanel(): SubagentPanel | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
