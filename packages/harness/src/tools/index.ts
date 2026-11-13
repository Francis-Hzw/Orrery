import { readFileTool, writeFileTool } from "./fs"
import { ToolRegistry } from "./registry"
import { shellTool } from "./shell"

export * from "./registry"
export * from "./adapter"
export { PermissionViolation, guardPath, readFileTool, writeFileTool } from "./fs"
export { shellTool } from "./shell"

export function defaultToolRegistry(): ToolRegistry {
  return new ToolRegistry([readFileTool, writeFileTool, shellTool])
}
