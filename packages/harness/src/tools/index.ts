import { readFileTool, writeFileTool } from "./fs"
import { createReadConclusionTool, createSearchConclusionsTool } from "./context"
import { ToolRegistry } from "./registry"
import { shellTool } from "./shell"
import type { ContextStore } from "../context/store"

export * from "./registry"
export * from "./adapter"
export { PermissionViolation, guardPath, readFileTool, writeFileTool } from "./fs"
export { shellTool } from "./shell"
export { createReadConclusionTool, createSearchConclusionsTool } from "./context"

/**
 * The store is optional so the registry stays usable in tests that do not care
 * about context. Without it there is no way to open or even find a handle, so
 * neither context tool is registered rather than registering ones that cannot
 * work.
 */
export function defaultToolRegistry(store?: ContextStore): ToolRegistry {
  const tools = [readFileTool, writeFileTool, shellTool]
  if (store) tools.push(createReadConclusionTool(store), createSearchConclusionsTool(store))
  return new ToolRegistry(tools)
}
