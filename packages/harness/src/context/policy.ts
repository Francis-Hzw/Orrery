import { z } from "zod"
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_RESPONSE_RESERVE } from "./budget"

const budget = z.object({
  contextWindowTokens: z.number().int().positive().optional(),
  responseReserveTokens: z.number().int().nonnegative().optional(),
}).strict()
const profiles = z.object({
  models: z.record(z.string(), budget).optional(),
  agents: z.record(z.string(), budget).optional(),
}).strict()
export type ContextProfiles = z.infer<typeof profiles>

export function readContextProfiles(raw?: string): ContextProfiles | undefined {
  if (!raw?.trim()) return undefined
  try { return profiles.parse(JSON.parse(raw)) }
  catch { throw new Error("ORRERY_CONTEXT_PROFILES 必须是合法的 models/agents 预算 JSON") }
}

export function resolveContextPolicy(input: {
  contextWindowTokens?: number; responseReserveTokens?: number; profiles?: ContextProfiles
}, producer: string, modelKey?: string) {
  const resolved = { contextWindowTokens: DEFAULT_CONTEXT_WINDOW, responseReserveTokens: DEFAULT_RESPONSE_RESERVE,
    ...(input.contextWindowTokens === undefined ? {} : { contextWindowTokens: input.contextWindowTokens }),
    ...(input.responseReserveTokens === undefined ? {} : { responseReserveTokens: input.responseReserveTokens }),
    ...(modelKey ? input.profiles?.models?.[modelKey] : {}), ...input.profiles?.agents?.[producer] }
  if (resolved.responseReserveTokens >= Math.floor(resolved.contextWindowTokens * 0.9)) {
    throw new Error("上下文回答预留必须小于容量的 90%：" + producer)
  }
  return resolved
}
