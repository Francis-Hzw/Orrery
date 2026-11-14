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
    // Two runs, two files that do not exist in the other one. A packaged app has
    // no repository to copy an .env from, so telling someone to create one sends
    // them looking for a directory that is not there.
    throw new MissingProviderKey(
      env.ORRERY_SERVED_BY_TAURI === "1"
        ? "DEEPSEEK_API_KEY is not set. Add it to the env object in settings.json, in the application data directory."
        : "DEEPSEEK_API_KEY is not set. Copy .env.example to .env and add your key.",
    )
  }

  const model = env.ORRERY_MODEL?.trim() || "deepseek-v4-flash"
  assertModelId(model, "ORRERY_MODEL")

  return {
    apiKey,
    model,
    baseURL: env.DEEPSEEK_BASE_URL?.trim() || undefined,
    timeoutMs: positiveInt(env.ORRERY_MODEL_TIMEOUT_MS, 30_000),
    maxRetries: positiveInt(env.ORRERY_MODEL_MAX_RETRIES, 2),
  }
}

/** Nothing may become an env-selected model id without going through this. */
function assertModelId(model: string, source: string): void {
  if (RETIRED_MODELS.includes(model)) {
    throw new Error(
      `${source}="${model}" was retired by DeepSeek on 2026-07-24; use deepseek-v4-flash or deepseek-v4-pro`,
    )
  }
}

/** An unparsable or non-positive tuning value falls back rather than disabling the timeout. */
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function createChatModel(config: ModelConfig): ChatDeepSeek {
  const model = buildModel(config)

  // The adapter publishes what each id can actually do. Asking before the
  // first turn turns a silent tool-less answer into a startup error.
  const profile = model.profile
  if (profile?.toolCalling !== true) {
    throw new Error(`model ${config.model} does not advertise tool calling`)
  }

  return model
}

/**
 * For the MoA roles, which answer once and are never given tools.
 *
 * The tool-calling assertion above is correct for the lead and wrong here: a
 * reference model that cannot call tools is still a usable second opinion, and
 * rejecting it would shrink the panel for no safety gain.
 */
export function createAnswerModel(config: ModelConfig): ChatDeepSeek {
  return buildModel(config)
}

function buildModel(config: ModelConfig): ChatDeepSeek {
  return new ChatDeepSeek({
    model: config.model,
    apiKey: config.apiKey,
    ...(config.baseURL ? { configuration: { baseURL: config.baseURL } } : {}),
    ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
    timeout: config.timeoutMs,
    maxRetries: config.maxRetries,
    streaming: true,
  })
}

/**
 * One MoA role's model *and* the instructions it answers under. A reference is
 * not distinguished by weights alone - the whole point of the mix is that the
 * panellists look at the same question differently.
 */
export interface MoaRoleConfig {
  profileId: string
  config: ModelConfig
  persona: string
}

export interface MoaLineup {
  references: MoaRoleConfig[]
  aggregator: MoaRoleConfig
}

const DEFAULT_REFERENCES = ["deepseek-v4-flash", "deepseek-v4-pro"]

/**
 * The default panel stays inside one provider on purpose. Adding a second
 * vendor would send the same conversation text somewhere new, which is a wider
 * data flow than the user agreed to by configuring a key - so that has to be an
 * explicit `ORRERY_MOA_REFERENCES`, never a default.
 */
export function readMoaLineup(env: NodeJS.ProcessEnv = process.env): MoaLineup | undefined {
  if (env.ORRERY_MOA?.trim() === "0") return undefined

  const base = readModelConfig(env)
  const configured = splitList(env.ORRERY_MOA_REFERENCES)
  const references = (configured.length > 0 ? configured : DEFAULT_REFERENCES).map((model, index) => {
    // A retired id in the panel would not fail at startup, it would fail when
    // the lead first asks for a second opinion - the trap this check exists for.
    assertModelId(model, "ORRERY_MOA_REFERENCES")
    return {
      profileId: model,
      config: { ...base, model },
      persona: REFERENCE_PERSONAS[index % REFERENCE_PERSONAS.length] ?? REFERENCE_PERSONAS[0] ?? "",
    }
  })

  const aggregatorModel = env.ORRERY_MOA_AGGREGATOR?.trim() || "deepseek-v4-pro"
  assertModelId(aggregatorModel, "ORRERY_MOA_AGGREGATOR")

  return {
    references,
    aggregator: {
      profileId: aggregatorModel,
      config: { ...base, model: aggregatorModel },
      persona: AGGREGATOR_PERSONA,
    },
  }
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
}

const REFERENCE_PERSONAS = [
  "你在评审小组里负责找出错误：优先怀疑题面里给的代码，指出它在哪种输入下失败。",
  "你在评审小组里负责给出可执行的方案：优先给出具体的做法与代码，并说明取舍。",
]

const AGGREGATOR_PERSONA = `你在汇总一个评审小组的独立回答。你的价值不是平均它们：
- 一致的部分直接给出结论；
- 冲突的部分必须说明谁不同意什么、为什么，不要因为多数就抹掉少数意见；
- 小组里没人知道的部分要明说，不要编。`
