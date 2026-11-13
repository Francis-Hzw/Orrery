import { log } from "../logger"
import type { HarnessConfig } from "../config"
import { defaultPolicy } from "../permissions/defaults"
import { createChatModel, MissingProviderKey, readModelConfig } from "../models/registry"
import { adaptTools, defaultToolRegistry } from "../tools"
import { createLeadRuntime, type LeadRuntime } from "./lead"

/**
 * Returns null instead of throwing when no provider key is configured.
 *
 * The sidecar has to start without a key: that is how the transport is tested,
 * and a missing key is a configuration state, not a crash. The echo agent stays
 * registered either way.
 */
export function tryCreateLeadRuntime(config: HarnessConfig): LeadRuntime | null {
  let modelConfig
  try {
    modelConfig = readModelConfig()
  } catch (error) {
    if (error instanceof MissingProviderKey) {
      log.warn("lead agent disabled: no provider key", { detail: error.message })
      return null
    }
    log.error("lead agent disabled", { detail: String(error) })
    return null
  }

  try {
    const model = createChatModel(modelConfig)
    const registry = defaultToolRegistry()
    const tools = adaptTools(registry, (signal) => ({
      cwd: config.workspaceRoots[0] ?? process.cwd(),
      policy: defaultPolicy(config.workspaceRoots),
      ...(signal ? { signal } : {}),
    }))

    log.info("lead agent enabled", {
      model: modelConfig.model,
      tools: registry.list().map((tool) => tool.name),
      workspaceRoots: config.workspaceRoots,
    })

    return createLeadRuntime({ model, tools })
  } catch (error) {
    log.error("lead agent disabled", { detail: String(error) })
    return null
  }
}
