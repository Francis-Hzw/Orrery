import { useEffect, useRef } from "react"
import { CopilotChat, CopilotChatAssistantMessage, CopilotChatToolCallsView, CopilotChatUserMessage } from "@copilotkit/react-core/v2"
import { Send, Square } from "lucide-react"
import type {
  CopilotChatAssistantMessageProps,
  CopilotChatInputProps,
  CopilotChatUserMessageProps,
  CopilotChatViewProps,
  Message,
} from "@copilotkit/react-core/v2"
import { ReasoningHeader } from "./ReasoningHeader"
import { OrreryWelcome } from "./Welcome"

/**
 * The conversation area from newchat_and_chat.html, landed on CopilotKit's
 * slots.
 *
 * `OrreryChatView` is the `chatView` slot: our header - what this thread is
 * about, and whether a run is live - above CopilotKit's transcript. The
 * transcript keeps CopilotKit's mechanics (streaming, tool calls, activity
 * rows, the reasoning fold), but each bubble is ours: the gold user pill on
 * the right and the inset assistant card on the left, as in the prototype.
 *
 * Assistant text stays markdown: the bubble renders through
 * CopilotChatAssistantMessage.MarkdownRenderer, so code blocks and lists keep
 * working while only the container is replaced.
 */

export function OrreryChatView(props: CopilotChatViewProps) {
  const title = titleFromMessages(props.messages)

  return (
    <div className="chat-area">
      <header className="chat-head">
        <span className="chat-title" title={title}>
          {title}
        </span>
        <span className="chat-state">
          <span className={`dot ${props.isRunning ? "dot-running" : ""}`} aria-hidden="true" />
          <span>{props.isRunning ? "运行中" : "空闲"}</span>
        </span>
      </header>

      {/*
        Two slots deep for the reasoning block: the message view takes a
        `reasoningMessage.header`, which is our ReasoningHeader - the block
        itself (open while thinking, folded when the answer arrives) stays
        CopilotKit's. See ReasoningHeader for why only the header is ours.
      */}
      <CopilotChat.View
        {...props}
        input={ChatComposer}
        welcomeScreen={{ welcomeMessage: OrreryWelcome }}
        messageView={{
          userMessage: UserBubble,
          assistantMessage: AssistantBubble,
          reasoningMessage: { header: ReasoningHeader },
          className: "conv-view",
        }}
      />
    </div>
  )
}

/** The user's turn: a gold pill on the right, plain text as it was typed. */
const UserBubble = function UserBubble({ message }: CopilotChatUserMessageProps) {
  return (
    <div className="conv-row conv-row-user" data-message-id={message.id}>
      <div className="conv-bubble conv-bubble-user">{contentText(message.content)}</div>
    </div>
  )
  // The slot type wants the default component's namespace statics; only the
  // render function is ever called for a replacement.
} as unknown as typeof CopilotChatUserMessage

/** The answer: an inset card on the left, markdown preserved, calls drawn inside it. */
const AssistantBubble = function AssistantBubble({ message, messages }: CopilotChatAssistantMessageProps) {
  const text = contentText(message.content)

  return (
    <div className="conv-row conv-row-assistant" data-message-id={message.id}>
      <div className="conv-bubble conv-bubble-assistant">
        {text.length > 0 ? (
          <CopilotChatAssistantMessage.MarkdownRenderer content={text} messageId={message.id} />
        ) : null}
        {/*
          CopilotKit's own tool-call view, mounted here because it is normally
          mounted by the assistant component this bubble replaces - leaving it
          out is what made a tool turn render as an empty card. What it draws
          per call is `toolRowRenderer`.
        */}
        <CopilotChatToolCallsView message={message} messages={messages} />
      </div>
    </div>
  )
} as unknown as typeof CopilotChatAssistantMessage

function ChatComposer(props: CopilotChatInputProps) {
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const value = props.value ?? ""
  const running = props.isRunning ?? false

  // Auto-grow with the content, capped like the prototype.
  useEffect(() => {
    const node = ref.current
    if (!node) return
    node.style.height = "auto"
    node.style.height = `${Math.min(node.scrollHeight, 144)}px`
  }, [value])

  function submit() {
    const text = value.trim()
    if (running || text.length === 0) return
    props.onSubmitMessage?.(text)
  }

  return (
    <div className="chat-composer">
      <textarea
        ref={ref}
        className="chat-input"
        rows={1}
        value={value}
        placeholder="发送消息"
        aria-label="发送消息"
        spellCheck={false}
        onChange={(event) => props.onChange?.(event.target.value)}
        onKeyDown={(event) => {
          // Enter sends; Shift+Enter is a newline, as the prototype spells out
          // by behaviour rather than by a hint line.
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {running ? (
        <button type="button" className="chat-stop" aria-label="停止" title="停止" onClick={() => props.onStop?.()}>
          <Square size={11} fill="currentColor" strokeWidth={0} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          className="chat-send"
          aria-label="发送"
          title="发送"
          disabled={value.trim().length === 0}
          onClick={submit}
        >
          <Send size={15} strokeWidth={2.2} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

/** The thread's first instruction, collapsed to one line for the header. */
function titleFromMessages(messages: Message[] | undefined): string {
  for (const message of messages ?? []) {
    if (message.role !== "user") continue
    const text = contentText(message.content)
    if (text.length === 0) continue
    const oneLine = text.replace(/\s+/g, " ").trim()
    return oneLine.length > 60 ? `${oneLine.slice(0, 59)}…` : oneLine
  }
  return "新任务"
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : ((part as { text?: string }).text ?? "")))
      .join("")
  }
  return ""
}
