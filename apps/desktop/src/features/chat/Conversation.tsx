import { t, useLocale } from "../../lib/i18n"
import { CopilotChat } from "@copilotkit/react-core/v2"
import type { CopilotChatViewProps } from "@copilotkit/react-core/v2"
import { ReasoningHeader } from "./ReasoningHeader"
import { OrreryWelcome } from "./Welcome"
import { ChatComposer } from "./ChatComposer"
import { ComposerDraftProvider } from "./ComposerDraft"
import { AssistantBubble, messageText, UserBubble } from "./MessageBubbles"

/** Layout belongs here; CopilotKit continues to own streaming and replay. */
export function OrreryChatView(props: CopilotChatViewProps) {
  useLocale()
  const first = props.messages?.find((message) => message.role === "user" && messageText(message.content).trim().length > 0)
  const title = first ? messageText(first.content).replace(/\s+/g, " ").trim().slice(0, 60) : t("新任务")
  return (
    <ComposerDraftProvider>
      <div className="chat-area">
        <header className="chat-head">
          <div className="chat-heading"><span className="section-eyebrow">{t("任务对话")}</span><span className="chat-title" title={title}>{title}</span></div>
          <span className="chat-state"><span className={props.isRunning ? "dot dot-running" : "dot"} aria-hidden="true" /><span>{props.isRunning ? t("正在处理") : t("就绪")}</span></span>
        </header>
        <CopilotChat.View {...props} input={ChatComposer} welcomeScreen={{
          welcomeMessage: OrreryWelcome,
          children: ({ welcomeMessage, input, suggestionView }) => (
            <div className="welcome-screen">
              <div className="welcome-content">{welcomeMessage}{suggestionView}</div>
              <div className="welcome-input">{input}</div>
            </div>
          ),
        }}
          messageView={{ userMessage: UserBubble, assistantMessage: AssistantBubble, reasoningMessage: { header: ReasoningHeader }, className: "conv-view" }} />
      </div>
    </ComposerDraftProvider>
  )
}
