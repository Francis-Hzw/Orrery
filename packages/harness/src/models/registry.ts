import process from "node:process"
import { ChatDeepSeek } from "@langchain/deepseek"

/**
 * The model IDs DeepSeek retired on 2026-07-24. They still resolve in the
 * adapter's profile table, which is exactly why a stale default is dangerous:
 * it will not fail to construct, it will fail at request time.
 */
const RETIRED_MODELS = ["deepseek-chat", "deepseek-reasoner"]

export interface ModelConfig {
  apiKey: string
  model: string
  baseURL?: string
  maxTokens?: number
  /**
   * Per-request ceiling. Without one the SDK sat on an unreachable host for
   * ~80s retrying with backoff while the UI showed a spinner and no error -
   * which is worse than failing, because nothing tells the user why.
   */
  timeoutMs: number
  maxRetries: number
}

export class MissingProviderKey extends Error {}

export function readModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const apiKey = env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) {
    throw new MissingProviderKey(
      "DEEPSEEK_API_KEY is not set. Copy .env.example to .env and add your key.",
    )
  }

  const model = env.ORRERY_MODEL?.trim() || "deepseek-v4-flash"
  if (RETIRED_MODELS.includes(model)) {
    throw new Error(
      `ORRERY_MODEL="${model}" was retired by DeepSeek on 2026-07-24; use deepseek-v4-flash or deepseek-v4-pro`,
    )
  }

  return {
    apiKey,
    model,
    baseURL: env.DEEPSEEK_BASE_URL?.trim() || undefined,
    timeoutMs: positiveInt(env.ORRERY_MODEL_TIMEOUT_MS, 30_000),
    maxRetries: positiveInt(env.ORRERY_MODEL_MAX_RETRIES, 2),
  }
}

/** An unparsable or non-positive tuning value falls back rather than disabling the timeout. */
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function createChatModel(config: ModelConfig): ChatDeepSeek {
  const model = new ChatDeepSeek({
    model: config.model,
    apiKey: config.apiKey,
    ...(config.baseURL ? { configuration: { baseURL: config.baseURL } } : {}),
    ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
    timeout: config.timeoutMs,
    maxRetries: config.maxRetries,
    streaming: true,
  })

  // The adapter publishes what each id can actually do. Asking before the
  // first turn turns a silent tool-less answer into a startup error.
  const profile = model.profile
  if (profile?.toolCalling !== true) {
    throw new Error(`model ${config.model} does not advertise tool calling`)
  }

  return model
}
