import { describe, expect, it } from "vitest"
import { ChatDeepSeek } from "@langchain/deepseek"
import { createChatModel, MissingProviderKey, readModelConfig } from "./registry"

describe("readModelConfig", () => {
  it("refuses to invent a key", () => {
    expect(() => readModelConfig({})).toThrow(MissingProviderKey)
    expect(() => readModelConfig({ DEEPSEEK_API_KEY: "   " })).toThrow(MissingProviderKey)
  })

  it("names the settings file when the shell runs it, and .env when it does not", () => {
    // A packaged user has no repository and no .env.example. Sending them to
    // copy a file that does not exist turns a missing key into a search.
    expect(() => readModelConfig({ ORRERY_SERVED_BY_TAURI: "1" })).toThrow(/settings\.json/)
    expect(() => readModelConfig({})).toThrow(/\.env\.example/)
  })

  it("defaults to the model that advertises tool calling", () => {
    expect(readModelConfig({ DEEPSEEK_API_KEY: "k" }).model).toBe("deepseek-v4-flash")
  })

  it("rejects the model names DeepSeek retired, rather than failing at request time", () => {
    for (const retired of ["deepseek-chat", "deepseek-reasoner"]) {
      expect(() => readModelConfig({ DEEPSEEK_API_KEY: "k", ORRERY_MODEL: retired })).toThrow(
        /retired by DeepSeek/,
      )
    }
  })

  it("trims the key so a pasted value with whitespace still works", () => {
    expect(readModelConfig({ DEEPSEEK_API_KEY: "  sk-abc \n" }).apiKey).toBe("sk-abc")
  })

  it("passes a gateway base URL through only when one is set", () => {
    expect(readModelConfig({ DEEPSEEK_API_KEY: "k" }).baseURL).toBeUndefined()
    expect(readModelConfig({ DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://gw.local/v1" }).baseURL).toBe(
      "https://gw.local/v1",
    )
  })

  it("bounds the request so an unreachable provider fails instead of stalling", () => {
    const config = readModelConfig({ DEEPSEEK_API_KEY: "k" })
    expect(config.timeoutMs).toBe(30_000)
    expect(config.maxRetries).toBe(2)
  })

  it("ignores a tuning value it cannot parse rather than disabling the timeout", () => {
    for (const bad of ["abc", "0", "-5", ""]) {
      expect(readModelConfig({ DEEPSEEK_API_KEY: "k", ORRERY_MODEL_TIMEOUT_MS: bad }).timeoutMs).toBe(30_000)
    }
    expect(readModelConfig({ DEEPSEEK_API_KEY: "k", ORRERY_MODEL_TIMEOUT_MS: "5000" }).timeoutMs).toBe(5_000)
  })
})

describe("createChatModel", () => {
  it("builds a streaming chat model for the configured id", () => {
    const config = readModelConfig({ DEEPSEEK_API_KEY: "test-key" })
    // Cast, not a signature: the neutral return is the point of the registry, so
    // only a provider's own test may reach for a vendor class.
    const model = createChatModel(config) as ChatDeepSeek

    expect(config.provider).toBe("deepseek")
    expect(model).toBeInstanceOf(ChatDeepSeek)
    expect(model.model).toBe("deepseek-v4-flash")
  })

  it("checks the model can call tools before the first turn", () => {
    // Both current ids pass; the assertion that matters is that this does not
    // throw, because a model without tool calling would answer the user with
    // prose about files it never opened.
    expect(() => createChatModel(readModelConfig({ DEEPSEEK_API_KEY: "test-key" }))).not.toThrow()
  })
})
