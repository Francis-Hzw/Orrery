import { createContext, useContext } from "react"
import type { ReactNode } from "react"

export interface WorkspaceCommand {
  id: string
  label: string
  shortcut?: string
  group: string
  icon?: ReactNode
  disabled?: boolean
  checked?: boolean
  run: () => void
}

interface CommandState {
  workspaceBusy?: boolean
  commands: WorkspaceCommand[]
  execute: (id: string) => void
  setRunState: (running: boolean, stop?: () => void) => void
}

export const WorkspaceCommands = createContext<CommandState | null>(null)
export function useWorkspaceCommands() { return useContext(WorkspaceCommands) }

/** Local window shortcuts only; never intercept text editing or IME composition. */
export function commandForKey(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing" | "repeat">): string | undefined {
  if (event.isComposing || event.repeat || event.metaKey) return
  if (!event.ctrlKey && !event.altKey && event.key === "F6") return event.shiftKey ? "previous-pane" : "next-pane"
  if (!event.ctrlKey) return
  const key = event.key.toLowerCase()
  if (event.altKey && !event.shiftKey) return ({ "1": "dashboard", "2": "changes", "3": "timeline", "4": "team" } as Record<string, string>)[key]
  if (event.altKey) return
  if (event.shiftKey) return ({ n: "new", f: "search", p: "commands", b: "inspector", j: "running-tasks", ".": "stop", ">": "stop" } as Record<string, string>)[key]
  return ({ b: "navigation", ",": "settings", l: "compose" } as Record<string, string>)[key]
}
