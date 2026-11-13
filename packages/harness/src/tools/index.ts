import { readFileTool, writeFileTool } from "./fs"
import { createReadConclusionTool } from "./context"
import { ToolRegistry } from "./registry"
import { shellTool } from "./shell"
import type { ContextStore } from "../context/store"

export * from "./registry"
export * from "./adapter"
export { PermissionViolation, guardPath, readFileTool, writeFileTool } from "./fs"
export { shellTool } from "./shell"
export { createReadConclusionTool } from "./context"

/**
 * The store is optional so the registry stays usable in tests that do not care
 * about context. Without it there is no way to open a handle, and no
 * `read_conclusion` is registered rather than registering one that cannot work.
 */
export function defaultToolRegistry(store?: ContextStore): ToolRegistry {
  const tools = [readFileTool, writeFileTool, shellTool]
  if (store) tools.push(createReadConclusionTool(store))
  return new ToolRegistry(tools)
}
