import { createHash } from "node:crypto"
import type { BaseMessage } from "@langchain/core/messages"
import type { StructuredToolInterface } from "@langchain/core/tools"
import { toJsonSchema } from "@langchain/core/utils/json_schema"

/**
 * Token estimation.
 *
 * This is an estimate, deliberately: it decides *eligibility* (is this body big
 * enough to be worth a round trip to get back), and it is what the context panel
 * reports as an estimate. Provider usage is recorded separately: this heuristic
 * describes message text, not a provider tokenizer or a billed request.
 *
 * chars/4 badly undercounts CJK, which this project's own text is full of, so
 * CJK ranges are counted as one token each and everything else by length.
 */

const CJK = /[㐀-䶿一-鿿぀-ヿ가-힯豈-﫿]/g
const messageEstimates = new WeakMap<BaseMessage, { content: string; calls: string; tokens: number }>()

export function estimateTokens(text: string): number {
  let cjk = 0
  for (const match of text.matchAll(CJK)) {
    // matchAll yields one entry per character because the class has no
    // quantifier, so counting matches counts characters.
    cjk += match[0].length
  }

  const rest = text.length - cjk
  return cjk + Math.ceil(rest / 4)
}

/** Includes structured content and tool arguments, plus message framing. Still an estimate. */
export function estimateMessagesTokens(messages: readonly BaseMessage[]): number {
  return messages.reduce((total, message) => {
    const calls = (message as { tool_calls?: unknown }).tool_calls
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content)
    const serializedCalls = calls === undefined ? "" : JSON.stringify(calls)
    const cached = messageEstimates.get(message)
    if (cached?.content === content && cached.calls === serializedCalls) return total + cached.tokens
    const tokens = 8 + estimateTokens(content) + (calls === undefined ? 0 : estimateTokens(serializedCalls))
    messageEstimates.set(message, { content, calls: serializedCalls, tokens })
    return total + tokens
  }, 0)
}

export function estimateToolTokens(tools: readonly StructuredToolInterface[]): number {
  return estimateTokens(JSON.stringify(tools.map((tool) => ({
    name: tool.name, description: tool.description, parameters: toJsonSchema(tool.schema),
  }))))
}

/** A short, stable fingerprint so a re-read of unchanged content is recognisable. */
export function contentHash(text: string): string {
  // Not cryptographic - it only has to distinguish "same file content" from
  // "file changed since I last looked", which a truncated digest does fine.
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}
