import { t, useLocale } from "../../lib/i18n"
import { useEffect, useRef } from "react"
import { ArrowUp, Square } from "lucide-react"
import type { CopilotChatInputProps } from "@copilotkit/react-core/v2"
import { useComposerDraft } from "./ComposerDraft"
import { useWorkspaceCommands } from "../shell/commands"

export function ChatComposer(props: CopilotChatInputProps) {
  useLocale()
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)
  const value = props.value ?? ""
  const running = props.isRunning ?? false
  const { draft, consumed } = useComposerDraft()
  const commands = useWorkspaceCommands()
  const setRunState = commands?.setRunState
  const workspaceBusy = commands?.workspaceBusy ?? false
  const stop = useRef(props.onStop)
  stop.current = props.onStop
  useEffect(() => { setRunState?.(running, () => stop.current?.()); return () => setRunState?.(false) }, [running, setRunState])
  useEffect(() => {
    if (!draft) return
    props.onChange?.(draft.text)
    ref.current?.focus()
    consumed()
  }, [draft, consumed, props.onChange])
  useEffect(() => {
    const node = ref.current
    if (!node) return
    node.style.height = "auto"
    node.style.height = Math.min(node.scrollHeight, 180) + "px"
  }, [value])
  const submit = () => {
    const text = value.trim()
    if (!running && !workspaceBusy && text.length > 0) props.onSubmitMessage?.(text)
  }
  return (
    <div className="composer-wrap">
      <div className="chat-composer">
        <textarea ref={ref} className="chat-input" rows={2} value={value} placeholder={t("描述你的任务，或提出一个问题…")}
          aria-label={t("发送消息")} aria-describedby="composer-shortcuts" spellCheck={false}
          onChange={(event) => props.onChange?.(event.target.value)}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
          onKeyDown={(event) => {
            // IME confirmation must never submit an unfinished Chinese message.
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
              event.preventDefault()
              submit()
            }
          }} />
        <div className="composer-toolbar"><span className="composer-context" id="composer-shortcuts">{running ? t("正在处理 · Ctrl+Shift+. 停止") : t("Enter 发送 · Shift+Enter 换行")}</span>
          {running ? <button type="button" className="chat-stop" aria-label={t("停止生成")} title={t("停止生成")} onClick={() => props.onStop?.()}><Square size={12} fill="currentColor" strokeWidth={0} /></button>
            : <button type="button" className="chat-send" aria-label={t("发送")} title={t("发送")} disabled={workspaceBusy || value.trim().length === 0} onClick={submit}><ArrowUp size={19} strokeWidth={2} /></button>}
        </div>
      </div>
    </div>
  )
}
