import { AIMessage, HumanMessage, SystemMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import type { ContextStore } from "./store"
import { contentHash, estimateMessagesTokens, estimateTokens } from "./tokens"
import { textContent } from "./offload"

export const DEFAULT_CONTEXT_WINDOW = 32_768
export const DEFAULT_RESPONSE_RESERVE = 8_192

export class ContextBudgetExceeded extends Error {
  constructor(public readonly estimated: number, public readonly available: number) {
    super("上下文整理后仍约 " + estimated + " token，超过可用输入预算 " + available +
      "。用户要求未截断，原始历史仍完整保存。请缩小输入或工具读取范围、开启新会话，或确认模型容量后调整 ORRERY_CONTEXT_WINDOW。")
    this.name = "ContextBudgetExceeded"
  }
}

/** Archive complete older user turns; never drop a user/system message or split a tool exchange. */
export function archiveOlderTurns(messages: BaseMessage[], store: ContextStore, options: {
  threadId: string; producer: string; available: number
}): BaseMessage[] {
  let lastHuman = -1
  messages.forEach((message, index) => { if (message instanceof HumanMessage) lastHuman = index })
  if (lastHuman < 0) return messages

  const retained: BaseMessage[] = []
  const markers: AIMessage[] = []
  let pending: BaseMessage[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    // Store message data, not graph objects. Recovery must never execute these calls.
    const body = JSON.stringify(pending.map((message) => ({
      role: message.getType(), content: message.content,
      ...("tool_calls" in message ? { tool_calls: message.tool_calls } : {}),
      ...("tool_call_id" in message ? { tool_call_id: message.tool_call_id } : {}),
    })))
    const answer = pending.filter((message) => message instanceof AIMessage)
      .map((message) => textContent(message.content)).filter(Boolean).at(-1) ?? "（工具执行过程，原文可取回）"
    const excerpt = answer.length <= 400 ? answer : answer.slice(0, 240) + "…" + answer.slice(-160)
    const { id } = store.upsert({
      threadId: options.threadId, producer: options.producer, kind: "agent-conclusion",
      title: "历史助手过程 " + options.producer, summary: excerpt, body,
      tool: "conversation_history", resourceKey: "history:" + options.producer + ":" + contentHash(body),
      contentHash: contentHash(body), tokensBody: estimateTokens(body),
    })
    const marker = new AIMessage("[历史存档 #" + id + "] 以下为旧回复摘录，可能不完整；当前状态以最近对话为准。\n" +
      excerpt + "\n需要细节时用 read_conclusion 取回，或 search_conclusions(tool=conversation_history) 查找。")
    retained.push(marker)
    markers.push(marker)
    pending = []
  }
  messages.forEach((message, index) => {
    if (index >= lastHuman || message instanceof HumanMessage || message instanceof SystemMessage) {
      flush()
      retained.push(message)
    } else pending.push(message)
  })
  flush()
  if (estimateMessagesTokens(retained) <= options.available) return retained

  // Many tiny turns can make the archive index itself too large. All bodies remain searchable.
  const markerSet = new Set<BaseMessage>(markers)
  const latest = markers.at(-1)
  const compact = retained.filter((message) => !markerSet.has(message))
  if (markers.length > 0) {
    const insert = compact.findLastIndex((message) => message instanceof HumanMessage)
    compact.splice(insert, 0, new AIMessage("旧助手过程已存档；用户要求在原文中保留。" +
      "使用 search_conclusions(tool=conversation_history) 搜索并按编号取回。\n" + (latest ? textContent(latest.content) : "")))
  }
  return compact
}
