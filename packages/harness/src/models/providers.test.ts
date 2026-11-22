import { describe, expect, it } from "vitest"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { ChatAnthropic } from "@langchain/anthropic"
import { ChatDeepSeek } from "@langchain/deepseek"
import { ChatOpenAI } from "@langchain/openai"
import {
  assertUsableModel,
  declaredToolCalling,
  providerIds,
  providerList,
  providerSummaries,
  registerProvider,
  resolveProvider,
  selectedProviderId,
  UnknownProvider,
  type ModelConfig,
  type ProviderProfile,
} from "./providers"
import {
  createAnswerModel,
  createChatModel,
  MissingProviderKey,
  ModelCannotDriveTools,
  ProviderNeedsConfiguration,
  readModelConfig,
  readMoaLineup,
} from "./registry"

/**
 * A second vendor, registered from a test.
 *
 * This is the whole claim of the registry: nothing below constructs a DeepSeek
 * class, reads a DeepSeek env name, or knows a DeepSeek model id. If adding a
 * provider still needed a change inside `registry.ts`, one of these tests would
 * have to be edited - and that is the failure mode this file exists to catch.
 */
function fakeProvider(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: `fake-${Math.random().toString(36).slice(2, 8)}`,
    label: "Fake",
    keyEnv: "FAKE_API_KEY",
    baseUrlEnv: "FAKE_BASE_URL",
    defaultBaseUrl: "https://fake.invalid/v1",
    defaultModel: "fake-small",
    defaultReferences: ["fake-small", "fake-big"],
    defaultAggregator: "fake-big",
    retiredModels: ["fake-obsolete"],
    capabilities: (model) => ({ toolCalling: (model as { tool?: boolean }).tool === true }),
    build: (config) => ({ fake: config.model, tool: true }) as unknown as BaseChatModel,
    ...overrides,
  }
}

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { provider: "deepseek", apiKey: "k", model: "m", timeoutMs: 1000, maxRetries: 0, ...overrides }
}

describe("provider registry", () => {
  it("selects a provider by name and reads its own credential", () => {
    const provider = fakeProvider()
    registerProvider(provider)

    const loaded = readModelConfig({ ORRERY_PROVIDER: provider.id, FAKE_API_KEY: "  secret  " })

    expect(loaded).toMatchObject({ provider: provider.id, apiKey: "secret", model: "fake-small" })
    // The default endpoint comes from the profile, and the override from its own
    // env name - not from DEEPSEEK_BASE_URL.
    expect(loaded.baseURL).toBe("https://fake.invalid/v1")

    const overridden = readModelConfig({
      ORRERY_PROVIDER: provider.id,
      FAKE_API_KEY: "s",
      FAKE_BASE_URL: "https://gateway.invalid/v1",
    })
    expect(overridden.baseURL).toBe("https://gateway.invalid/v1")
  })

  it("asks the selected provider for the key, and names it in the complaint", () => {
    const provider = fakeProvider()
    registerProvider(provider)

    // The deepseek key is present and must not satisfy a different vendor.
    expect(() => readModelConfig({ ORRERY_PROVIDER: provider.id, DEEPSEEK_API_KEY: "k" })).toThrow(MissingProviderKey)
    expect(() => readModelConfig({ ORRERY_PROVIDER: provider.id, DEEPSEEK_API_KEY: "k" })).toThrow(/FAKE_API_KEY/)
  })

  it("routes both factories through the provider's own build", () => {
    const provider = fakeProvider()
    registerProvider(provider)
    const built = createChatModel(config({ provider: provider.id }))

    expect(built).toEqual({ fake: "m", tool: true })
    expect(createAnswerModel(config({ provider: provider.id }))).toEqual({ fake: "m", tool: true })
  })

  it("keeps the tool-calling rule on the lead and off the panel, for any provider", () => {
    // A vendor whose adapter says nothing about tools. The lead refuses rather
    // than producing prose about files it never opened; a reference seat is still
    // usable, so the panel takes it.
    const mute = fakeProvider({ capabilities: () => ({ toolCalling: false }) })
    registerProvider(mute)

    expect(() => createChatModel(config({ provider: mute.id }))).toThrow(/does not advertise tool calling/)
    expect(() => createAnswerModel(config({ provider: mute.id }))).not.toThrow()
  })

  it("treats retired ids as a fact about one vendor, not about the world", () => {
    const other = fakeProvider({ retiredModels: [] })
    registerProvider(other)

    expect(() =>
      readModelConfig({ ORRERY_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "k", ORRERY_MODEL: "deepseek-chat" }),
    ).toThrow(/retired/)
    // The same string is a fine id for a vendor that never retired it. Proving
    // this is the check that a global table has not crept back in.
    expect(() => assertUsableModel(other, "deepseek-chat", "ORRERY_MODEL")).not.toThrow()
  })

  it("refuses a provider selector inside a model id", () => {
    const other = fakeProvider()
    registerProvider(other)

    // The data-flow guard. `consult_panel` is rated `read` because no list value
    // can point the panel at a new destination; accepting `openai/gpt-x` here
    // would make that rating a lie, so the slash is refused with the reason.
    expect(() => assertUsableModel(other, "openai/gpt-x", "ORRERY_MOA_REFERENCES")).toThrow(/ORRERY_PROVIDER/)
    expect(() =>
      readMoaLineup({
        ORRERY_PROVIDER: other.id,
        FAKE_API_KEY: "k",
        ORRERY_MOA_REFERENCES: "other-vendor/some-model",
      }),
    ).toThrow(/provider selector/)
  })

  it("takes the panel defaults from the provider, not from a DeepSeek list", () => {
    const other = fakeProvider()
    registerProvider(other)

    const lineup = readMoaLineup({ ORRERY_PROVIDER: other.id, FAKE_API_KEY: "k" })

    expect(lineup?.references.map((role) => role.profileId)).toEqual(["fake-small", "fake-big"])
    expect(lineup?.aggregator.profileId).toBe("fake-big")
    // Every role carries the provider whose key was configured - never another.
    expect(lineup?.references.every((role) => role.config.provider === other.id)).toBe(true)
    expect(lineup?.aggregator.config.provider).toBe(other.id)
  })

  it("lists what is registered when a name does not match", () => {
    expect(() => resolveProvider("no-such-vendor")).toThrow(UnknownProvider)
    // The list is the answer to a typo, so it has to be in the message.
    expect(() => resolveProvider("no-such-vendor")).toThrow(/deepseek/)
    expect(providerIds()).toContain("deepseek")
  })

  it("refuses to replace a provider that is already registered", () => {
    const provider = fakeProvider()
    registerProvider(provider)

    // Two profiles under one id would make `ORRERY_PROVIDER` mean whichever one
    // loaded last, which is the kind of bug no test notices and every run has.
    expect(() => registerProvider(fakeProvider({ id: provider.id }))).toThrow(/already registered/)
  })

  it("reports the requested provider name even when nothing registers it", () => {
    // The settings panel depends on this being a report rather than a verdict:
    // it has to be able to show "this vendor is not registered" instead of
    // falling back to the installed one and leaving the user guessing.
    expect(selectedProviderId({ ORRERY_PROVIDER: "  not-installed  " })).toBe("not-installed")
    expect(selectedProviderId({})).toBe("deepseek")
    expect(providerSummaries().every((entry) => /^[A-Z0-9_]+$/.test(entry.keyEnv))).toBe(true)
  })

  it("keeps DeepSeek the default when nothing selects a provider", () => {
    const loaded = readModelConfig({ DEEPSEEK_API_KEY: "k" })

    // The shipped behaviour, asserted from the other side of the refactor: an
    // operator who changes nothing gets exactly what they had before.
    expect(loaded.provider).toBe("deepseek")
    expect(loaded.model).toBe("deepseek-v4-flash")
    expect(loaded.baseURL).toBeUndefined()
  })
})

describe("the shipped OpenAI-compatible provider", () => {
  const base = { ORRERY_PROVIDER: "openai", OPENAI_API_KEY: "test-key" }

  it("is registered under its own key and endpoint names", () => {
    const summary = providerSummaries().find((entry) => entry.id === "openai")

    expect(summary).toMatchObject({ keyEnv: "OPENAI_API_KEY", baseUrlEnv: "OPENAI_BASE_URL", defaultModel: "gpt-4.1-mini" })
    expect(readModelConfig({ ...base }).baseURL).toBe("https://api.openai.com/v1")
    expect(readModelConfig({ ...base, OPENAI_BASE_URL: "https://gateway.invalid/v1" }).baseURL).toBe(
      "https://gateway.invalid/v1",
    )
    // And not under DeepSeek's variable, even when that one is set.
    expect(readModelConfig({ ...base, DEEPSEEK_API_KEY: "other" }).provider).toBe("openai")
  })

  it("refuses a model nobody has a profile for, by name and with the way out", () => {
    // This is the normal case for a gateway: the id is real, the SDK has simply
    // never heard of it. Treating that as "cannot call tools" would reject every
    // gateway; treating it as "can" would be a silent, tool-less agent.
    // A distinct error class, because "the harness failed to start" would send
    // someone reading a log for a configuration choice they can make.
    expect(() => createChatModel(readModelConfig({ ...base, ORRERY_MODEL: "qwen3-coder" }))).toThrow(
      ModelCannotDriveTools,
    )
    expect(() => createChatModel(readModelConfig({ ...base, ORRERY_MODEL: "qwen3-coder" }))).toThrow(
      /ORRERY_MODEL_TOOL_CALLING=1/,
    )
    expect(() => createAnswerModel(readModelConfig({ ...base, ORRERY_MODEL: "qwen3-coder" }))).not.toThrow()
  })

  it("takes the override for unknown, but never talks a known false into being a lead", () => {
    const unknown = readModelConfig({ ...base, ORRERY_MODEL: "qwen3-coder" })
    expect(createChatModel(unknown, { ORRERY_MODEL_TOOL_CALLING: "1" })).toBeDefined()

    // gpt-3.5-turbo is the case the override must not survive: the adapter does
    // publish for it, and says no.
    const knownCant = readModelConfig({ ...base, ORRERY_MODEL: "gpt-3.5-turbo" })
    expect(() => createChatModel(knownCant, { ORRERY_MODEL_TOOL_CALLING: "1" })).toThrow(
      /does not advertise tool calling/,
    )
  })

  it("has no default panel, and a named one when the operator supplies seats", () => {
    // An empty catalogue means "we do not know what this gateway hosts", and a
    // reference model that is not there fails mid-request. Dropping the tool is
    // the honest reading; guessing gpt-4.1 as a panellist is not.
    expect(readMoaLineup(base)).toBeUndefined()

    const named = readMoaLineup({ ...base, ORRERY_MOA_REFERENCES: "qwen3-coder,gpt-4.1-mini" })
    expect(named?.references.map((role) => role.profileId)).toEqual(["qwen3-coder", "gpt-4.1-mini"])
    expect(named?.references.every((role) => role.config.provider === "openai")).toBe(true)
  })

  it("does not inherit DeepSeek's retired list", () => {
    // `deepseek-chat` is a legal id for a gateway that happens to host it. A
    // global table would reject it here, which is the mistake the registry
    // exists to remove.
    expect(() => readModelConfig({ ...base, ORRERY_MODEL: "deepseek-chat" })).not.toThrow()
  })
})

describe("the domestic vendors", () => {
  const vendors = ["moonshot", "zai", "dashscope", "ark", "qianfan", "minimax"] as const

  it("register every one, with a credential name of its own", () => {
    const ids = providerIds()
    for (const id of vendors) expect(ids).toContain(id)

    // Two vendors sharing a variable would share a key silently, and one of
    // them would answer with the other's credential. Scoped to the real
    // catalogue: earlier tests in this file register several fake vendors that
    // all share FAKE_API_KEY on purpose, and counting them would have made this
    // assertion fail on the test harness rather than on the code.
    const registered = [...vendors, "deepseek", "openai"]
    const summaries = providerSummaries().filter((entry) => registered.includes(entry.id))
    const keys = summaries.map((entry) => entry.keyEnv)
    expect(new Set(keys).size).toBe(registered.length)
    expect(summaries).toHaveLength(registered.length)

    // The panel writes the endpoint into this name; a missing one means the
    // field has nowhere to go and the vendor looks unconfigurable.
    for (const id of vendors) {
      const entry = summaries.find((candidate) => candidate.id === id)
      expect(entry?.baseUrlEnv).toEqual(expect.any(String))
      expect(entry?.defaultModel).toEqual(expect.any(String))
    }
  })

  /*
   * The one test that decides whether picking this vendor in the panel gives a
   * working app or a startup refusal. `capabilities` is asked of the built
   * instance, so this exercises the whole chain - build, the adapter's own
   * profile lookup coming back empty for a vendor the SDK does not know, and
   * the documented-prefix fallback - rather than checking a list against itself.
   *
   * A dummy key is safe here: constructing a client performs no request.
   */
  it("starts on its own defaults, including every panel seat", () => {
    for (const id of vendors) {
      const provider = resolveProvider(id)

      for (const model of [provider.defaultModel, provider.defaultAggregator, ...provider.defaultReferences]) {
        const built = provider.build(config({ provider: id, model }))
        expect(provider.capabilities(built).toolCalling).toBe(true)
      }
    }
  })

  it("refuses an unverified id as lead, and still allows it as a panel seat", () => {
    // The asymmetry is the design, not an oversight, and it is what makes a
    // narrow `toolCallingModels` list safe to ship: a vendor whose documentation
    // nobody read cannot become the agent that drives tools, but it can still
    // sit in the panel, where a model only ever answers text.
    const provider = resolveProvider("zai")
    const built = provider.build(config({ provider: "zai", model: "glm-4.5-air" }))

    expect(provider.capabilities(built).toolCalling).toBeNull()
    expect(() => createChatModel(config({ provider: "zai", model: "glm-4.5-air" }))).toThrow(ModelCannotDriveTools)

    const lineup = readMoaLineup({ ORRERY_PROVIDER: "zai", ZAI_API_KEY: "k", ORRERY_MOA_REFERENCES: "glm-4.5-air" })
    expect(lineup?.references.map((role) => role.config.model)).toEqual(["glm-4.5-air"])
  })

  it("lets the adapter's own answer win over the declared list", () => {
    // `gpt-4.1-mini` is in no `toolCallingModels` array; the OpenAI client
    // publishes a profile for it. If the declared table ever overrode a
    // measured answer, a vendor could talk its way into a capability its
    // endpoint does not have.
    const provider = resolveProvider("openai")
    const built = provider.build(config({ provider: "openai", model: "gpt-4.1-mini" }))

    expect(provider.capabilities(built).toolCalling).toBe(true)
  })

  /*
   * The ordering rule stated directly, because the test above cannot reach it:
   * `openaiCompatible` has no declared list at all, so swapping the two branches
   * would leave it passing while the domestic vendors changed behaviour.
   */
  it("reads the adapter first and the vendor list second", () => {
    // Measured "cannot" stays "cannot" even when the vendor's documentation
    // table covers the id - a list must not upgrade what the client reports.
    const refuses = { model: "glm-5.3", profile: { toolCalling: false } } as unknown as BaseChatModel
    expect(declaredToolCalling(refuses, ["glm-5.3"])).toBe(false)

    // Measured "can" stays "can" the same way.
    const agrees = { model: "glm-5.3", profile: { toolCalling: true } } as unknown as BaseChatModel
    expect(declaredToolCalling(agrees, ["qwen"])).toBe(true)

    // Nothing published, id documented: the list answers.
    const silent = { model: "glm-5.3", profile: {} } as unknown as BaseChatModel
    expect(declaredToolCalling(silent, ["glm-5.3"])).toBe(true)

    // Nothing published, id not documented: null, which is a refusal by name -
    // not a guess, and not a silent "can".
    expect(declaredToolCalling({ model: "glm-4.5-air" } as unknown as BaseChatModel, ["glm-5.3"])).toBeNull()
  })

  it("rejects the ids their vendors retired", () => {
    // Not a style preference: these still resolve in the SDK's tables, so they
    // construct happily and fail mid-request.
    expect(() => assertUsableModel(resolveProvider("minimax"), "MiniMax-M2.5", "ORRERY_MODEL")).toThrow(/retired/)
    expect(() => assertUsableModel(resolveProvider("moonshot"), "moonshot-v1-8k", "ORRERY_MODEL")).toThrow(/retired/)
  })

  it("keeps a region-bound vendor reachable on its other host", () => {
    const provider = resolveProvider("minimax")

    expect(readModelConfig({ ORRERY_PROVIDER: "minimax", MINIMAX_API_KEY: "k", MINIMAX_BASE_URL: "https://api.minimax.io/v1" })).toMatchObject({
      baseURL: "https://api.minimax.io/v1",
    })
    expect(readModelConfig({ ORRERY_PROVIDER: "minimax", MINIMAX_API_KEY: "k" }).baseURL).toBe(provider.defaultBaseUrl)
  })
})

/**
 * The provider with no facts of its own.
 *
 * Every assertion here is the negative of a default: what this file keeps
 * listing is the thing the SDKs would happily substitute. A gateway address that
 * is not there does not fail loudly - `ChatOpenAI` picks api.openai.com and its
 * own model catalogue, so the conversation leaves for a vendor nobody chose and
 * comes back as an authentication error blamed on the key.
 */
describe("the custom endpoint provider", () => {
  const CUSTOM = { ORRERY_PROVIDER: "custom", ORRERY_CUSTOM_API_KEY: "k" }

  it("names its own credential, endpoint and dialect variables", () => {
    const provider = resolveProvider("custom")

    expect(provider.keyEnv).toBe("ORRERY_CUSTOM_API_KEY")
    expect(provider.baseUrlEnv).toBe("ORRERY_CUSTOM_BASE_URL")
    expect(provider.protocolEnv).toBe("ORRERY_CUSTOM_PROTOCOL")
    expect(provider.protocols).toEqual(["openai", "anthropic"])
    expect(provider.endpointRequired).toBe(true)

    // The two empties are the design, not a gap: no default model to fall back
    // on, and no panel of invented seats.
    expect(provider.defaultModel).toBe("")
    expect(provider.defaultReferences).toEqual([])
  })

  it("asks for its own key, not a vendor's", () => {
    expect(() => readModelConfig({ ORRERY_PROVIDER: "custom", DEEPSEEK_API_KEY: "k" })).toThrow(MissingProviderKey)
    expect(() => readModelConfig({ ORRERY_PROVIDER: "custom", DEEPSEEK_API_KEY: "k" })).toThrow(
      /ORRERY_CUSTOM_API_KEY/,
    )
  })

  it("refuses a missing endpoint by variable name instead of using api.openai.com", () => {
    expect(() => readModelConfig(CUSTOM)).toThrow(ProviderNeedsConfiguration)
    expect(() => readModelConfig(CUSTOM)).toThrow(/ORRERY_CUSTOM_BASE_URL/)
    expect(() => readModelConfig({ ...CUSTOM, ORRERY_MODEL: "m" })).toThrow(/ORRERY_CUSTOM_BASE_URL/)
  })

  it("refuses an empty model id instead of letting the SDK pick one", () => {
    expect(() => readModelConfig({ ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1" })).toThrow(
      ProviderNeedsConfiguration,
    )
    expect(() => readModelConfig({ ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1" })).toThrow(/ORRERY_MODEL/)
  })

  it("speaks OpenAI unless told otherwise, and Anthropic when told", () => {
    const openai = createAnswerModel(
      readModelConfig({ ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1", ORRERY_MODEL: "some-model" }),
    )
    const anthropic = createAnswerModel(
      readModelConfig({
        ...CUSTOM,
        ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/anthropic",
        ORRERY_CUSTOM_PROTOCOL: "anthropic",
        ORRERY_MODEL: "some-model",
      }),
    )

    expect(openai).toBeInstanceOf(ChatOpenAI)
    expect(anthropic).toBeInstanceOf(ChatAnthropic)
    expect((anthropic as { model?: string }).model).toBe("some-model")
  })

  it("gives the Anthropic path the same timeout and retry budget the OpenAI path has", () => {
    /*
     * Asserted against the fields the adapters actually keep, measured rather
     * than remembered: `clientOptions.timeout` is where a per-request ceiling
     * lives on this adapter (there is no top-level `timeout`), and `caller.maxRetries`
     * is where the retry budget around it lands - left at its default of 6, one
     * unreachable address becomes nine attempts and the UI spins with no error,
     * which is the failure `ORRERY_MODEL_TIMEOUT_MS` was introduced to stop.
     */
    const anthropic = createAnswerModel(
      readModelConfig({
        ...CUSTOM,
        ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/anthropic",
        ORRERY_CUSTOM_PROTOCOL: "anthropic",
        ORRERY_MODEL: "m",
        ORRERY_MODEL_TIMEOUT_MS: "4000",
        ORRERY_MODEL_MAX_RETRIES: "1",
      }),
    ) as unknown as { apiUrl?: string; clientOptions?: Record<string, unknown>; caller?: { maxRetries?: number } }

    expect(anthropic.apiUrl).toBe("https://gw.invalid/anthropic")
    expect(anthropic.clientOptions?.timeout).toBe(4_000)
    expect(anthropic.caller?.maxRetries).toBe(1)
  })

  it("refuses a /v1 base under Anthropic, and accepts it under OpenAI", () => {
    // Measured, not superstitious: the client appends /v1/messages to the base,
    // so a base ending in /v1 asks for /v1/v1/messages and a live service
    // answers 404. The asymmetry is the assertion - the same string is correct
    // on the other dialect, so this cannot be a general rule about addresses.
    const env = { ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1", ORRERY_MODEL: "m" }

    expect(() => readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "anthropic" })).toThrow(/ends in \/v1/)
    expect(() => readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "anthropic" })).toThrow(
      ProviderNeedsConfiguration,
    )
    expect(readModelConfig(env).baseURL).toBe("https://gw.invalid/v1")
    expect(readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "openai" }).protocol).toBe("openai")
  })

  it("folds the case of a dialect, but refuses one it does not speak", () => {
    const env = { ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/a", ORRERY_MODEL: "m" }

    expect(readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "Anthropic" }).protocol).toBe("anthropic")
    expect(() => readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "gruick" })).toThrow(/ORRERY_CUSTOM_PROTOCOL/)
    expect(() => readModelConfig({ ...env, ORRERY_CUSTOM_PROTOCOL: "gruick" })).toThrow(/openai, anthropic/)
  })

  it("leaves every other provider alone when the dialect variable is set", () => {
    // The variable is the custom profile's, so a leftover value must not be able
    // to put an Anthropic client behind a DeepSeek key.
    expect(readModelConfig({ DEEPSEEK_API_KEY: "k", ORRERY_CUSTOM_PROTOCOL: "anthropic" }).protocol).toBeUndefined()
    expect(createChatModel(readModelConfig({ DEEPSEEK_API_KEY: "test-key", ORRERY_CUSTOM_PROTOCOL: "anthropic" }))).toBeInstanceOf(ChatDeepSeek)
  })

  it("has no panel of its own, and refuses seats without a merger", () => {
    const env = { ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1", ORRERY_MODEL: "m" }

    expect(readMoaLineup(env)).toBeUndefined()

    // Named seats and no aggregator is not "no panel": the empty default would
    // become whatever model the SDK falls back to, and that model is the one
    // deciding how the answers get merged.
    expect(() => readMoaLineup({ ...env, ORRERY_MOA_REFERENCES: "seat-a,seat-b" })).toThrow(
      ProviderNeedsConfiguration,
    )
    expect(() => readMoaLineup({ ...env, ORRERY_MOA_REFERENCES: "seat-a,seat-b" })).toThrow(/ORRERY_MOA_AGGREGATOR/)

    const lineup = readMoaLineup({ ...env, ORRERY_MOA_REFERENCES: "seat-a,seat-b", ORRERY_MOA_AGGREGATOR: "merger" })
    expect(lineup?.aggregator.profileId).toBe("merger")
    // The seats keep the dialect, or a gateway panel would ask an Anthropic
    // endpoint to speak OpenAI as soon as it had more than one seat.
    expect(lineup?.references[0]?.config.protocol).toBe("openai")
  })

  it("reports the dialect it was given, including one that names nothing", () => {
    const env = { ...CUSTOM, ORRERY_CUSTOM_BASE_URL: "https://gw.invalid/v1", ORRERY_MODEL: "m" }

    expect(providerList(env).protocol).toBe("openai")
    expect(providerList({ ...env, ORRERY_CUSTOM_PROTOCOL: "ANTHROPIC" }).protocol).toBe("anthropic")
    expect(providerList({ ...env, ORRERY_CUSTOM_PROTOCOL: "gruick" }).protocol).toBe("gruick")
    expect(providerList({ DEEPSEEK_API_KEY: "k" }).protocol).toBeNull()
  })

  it("tells the settings panel which fields have no default", () => {
    const summaries = providerSummaries()
    const entry = summaries.find((provider) => provider.id === "custom")
    const moonshot = summaries.find((provider) => provider.id === "moonshot")

    expect(entry).toMatchObject({
      protocolEnv: "ORRERY_CUSTOM_PROTOCOL",
      protocols: ["openai", "anthropic"],
      endpointRequired: true,
      defaultModel: "",
    })
    // A vendor that speaks one dialect and ships a default model says so, or the
    // form would demand fields that do not exist.
    expect(moonshot).toMatchObject({ protocolEnv: null, protocols: [], endpointRequired: false })
  })
})
