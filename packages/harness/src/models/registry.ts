import process from "node:process"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ProviderProtocol } from "@orrery/shared"
import { assertUsableModel, resolveProvider, type ModelConfig } from "./providers"

export type { ModelCapabilities, ModelConfig, ProviderProfile } from "./providers"
export {
  assertUsableModel,
  findProvider,
  providerIds,
  providerList,
  providerSummaries,
  registerProvider,
  resolveProvider,
  selectedProviderId,
  UnknownProvider,
} from "./providers"

/** Thrown when the configured provider has no credential. A configuration state, not a crash. */
export class MissingProviderKey extends Error {}

/**
 * Thrown when the selected model cannot drive the lead agent's tools.
 *
 * Its own class because it is a configuration state with a specific fix - pick a
 * model, or say the endpoint supports tools - and lumping it into "the harness
 * failed to start" sends someone looking at a log for a bug that does not exist.
 */
export class ModelCannotDriveTools extends Error {}

/**
 * Thrown when a profile has nothing to fall back on and the operator has not
 * filled it in: a missing endpoint, an empty model id, or a dialect name that
 * matches nothing the profile accepts.
 *
 * Its own class because its fix is a field in a form, not a line in a log. The
 * alternative is worse than an error: both adapters carry a default host *and*
 * a default model of their own - `api.openai.com` with one of OpenAI's ids,
 * `api.anthropic.com` with one of Anthropic's - so an unset custom endpoint does
 * not fail, it sends the conversation to a vendor nobody chose, with a key that
 * cannot authenticate there, and the answer comes back blaming the key.
 */
export class ProviderNeedsConfiguration extends Error {}

export function readModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const provider = resolveProvider(env.ORRERY_PROVIDER)
  const apiKey = env[provider.keyEnv]?.trim()

  if (!apiKey) {
    // Two runs, two files that do not exist in the other one. A packaged app has
    // no repository to copy an .env from, so telling someone to create one sends
    // them looking for a directory that is not there.
    throw new MissingProviderKey(
      env.ORRERY_SERVED_BY_TAURI === "1"
        ? `${provider.keyEnv} is not set. Add it to the env object in settings.json, in the application data directory.`
        : `${provider.keyEnv} is not set. Copy .env.example to .env and add your key.`,
    )
  }

  // Read before the endpoint: an Anthropic base has a different shape than an
  // OpenAI one, so which dialect is wanted decides what counts as a mistake.
  const protocol = readProtocol(provider, env)
  const baseURL = (provider.baseUrlEnv ? env[provider.baseUrlEnv]?.trim() : undefined) || provider.defaultBaseUrl

  if (provider.endpointRequired && !baseURL) {
    throw new ProviderNeedsConfiguration(
      `provider "${provider.id}" has no built-in endpoint, so ${provider.baseUrlEnv} is not optional. ` +
        "Set it to the address of the service you are pointing at.",
    )
  }

  // Measured, not superstitious: the Anthropic client appends `/v1/messages` to
  // whatever base it is given, so a base ending in `/v1` asks for
  // `/v1/v1/messages` and a live service answers 404. Caught here because the
  // alternative is a 404 arriving as a mid-conversation model error three
  // seconds after the user pressed send, with the address looking fine.
  if (protocol === "anthropic" && baseURL?.endsWith("/v1")) {
    throw new ProviderNeedsConfiguration(
      `${provider.baseUrlEnv}="${baseURL}" ends in /v1 while the protocol is anthropic. ` +
        "The Anthropic client appends /v1/messages to the base, which was measured returning 404. " +
        "Use the service's Anthropic prefix instead - for DeepSeek, https://api.deepseek.com/anthropic.",
    )
  }

  const model = env.ORRERY_MODEL?.trim() || provider.defaultModel

  if (model.length === 0) {
    throw new ProviderNeedsConfiguration(
      `provider "${provider.id}" has no default model, so ORRERY_MODEL is not optional - name the model id ` +
        "the endpoint serves. Nothing was used in its place, because an SDK default would quietly ask the " +
        "vendor's own catalogue for a model you did not choose.",
    )
  }

  assertUsableModel(provider, model, "ORRERY_MODEL")

  return {
    provider: provider.id,
    apiKey,
    model,
    ...(baseURL ? { baseURL } : {}),
    ...(protocol ? { protocol } : {}),
    timeoutMs: positiveInt(env.ORRERY_MODEL_TIMEOUT_MS, 30_000),
    maxRetries: positiveInt(env.ORRERY_MODEL_MAX_RETRIES, 2),
  }
}

/**
 * The dialect a profile is asked to speak, or `undefined` when it speaks one.
 *
 * Case-folded, because `Anthropic` is a capitalisation slip and not a config
 * state worth refusing over. Anything else that is not on the profile's list is
 * refused by name: defaulting it to `openai` would point an Anthropic address at
 * a request body it does not parse, and the failure would look like the vendor
 * being broken.
 */
export function readProtocol(
  provider: { protocolEnv?: string; protocols?: readonly ProviderProtocol[] },
  env: NodeJS.ProcessEnv = process.env,
): ProviderProtocol | undefined {
  const { protocolEnv, protocols } = provider
  if (!protocolEnv || !protocols || protocols.length === 0) return undefined

  const raw = env[protocolEnv]?.trim().toLowerCase() ?? ""
  if (raw === "") return protocols[0]

  if (!(protocols as readonly string[]).includes(raw)) {
    throw new ProviderNeedsConfiguration(
      `${protocolEnv}="${env[protocolEnv]}" is not a protocol this provider accepts. Use one of: ${protocols.join(", ")}.`,
    )
  }

  return raw as ProviderProtocol
}

/** An unparsable or non-positive tuning value falls back rather than disabling the timeout. */
function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * The lead's model: a vendor that can call tools, or nothing.
 *
 * Returning `BaseChatModel` instead of a vendor class is the point of the
 * registry. The graph, the distiller and the panel each took the concrete type -
 * and the panel took it as a *parameter default*, which is how adding a second
 * provider used to break silently instead of loudly.
 *
 * `false` and `null` are refused for different reasons and say so differently.
 * A model the adapter describes as unable to call tools has no business driving
 * an agent. A model nobody has heard of might be fine - that is how a gateway
 * works - so it is refused too, but with the name of the one line that says
 * otherwise, because the alternative is an agent that quietly answers in prose
 * about files it never opened.
 */
export function createChatModel(config: ModelConfig, env: NodeJS.ProcessEnv = process.env): BaseChatModel {
  const model = buildModel(config)
  const toolCalling = resolveProvider(config.provider).capabilities(model).toolCalling

  // Asked first: the override is for "unknown", and must never talk a known
  // `false` into being a lead.
  if (toolCalling === false) {
    throw new ModelCannotDriveTools(`model ${config.model} does not advertise tool calling`)
  }

  if (toolCalling === null && env.ORRERY_MODEL_TOOL_CALLING !== "1") {
    throw new ModelCannotDriveTools(
      `no published capability profile for model "${config.model}" under provider "${config.provider}". ` +
        "If that endpoint does support tool calling, say so with ORRERY_MODEL_TOOL_CALLING=1.",
    )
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
export function createAnswerModel(config: ModelConfig): BaseChatModel {
  return buildModel(config)
}

function buildModel(config: ModelConfig): BaseChatModel {
  return resolveProvider(config.provider).build(config)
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

/**
 * The panel stays inside one provider on purpose: adding a second vendor would
 * send the same conversation text somewhere new, which is a wider data flow than
 * the single key the user configured agreed to. So the provider comes from
 * `ORRERY_PROVIDER` and its own credential, and these lists choose models inside
 * it - never a destination. That is also why `consult_panel` may keep a `read`
 * risk floor: no value in this file can point the panel at a new one.
 */
export function readMoaLineup(env: NodeJS.ProcessEnv = process.env): MoaLineup | undefined {
  if (env.ORRERY_MOA?.trim() === "0") return undefined

  const base = readModelConfig(env)
  const provider = resolveProvider(base.provider)
  const configured = splitList(env.ORRERY_MOA_REFERENCES)
  const models = configured.length > 0 ? configured : provider.defaultReferences

  // A provider with no known catalogue gets no panel rather than a panel of
  // guesses: a reference model that does not exist on the gateway fails when the
  // lead first asks for a second opinion, which is the mid-request failure this
  // whole startup check exists to avoid.
  if (models.length === 0) return undefined

  const references = models.map((model, index) => {
    // A retired id in the panel would not fail at startup, it would fail when
    // the lead first asks for a second opinion - the trap this check exists for.
    assertUsableModel(provider, model, "ORRERY_MOA_REFERENCES")
    return {
      profileId: model,
      config: { ...base, model },
      persona: REFERENCE_PERSONAS[index % REFERENCE_PERSONAS.length] ?? REFERENCE_PERSONAS[0] ?? "",
    }
  })

  const aggregatorModel = env.ORRERY_MOA_AGGREGATOR?.trim() || provider.defaultAggregator

  // Refused rather than defaulted, and refused loudly rather than by dropping
  // the panel: an operator who named seats asked for a second opinion, and an
  // empty aggregator id would hand the merging step to whatever model the SDK
  // falls back to - a vendor's own catalogue deciding how the panel's answers
  // get combined.
  if (aggregatorModel.length === 0) {
    throw new ProviderNeedsConfiguration(
      `${provider.label} has no default aggregator model, so ORRERY_MOA_AGGREGATOR is not optional once ` +
        "ORRERY_MOA_REFERENCES names seats - say which model merges their answers.",
    )
  }

  assertUsableModel(provider, aggregatorModel, "ORRERY_MOA_AGGREGATOR")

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
