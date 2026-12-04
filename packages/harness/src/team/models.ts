import process from "node:process"
import { readOffloadConfig } from "../config"
import { resolveContextPolicy } from "../context/policy"
import type { ExpertAgent } from "@orrery/shared"
import { createAnswerModel, createChatModel, readModelConfig, type ModelConfig } from "../models/registry"
import { WRITING_CAPABILITIES, type AgentCapability } from "@orrery/shared"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"

/**
 * Building the model an expert runs on.
 *
 * This goes through `readModelConfig` with the provider and model swapped, rather
 * than assembling a `ModelConfig` here, so an expert inherits every check the lead
 * already obeys from one implementation: a missing credential, a retired model id,
 * a `/`-containing selector, an Anthropic base ending in `/v1`. A second builder is
 * a second place to forget one of those - and forgetting the endpoint checks is
 * exactly how a team row would end up pointing the conversation somewhere nobody
 * agreed to.
 *
 * The provider slot is global per process, which means `custom` is a **single
 * endpoint**: two experts on two non-registry hosts cannot both be described. That
 * is not a missing feature to work around here - per-agent destinations are the
 * thing the delegation risk floor assumes cannot exist.
 */
export function expertModelConfig(expert: ExpertAgent, env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const ref = expert.model
  if (ref === null) throw new Error(`专家 ${expert.id} 没有指定模型`)

  const config = readModelConfig({ ...env, ORRERY_PROVIDER: ref.provider, ORRERY_MODEL: ref.model })
  const budget = resolveContextPolicy(readOffloadConfig(env), expert.id, config.provider + ":" + config.model)
  return { ...config, ...(budget.responseReserveTokens > 0 ? { maxTokens: budget.responseReserveTokens } : {}) }
}

/** True when granting these capabilities would let the expert change the machine. */
export function expertWrites(expert: Pick<ExpertAgent, "capabilities">): boolean {
  return expert.capabilities.some((capability: AgentCapability) => WRITING_CAPABILITIES.includes(capability))
}

/**
 * The expert's chat model.
 *
 * An expert with tools has to clear the same tool-calling gate as the lead - an
 * adapter that says "cannot drive tools" would silently answer in prose about
 * files it never opened. One without tools takes the plain path, because a reasoner
 * needs no capability claim to be useful as a second opinion.
 */
export function expertModel(expert: ExpertAgent, env: NodeJS.ProcessEnv = process.env): BaseChatModel {
  const config = expertModelConfig(expert, env)

  return expert.capabilities.length > 0 ? createChatModel(config, env) : createAnswerModel(config)
}
