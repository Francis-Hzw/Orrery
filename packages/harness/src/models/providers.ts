import { budgetFetch } from "../tasks/budget"
import { ChatAnthropic } from "@langchain/anthropic"
import { ChatDeepSeek } from "@langchain/deepseek"
import { withReasoningEcho } from "./reasoningEcho"
import { ChatOpenAI } from "@langchain/openai"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ProviderListResponse, ProviderProtocol, ProviderSummary } from "@orrery/shared"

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
 * The tool-calling answer for a vendor whose model ids the SDK has never heard
 * of - which is every one of them below `openaiCompatible`.
 *
 * `profileToolCalling` returns `null` for `glm-5.3` or `qwen4-max` because the
 * OpenAI client only publishes a table for OpenAI's own catalogue, and `null`
 * is refused at startup. That refusal is the right default for an anonymous
 * gateway; it is wrong for a vendor whose documentation states tool support for
 * the ids it ships, because then the app would refuse its own defaults.
 *
 * So the order is: **what the adapter measured wins**, then the vendor's
 * documented ids (prefix-matched, because these vendors add dated variants under
 * the same family name), then `null` - unknown stays unknown and stays refused,
 * with the one line that overrides it.
 *
 * The list is deliberately narrow. It contains only ids whose tool support was
 * read from that vendor's own documentation, not "everything starting with glm",
 * because a family name covering an unverified member would turn a documented
 * fact into a guess at the far end.
 */
export function declaredToolCalling(model: BaseChatModel, declared: readonly string[]): boolean | null {
  const measured = profileToolCalling(model)
  if (measured !== null) return measured

  const id = (model as { model?: string }).model ?? ""
  if (id.length === 0) return null

  return declared.some((prefix) => id.startsWith(prefix)) ? true : null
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
  /**
   * Which dialect to speak to `baseURL`, for the one profile that can speak two.
   *
   * Deliberately not derived from the address: `https://api.deepseek.com/v1` and
   * `https://api.deepseek.com/anthropic` are the same vendor at the same host,
   * and the difference between them is which request body the far end parses.
   * A guess from a host name would be wrong for exactly the gateways this
   * profile exists for, whose paths are whatever an operator named.
   */
  protocol?: ProviderProtocol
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
  /** Empty for a profile that cannot name one honestly - see `endpointRequired`. */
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
   * Id prefixes this vendor documents as supporting tool calling, used only
   * when the adapter itself has nothing to say. See `declaredToolCalling`.
   */
  toolCallingModels?: readonly string[]
  /**
   * The variable holding the wire dialect, for the one profile that speaks more
   * than one. Optional because a vendor's dialect is otherwise a fact about it -
   * Moonshot serves OpenAI chat-completions and nothing else - while `custom`
   * is a *shape*, and its dialect belongs to whatever the operator pointed it at.
   */
  protocolEnv?: string
  /** Dialects `protocolEnv` accepts; the first is used when the variable is unset. */
  protocols?: readonly ProviderProtocol[]
  /**
   * No compiled-in endpoint and no default model, so blank fields are not
   * "unchanged" - they are an address the harness will refuse at startup, by
   * variable name. Kept as data rather than a special case in the form, because
   * the form otherwise promises 留空不修改 for a field the app cannot start without.
   */
  endpointRequired?: boolean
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
      // `fetch` is wrapped, not replaced with a new transport: DeepSeek's thinking mode
      // refuses any replayed assistant answer that does not carry `reasoning_content` back,
      // and langchain-openai's serialiser drops that field on both code paths - the
      // transport is the only place left where the payload can still be corrected.
      // Measured in `scripts/probe-p400-capture.mts`; see `reasoningEcho.ts` for what was
      // ruled out. Not installed for `openai`/`custom`: no evidence those endpoints ask for
      // it, and an unmeasured field on someone else's API is a silent behaviour change.
      configuration: {
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        fetch: withReasoningEcho(budgetFetch()),
      },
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
      configuration: { ...(config.baseURL ? { baseURL: config.baseURL } : {}), fetch: budgetFetch() },
      ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      streaming: true,
    })
  },
}

/**
 * An endpoint that is not in this registry, reachable in either of the two
 * dialects the industry converged on.
 *
 * Nothing about it can be defaulted, and that is the design rather than a gap.
 * `defaultModel` is empty because we cannot know a gateway's catalogue, and the
 * panel stays off for the same reason `openaiCompatible` has no seats: a model
 * that is not there does not fail at startup, it fails the first time the lead
 * asks for a second opinion. (`defaultAggregator` is also empty, and unreachable
 * - `readMoaLineup` returns on the empty reference list before reading it.)
 *
 * The credential is named in the `ORRERY_` namespace rather than after a vendor,
 * because there is no vendor to name. That is safe here only because the child
 * environment is an explicit allowlist of system variables (`tools/shell.ts`),
 * not an `ORRERY_*` prefix: a prefix rule would hand this key to every `git` the
 * agent runs.
 */
const custom: ProviderProfile = {
  id: "custom",
  label: "自定义 endpoint",
  keyEnv: "ORRERY_CUSTOM_API_KEY",
  baseUrlEnv: "ORRERY_CUSTOM_BASE_URL",
  protocolEnv: "ORRERY_CUSTOM_PROTOCOL",
  protocols: ["openai", "anthropic"],
  endpointRequired: true,
  defaultModel: "",
  defaultReferences: [],
  defaultAggregator: "",
  retiredModels: [],

  // The adapter's own table, same as the two generic profiles: an id nobody has
  // heard of reports `null` and is refused by name, with the override line.
  capabilities: (model) => ({ toolCalling: profileToolCalling(model) }),

  build(config) {
    if (config.protocol === "anthropic") {
      /*
       * `anthropicApiUrl` is a *base*: the SDK appends `/v1/messages` to it.
       * Measured, not remembered - `https://api.moonshot.cn/v1` was asked for
       * `https://api.moonshot.cn/v1/v1/messages` and got `url.not_found`, while
       * `https://api.deepseek.com/anthropic` answered with an Anthropic-shaped
       * 401. So the address an operator pastes here is the vendor's Anthropic
       * prefix, `/v1` and all, and `readModelConfig` refuses the one shape that
       * provably cannot work.
       */
      return new ChatAnthropic({
        model: config.model,
        apiKey: config.apiKey,
        ...(config.baseURL ? { anthropicApiUrl: config.baseURL } : {}),
        ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
        /*
         * Two layers, and both need naming: this adapter has no top-level
         * `timeout`, so the per-request ceiling goes through the SDK client
         * (`clientOptions.timeout`), while the retry budget around it is the
         * base model's own `maxRetries` - measured, because leaving that one out
         * keeps LangChain's default of 6 and turns one unreachable address into
         * nine attempts. `ChatOpenAI` takes both as plain fields; the numbers
         * here are the same numbers that get there.
         */
        maxRetries: config.maxRetries,
        clientOptions: { timeout: config.timeoutMs, maxRetries: config.maxRetries, fetch: budgetFetch() },
        streaming: true,
      })
    }

    return new ChatOpenAI({
      model: config.model,
      apiKey: config.apiKey,
      configuration: { ...(config.baseURL ? { baseURL: config.baseURL } : {}), fetch: budgetFetch() },
      ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      streaming: true,
    })
  },
}

/**
 * The shape shared by every vendor that speaks the OpenAI chat-completions
 * protocol from its own fixed endpoint - which is all of the Chinese ones.
 *
 * A factory rather than six copies because the only difference between them is
 * data: the credential's variable, the endpoint, the catalogue, and which ids
 * are documented to take tools. `build` is the same eleven lines each time, and
 * four copies of a constructor is four places to forget a `timeout`.
 *
 * The endpoint is a **default, not a constant**: `baseUrlEnv` lets an operator
 * point a vendor at its other region (MiniMax has two documented hosts, Ark has
 * a workspace-scoped form). The rule that keeps `consult_panel` at `read` risk
 * still holds - the address is read once at startup from the environment the
 * shell was given, never from a tool argument or a MoA list.
 */
interface OpenAiVendor {
  id: string
  label: string
  keyEnv: string
  baseUrlEnv: string
  defaultBaseUrl: string
  defaultModel: string
  defaultReferences: string[]
  defaultAggregator: string
  toolCallingModels: readonly string[]
  retiredModels: string[]
}

function openAiVendor(vendor: OpenAiVendor): ProviderProfile {
  return {
    ...vendor,
    capabilities: (model) => ({ toolCalling: declaredToolCalling(model, vendor.toolCallingModels) }),
    build(config) {
      return new ChatOpenAI({
        model: config.model,
        apiKey: config.apiKey,
        configuration: { ...(config.baseURL ? { baseURL: config.baseURL } : {}), fetch: budgetFetch() },
        ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
        timeout: config.timeoutMs,
        maxRetries: config.maxRetries,
        streaming: true,
      })
    },
  }
}

/*
 * Every value below was read from the vendor's own documentation and re-checked
 * against the page it came from, and every `defaultBaseUrl` answers from a live
 * service when probed with an invalid key - a real endpoint returns its own
 * authentication error, a typo returns DNS failure or a generic 404. Run
 * `node scripts/probe-endpoints.mjs` to re-check all of them at once; it uses
 * Node's TLS on purpose, because Git Bash's schannel curl fails the handshake
 * to at least one of these hosts that the app reaches without trouble.
 *
 * Model catalogues move every few months. When you edit one, re-run the probe
 * and re-read the vendor doc URL recorded above it - do not trust this comment.
 */

/** https://platform.kimi.com/docs/api/overview.md + /docs/models.md */
const moonshot = openAiVendor({
  id: "moonshot",
  label: "Moonshot (Kimi)",
  keyEnv: "MOONSHOT_API_KEY",
  baseUrlEnv: "MOONSHOT_BASE_URL",
  defaultBaseUrl: "https://api.moonshot.cn/v1",
  defaultModel: "kimi-k3.1-pro",
  // The catalogue is three models deep, and the cheap tier is gone: the
  // `moonshot-v1-*` and `kimi-k2-*` families are listed as 已下线 and the K2.7
  // code models stop serving new accounts in 2026-12. `highspeed` is a faster
  // route to the same flagship, not a cheaper one.
  defaultReferences: ["kimi-k3", "kimi-k3.1-pro-highspeed"],
  defaultAggregator: "kimi-k3.1-pro",
  toolCallingModels: ["kimi-k3"],
  retiredModels: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "kimi-k2.6", "kimi-latest"],
})

/** https://docs.z.ai/api-reference/introduction.md + /guides/overview/overview.md */
const zai = openAiVendor({
  id: "zai",
  label: "智谱 Z.ai (GLM)",
  keyEnv: "ZAI_API_KEY",
  baseUrlEnv: "ZAI_BASE_URL",
  // Z.ai's own docs give this as the general endpoint; open.bigmodel.cn is the
  // older host and still appears in third-party examples, which is exactly the
  // kind of near-miss worth naming the source for.
  defaultBaseUrl: "https://api.z.ai/api/paas/v4",
  defaultModel: "glm-5.3",
  defaultReferences: ["glm-5.3-flash", "glm-5.3-flashx"],
  defaultAggregator: "glm-5.3",
  // Only the 5.3 family is documented as supporting function calling in the
  // pages read here. Earlier GLMs very likely do, but "likely" is what the
  // `null` branch and ORRERY_MODEL_TOOL_CALLING exist for.
  toolCallingModels: ["glm-5.3"],
  retiredModels: [],
})

/** https://help.aliyun.com/zh/model-studio/text-generation-model + /en/model-studio/compatibility-of-openai-with-dashscope */
const dashscope = openAiVendor({
  id: "dashscope",
  label: "阿里云百炼 (Qwen)",
  keyEnv: "DASHSCOPE_API_KEY",
  baseUrlEnv: "DASHSCOPE_BASE_URL",
  // The compatibility page now documents a workspace-scoped host
  // (`https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`)
  // and states that the original `dashscope.aliyuncs.com` domain still works.
  // The shared host is the one default that does not require the operator to
  // paste a workspace id into an endpoint; the env override covers the other.
  defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  defaultModel: "qwen3.7-plus",
  // 均衡之选 as the working default, 成本优先 as a reference, 效果优先 merging.
  // `qwen3-coder-flash` still supports tools but sits under 旧版模型, and the
  // Qwen-Coder page now recommends a general model over it - so it is not the
  // default here even though the name is tempting for a coding agent.
  defaultReferences: ["qwen3.8-flash", "qwen3-coder-flash"],
  defaultAggregator: "qwen4-max",
  toolCallingModels: ["qwen4-max", "qwen3.7-plus", "qwen3.8-flash", "qwen3-coder-flash"],
  retiredModels: [],
})

/** https://docs.volcengine.com/docs/ark/model-list + /docs/ark/function-calling */
const ark = openAiVendor({
  id: "ark",
  label: "火山方舟 (豆包)",
  keyEnv: "ARK_API_KEY",
  baseUrlEnv: "ARK_BASE_URL",
  defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
  // Ark names carry release dates (`doubao-seed-2-1-pro-260915`), so the ids
  // below age faster than the rest of this file. The 2-0 family is marked
  // 即将下线 but still serves, which is why it is NOT in `retiredModels`:
  // that list is a startup refusal, and refusing a working model would be
  // worse than the doc's own warning.
  defaultModel: "doubao-seed-evolving",
  defaultReferences: ["doubao-seed-2-1-lite-260915", "doubao-seed-2-1-turbo-260628"],
  defaultAggregator: "doubao-seed-2-1-pro-260915",
  toolCallingModels: ["doubao-seed-evolving", "doubao-seed-2-1"],
  retiredModels: [],
})

/** https://cloud.baidu.com/doc/qianfan-docs/s/7m95lyy43 (模型列表) + /s/Mm8r1mejk */
const qianfan = openAiVendor({
  id: "qianfan",
  label: "百度千帆 (ERNIE)",
  // Qianfan's docs never name an environment variable for the key - they put a
  // literal `api_key="your_APIKey"` in every example. This name is ours, chosen
  // to match the pattern the rest of the registry uses, and it is documented
  // here rather than implied.
  keyEnv: "QIANFAN_API_KEY",
  baseUrlEnv: "QIANFAN_BASE_URL",
  defaultBaseUrl: "https://qianfan.baidubce.com/v2",
  defaultModel: "ernie-5.1",
  defaultReferences: ["ernie-light-dt-1.0", "ernie-5.1"],
  defaultAggregator: "ernie-5.5-flash-preview",
  // Exactly the three ids the function-calling page lists under 支持模型范围.
  // `ernie-3.5-8k` and friends still appear in stale quickstarts but are absent
  // from the model list, so they are not claimed here.
  toolCallingModels: ["ernie-5.1", "ernie-5.5-flash-preview", "ernie-light-dt-1.0"],
  retiredModels: [],
})

/** https://platform.minimax.io/docs/faq/models.md + /docs/api-reference/text-openai-api */
const minimax = openAiVendor({
  id: "minimax",
  label: "MiniMax",
  keyEnv: "MINIMAX_API_KEY",
  baseUrlEnv: "MINIMAX_BASE_URL",
  /*
   * Two documented regions: `api.minimax.io/v1` (international) and
   * `api.minimax.cn/v1` (mainland). The mainland host is the default for a
   * Chinese-market app, and the key is region-bound, so switching host means
   * switching key - which is what MINIMAX_BASE_URL is for.
   *
   * Both are confirmed live (401 from MiniMax's own auth layer, ~280ms and
   * ~530ms). Getting that answer needed the right probe: Git Bash's curl is
   * built on Windows schannel and fails its TLS handshake to these hosts
   * (exit 35) while TCP 443 connects and Node - the stack `@langchain/openai`
   * actually runs on - reaches them fine. `node scripts/probe-endpoints.mjs`
   * is the version that does not lie.
   */
  defaultBaseUrl: "https://api.minimax.cn/v1",
  defaultModel: "MiniMax-M3.1-Flash",
  // The catalogue is two models wide - M2.x, M2.1 and M2 were all retired on
  // 2026-11-18 - so there is no cheap third seat. One reference plus the
  // aggregator is the honest panel, not an invented three.
  defaultReferences: ["MiniMax-M3"],
  defaultAggregator: "MiniMax-M3.1-Flash",
  toolCallingModels: ["MiniMax-M3"],
  // The seven ids under the retirement notice, copied from the page rather
  // than from the family name: `MiniMax-Text-01` is absent from both the
  // available and the retired tables, so it is not claimed here either way.
  retiredModels: [
    "MiniMax-M2",
    "MiniMax-M2.1",
    "MiniMax-M2.1-highspeed",
    "MiniMax-M2.5",
    "MiniMax-M2.5-highspeed",
    "MiniMax-M2.7",
    "MiniMax-M2.7-highspeed",
  ],
})

const registry = new Map<string, ProviderProfile>([
  [deepseek.id, deepseek],
  [openaiCompatible.id, openaiCompatible],
  [moonshot.id, moonshot],
  [zai.id, zai],
  [dashscope.id, dashscope],
  [ark.id, ark],
  [qianfan.id, qianfan],
  [minimax.id, minimax],
  // Last on purpose: this is the list the settings dropdown renders in order,
  // and "none of the above" belongs under the names a person is choosing between.
  [custom.id, custom],
])
const DEFAULT_PROVIDER = deepseek.id

/**
 * What the settings panel needs to offer a vendor, without the panel knowing
 * anything about vendors. `build` and `capabilities` stay out: a UI has no
 * business holding a constructor. The shape is shared because the frontend
 * reads it over HTTP and both ends must agree on the credential's variable name.
 */
export function providerSummaries(): ProviderSummary[] {
  return [...registry.values()].map(({ id, label, keyEnv, baseUrlEnv, defaultModel, protocolEnv, protocols, endpointRequired }) => ({
    id,
    label,
    keyEnv,
    baseUrlEnv: baseUrlEnv ?? null,
    defaultModel,
    protocolEnv: protocolEnv ?? null,
    protocols: [...(protocols ?? [])],
    endpointRequired: endpointRequired ?? false,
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

  /*
   * The dialect, reported rather than validated - the same contract as `active`
   * above, which shows an unregistered name instead of hiding it. A value that
   * matches nothing the profile accepts comes back as written, so the panel can
   * say what is wrong; refusing it is `readModelConfig`'s job.
   *
   * Lower-cased here and there, so the two ends cannot drift on what `Anthropic`
   * means.
   */
  const declared = provider?.protocolEnv ? env[provider.protocolEnv]?.trim().toLowerCase() : undefined
  const protocol =
    provider?.protocolEnv && provider.protocols && provider.protocols.length > 0
      ? (declared || provider.protocols[0])
      : null

  return {
    active,
    model: env.ORRERY_MODEL?.trim() || provider?.defaultModel || "",
    toolCallingDeclared: env.ORRERY_MODEL_TOOL_CALLING?.trim() === "1",
    protocol: protocol ?? null,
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
