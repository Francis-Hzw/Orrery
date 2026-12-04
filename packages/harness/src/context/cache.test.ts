import { expect, it } from "vitest"
import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { estimateMessagesTokens } from "./tokens"

it("invalidates message estimates when text, blocks or tool arguments change", () => {
  const message = new HumanMessage("a")
  const before = estimateMessagesTokens([message])
  message.content = "中".repeat(100)
  expect(estimateMessagesTokens([message])).toBeGreaterThan(before)
  const blocks = new HumanMessage({ content: [{ type: "text", text: "x" }] })
  const short = estimateMessagesTokens([blocks])
  ;(blocks.content as { type: string; text: string }[])[0]!.text = "中".repeat(100)
  expect(estimateMessagesTokens([blocks])).toBeGreaterThan(short)
  const call = new AIMessage({ content: "", tool_calls: [{ id: "call", name: "shell", args: { command: "x" }, type: "tool_call" }] })
  const small = estimateMessagesTokens([call])
  call.tool_calls![0]!.args.command = "x".repeat(1000)
  expect(estimateMessagesTokens([call])).toBeGreaterThan(small)
})
