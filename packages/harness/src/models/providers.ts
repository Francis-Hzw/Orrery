import { ChatDeepSeek } from "@langchain/deepseek"
import { ChatOpenAI } from "@langchain/openai"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ProviderListResponse, ProviderSummary } from "@orrery/shared"

/**
 * A vendor's facts, in one place.
 *
 * Everything below this line used to be spread across the config reader, the
 * model factory and the MoA lineup defaults - which is why adding a second
 * provider meant editing four files that each assumed DeepSeek. The rule this
 * registry enforces is that `ModelConfig` stays vendor-neutral and no vendor
 * name appears outside its own profile.
 */

/** What a built model can actually be asked to do. */
export interface ModelCapabilities {
  /**
   * `true` = the adapter says it can. `false` = it says it cannot. `null` = it
   * published nothing about this id.
   *
   * The third value is the whole reason for the type. An OpenAI-compatible
   * gateway is the normal way to reach a model this SDK has never heard of, so
   * folding unknown into "cannot" would refuse every gateway; folding it into
   * "can" is the silent tool-less answer the check exists to prevent. Unknown is
   * refused too - but by name, with the one line that says otherwise.
   */
  toolCalling: boolean | null
}

/**
 * Both adapters publish a profile for ids they know and an empty object for
 * ones they do not - measured, not assumed: `gpt-4.1-mini` reports
 * `toolCalling: true`, `gpt-3.5-turbo` reports `false`, and `deepseek-v4-flash`
 * reached through the OpenAI client reports nothing at all.
 */
function profileToolCalling(model: BaseChatModel): boolean | null {
  const published = (model as { profile?: { toolCalling?: boolean } }).profile
  return published?.toolCalling ?? null
}

/**
 * The neutral per-model settings. `provider` is part of the identity because the
 * MoA panel hands these around as values: a role that lost its provider would
 * silently answer from a different vendor than the one configured.
 */
export interface ModelConfig {
  provider: string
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

export interface ProviderProfile {
  id: string
  /** What a person reads when the key is missing. */
  label: string
  /** Environment variable holding this vendor's credential. */
  keyEnv: string
  /** Environment variable holding an override endpoint, if the vendor speaks one. */
  baseUrlEnv?: string
  defaultBaseUrl?: string
  defaultModel: string
  /**
   * Panel defaults, because "two references and a stronger aggregator" is a
   * fact about a catalogue, not about a design.
   */
  defaultReferences: string[]
  defaultAggregator: string
  /**
   * Ids the vendor retired. They still resolve in a live adapter's profile
   * table, which is exactly why naming them at startup matters: a stale default
   * will not fail to construct, it will fail mid-request.
   */
  retiredModels: string[]
  /**
   * Asked of the built instance, so the answer comes from the adapter that will
   * serve the request rather than from a table someone forgot to update.
   */
  capabilities(model: BaseChatModel): ModelCapabilities
  build(config: ModelConfig): BaseChatModel
}

/** Thrown for a provider name that is not registered, as a configuration state. */
export class UnknownProvider extends Error {}

const deepseek: ProviderProfile = {
  id: "deepseek",
  label: "DeepSeek",
  keyEnv: "DEEPSEEK_API_KEY",
  baseUrlEnv: "DEEPSEEK_BASE_URL",
  defaultModel: "deepseek-v4-flash",
  defaultReferences: ["deepseek-v4-flash", "deepseek-v4-pro"],
  defaultAggregator: "deepseek-v4-pro",
  retiredModels: ["deepseek-chat", "deepseek-reasoner"],

  capabilities: (model) => ({ toolCalling: profileToolCalling(model) }),

  build(config) {
    return new ChatDeepSeek({
      model: config.model,
      apiKey: config.apiKey,
      ...(config.baseURL ? { configuration: { baseURL: config.baseURL } } : {}),
      ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      streaming: true,
    })
  },
}

/**
 * Any vendor that speaks the OpenAI chat-completions protocol - which is most
 * gateways, self-hosted servers, and DeepSeek itself.
 *
 * Its endpoint is configurable, and that is the honest cost of this file: with
 * a key and a base URL for this provider, conversation text goes where the
 * operator pointed it. Nothing per-call or per-panel can do that - the base URL
 * is read once, at startup, from the environment the shell was given - so the
 * `read` floor on `consult_panel` still means what it says.
 */
const openaiCompatible: ProviderProfile = {
  id: "openai",
  label: "OpenAI-compatible",
  keyEnv: "OPENAI_API_KEY",
  baseUrlEnv: "OPENAI_BASE_URL",
  defaultBaseUrl: "https://api.openai.com/v1",
  defaultModel: "gpt-4.1-mini",
  /**
   * Empty, and that is a statement rather than a gap. We do not know what a
   * gateway hosts, so there is no responsible default panel: the MoA tool is
   * switched off until the operator names the seats themselves.
   */
  defaultReferences: [],
  defaultAggregator: "gpt-4.1-mini",
  retiredModels: [],

  capabilities: (model) => ({ toolCalling: profileToolCalling(model) }),

  build(config) {
    return new ChatOpenAI({
      model: config.model,
      apiKey: config.apiKey,
      ...(config.baseURL ? { configuration: { baseURL: config.baseURL } } : {}),
      ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      streaming: true,
    })
  },
}

const registry = new Map<string, ProviderProfile>([
  [deepseek.id, deepseek],
  [openaiCompatible.id, openaiCompatible],
])
const DEFAULT_PROVIDER = deepseek.id

/**
 * What the settings panel needs to offer a vendor, without the panel knowing
 * anything about vendors. `build` and `capabilities` stay out: a UI has no
 * business holding a constructor. The shape is shared because the frontend
 * reads it over HTTP and both ends must agree on the credential's variable name.
 */
export function providerSummaries(): ProviderSummary[] {
  return [...registry.values()].map(({ id, label, keyEnv, baseUrlEnv, defaultModel }) => ({
    id,
    label,
    keyEnv,
    baseUrlEnv: baseUrlEnv ?? null,
    defaultModel,
  }))
}

/** Lookup without the verdict - see `selectedProviderId` for why. */
export function findProvider(id: string): ProviderProfile | undefined {
  return registry.get(id)
}

/**
 * Everything the settings panel shows, in one call.
 *
 * Read from the environment the *running* process was given, not from
 * settings.json: the panel is reporting what is in effect, and the two differ
 * whenever a restart is pending or a reserved name was dropped on the way in.
 */
export function providerList(env: NodeJS.ProcessEnv = process.env): ProviderListResponse {
  const active = selectedProviderId(env)
  const provider = findProvider(active)

  return {
    active,
    model: env.ORRERY_MODEL?.trim() || provider?.defaultModel || "",
    toolCallingDeclared: env.ORRERY_MODEL_TOOL_CALLING?.trim() === "1",
    providers: providerSummaries(),
  }
}

/**
 * Which provider this process was told to use.
 *
 * Reports the requested name without validating it, because this feeds a
 * screen: the panel has to be able to show "that vendor is not registered"
 * rather than quietly display the one that happens to be installed. Refusing to
 * start over a bad name is the model factory's job, not this one's.
 */
export function selectedProviderId(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORRERY_PROVIDER?.trim() || DEFAULT_PROVIDER
}

/**
 * Adds a vendor.
 *
 * Deliberately a call, not a directory scan: an extension point that loads
 * whatever it finds is a supply-chain surface, and a coding agent whose tools
 * can read the filesystem should not gain a third-party network client without
 * someone deciding that in code.
 */
export function registerProvider(profile: ProviderProfile): void {
  if (registry.has(profile.id)) throw new Error(`provider "${profile.id}" is already registered`)
  registry.set(profile.id, profile)
}

export function providerIds(): string[] {
  return [...registry.keys()]
}

export function resolveProvider(id: string | undefined): ProviderProfile {
  const wanted = id?.trim() || DEFAULT_PROVIDER
  const profile = registry.get(wanted)

  if (!profile) {
    throw new UnknownProvider(`ORRERY_PROVIDER="${wanted}" is not registered. Known providers: ${providerIds().join(", ")}`)
  }

  return profile
}

/**
 * Rejects an id this vendor retired, and one that names a provider.
 *
 * The slash check is the data-flow guard: a MoA list selects a *model* inside
 * the provider whose key was configured, so no list value can send the
 * conversation somewhere new. Accepting `openai/gpt-x` there would quietly
 * widen the blast radius of a field the `consult_panel` risk floor assumes
 * cannot leave the machine's configured destination.
 */
export function assertUsableModel(provider: ProviderProfile, model: string, source: string): void {
  if (model.includes("/")) {
    throw new Error(
      `${source}="${model}" looks like a provider selector. A provider is chosen once, with ORRERY_PROVIDER and its own key; MoA roles choose a model inside it.`,
    )
  }

  if (provider.retiredModels.includes(model)) {
    throw new Error(
      `${source}="${model}" was retired by ${provider.label}; use ${provider.defaultModel} or ${provider.defaultAggregator}`,
    )
  }
}
