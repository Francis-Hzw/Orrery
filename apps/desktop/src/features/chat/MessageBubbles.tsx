import { t, useLocale } from "../../lib/i18n"
import { CopilotChatAssistantMessage, CopilotChatToolCallsView, CopilotChatUserMessage } from "@copilotkit/react-core/v2"
import type { CopilotChatAssistantMessageProps, CopilotChatUserMessageProps } from "@copilotkit/react-core/v2"

export const UserBubble = function UserBubble({ message }: CopilotChatUserMessageProps) {
  useLocale()
  return <div className="conv-row conv-row-user" data-message-id={message.id}><div className="conv-bubble conv-bubble-user"><span className="message-author">{t("你")}</span><div>{messageText(message.content)}</div></div></div>
} as unknown as typeof CopilotChatUserMessage

export const AssistantBubble = function AssistantBubble({ message, messages }: CopilotChatAssistantMessageProps) {
  useLocale()
  const text = messageText(message.content)
  return <div className="conv-row conv-row-assistant" data-message-id={message.id}><div className="conv-bubble conv-bubble-assistant">
    <span className="message-author">Orrery</span>
    {text.length > 0 ? <CopilotChatAssistantMessage.MarkdownRenderer content={text} messageId={message.id} /> : null}
    {/* The replacement bubble must also mount tool calls, including replay. */}
    <CopilotChatToolCallsView message={message} messages={messages} />
  </div></div>
} as unknown as typeof CopilotChatAssistantMessage

export function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((part) => typeof part === "string" ? part : ((part as { text?: string })?.text ?? "")).join("")
  return ""
}
