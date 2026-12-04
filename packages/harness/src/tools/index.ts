import { createWebFetchTool } from "./web-fetch"
import { editFileTool, readFileTool, writeFileTool } from "./fs"
import { createTaskMemoryTool } from "./memory"
import { createReadConclusionTool, createSearchConclusionsTool } from "./context"
import { createConsultPanelTool } from "./moa"
import { createReportFindingsTool, type FindingsLedger } from "./findings"
import { createRespondFindingsTool } from "./verdicts"
import { ToolRegistry } from "./registry"
import { shellTool } from "./shell"
import { listDirectoryTool, globTool, searchTextTool } from "./discovery"
import type { ContextStore } from "../context/store"
import type { MoaPanel } from "../moa/panel"
import type { SearchConfig } from "../search/config"
import { createWebSearchTool } from "./web-search"

export * from "./registry"
export * from "./adapter"
export { PermissionViolation, guardPath, editFileTool, readFileTool, writeFileTool } from "./fs"
export { shellTool } from "./shell"
export { listDirectoryTool, globTool, searchTextTool } from "./discovery"
export { createReadConclusionTool, createSearchConclusionsTool } from "./context"
export { createConsultPanelTool } from "./moa"
export * from "./findings"
export * from "./verdicts"

/**
 * The store is optional so the registry stays usable in tests that do not care
 * about context. Without it there is no way to open or even find a handle, so
 * neither context tool is registered rather than registering ones that cannot
 * work. The panel is the same rule for the same reason: a `consult_panel` the
 * lead can call but that has no models behind it is worse than no tool.
 */
export function defaultToolRegistry(options: {
  store?: ContextStore
  panel?: MoaPanel
  findings?: FindingsLedger
  search?: SearchConfig
} = {}): ToolRegistry {
  const { store, panel, findings } = options
  const tools = [createWebFetchTool(), readFileTool, writeFileTool, editFileTool, shellTool, listDirectoryTool, globTool, searchTextTool]
  if (options.search) tools.push(createWebSearchTool(options.search))
  if (store) tools.push(createReadConclusionTool(store), createSearchConclusionsTool(store), createTaskMemoryTool(store))
  if (panel) tools.push(createConsultPanelTool(panel))
  // Registered only when there is a ledger to receive them: a tool whose findings go
  // nowhere would tell a reviewer they had been reported while nobody could act on them.
  if (findings) tools.push(createReportFindingsTool(findings), createRespondFindingsTool(findings))
  return new ToolRegistry(tools)
}
