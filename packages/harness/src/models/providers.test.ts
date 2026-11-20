import { describe, expect, it } from "vitest"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import {
  assertUsableModel,
  providerIds,
  providerSummaries,
  registerProvider,
  resolveProvider,
  selectedProviderId,
  UnknownProvider,
  type ModelConfig,
  type ProviderProfile,
} from "./providers"
import { createAnswerModel, createChatModel, MissingProviderKey, readModelConfig, readMoaLineup } from "./registry"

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
