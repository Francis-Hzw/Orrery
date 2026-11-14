import { useEffect, useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import type { ThreadSummary } from "@orrery/shared"
import { fetchThreads } from "../../lib/threads"
import type { BootInfo } from "../../lib/boot"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; threads: ThreadSummary[]; durable: boolean }

/**
 * The stored conversations, read straight from the checkpointer.
 *
 * Choosing one sets CopilotKit's active thread rather than loading a transcript:
 * the graph resumes from its own checkpoint, so the agent picks up with full
 * memory. Verified in the browser, including the uncomfortable half - after a
 * sidecar restart the pane comes up empty while the agent still remembers
 * everything, because CopilotKit's local runtime exposes no history read and its
 * in-process message store is gone. Within one process the transcript does
 * return, which is exactly the kind of difference that passes in dev and reads
 * as a bug in the packaged app.
 */
export function ThreadSidebar({ boot }: { boot: BootInfo }) {
  const chat = useCopilotChatConfiguration()
  const [state, setState] = useState<State>({ kind: "loading" })
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setState({ kind: "loading" })

    fetchThreads(boot, controller.signal).then(
      (list) => setState({ kind: "ready", threads: list.threads, durable: list.durable }),
      (reason: unknown) => {
        // An aborted fetch is the component going away, not a failure to report.
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, reload])

  return (
    <aside className="thread-panel">
      <div className="thread-panel-head">
        <span className="thread-panel-title">会话</span>
        <div className="thread-panel-actions">
          <button type="button" onClick={() => setReload((value) => value + 1)}>
            刷新
          </button>
          <button type="button" onClick={() => chat?.startNewThread()}>
            新建
          </button>
        </div>
      </div>

      {state.kind === "loading" && <p className="thread-note">正在读取本地会话…</p>}

      {state.kind === "error" && <p className="thread-error">{state.message}</p>}

      {state.kind === "ready" && !state.durable && (
        <p className="thread-error">
          检查点数据库没能打开，历史无法读取。当前对话仍可继续，但关掉进程就不会留下记录。
        </p>
      )}

      {state.kind === "ready" && state.threads.length === 0 && state.durable && (
        <p className="thread-note">还没有留下记录的会话。</p>
      )}

      {state.kind === "ready" && state.threads.length > 0 && (
        <ul className="thread-list">
          {state.threads.map((thread) => (
            <li key={thread.threadId}>
              <button
                type="button"
                className={thread.threadId === chat?.threadId ? "thread-row thread-row-active" : "thread-row"}
                // The switch is CopilotKit's own; this component never touches
                // the graph, so a thread can only be resumed the way a new run
                // would resume it - through the same checkpoint path as usual.
                onClick={() => chat?.setActiveThreadId(thread.threadId)}
                title={thread.threadId}
              >
                <span className="thread-row-title">{thread.title || "（无标题）"}</span>
                <span className="thread-row-meta">
                  {when(thread.updatedAt)} · {thread.messages} 条
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {state.kind === "ready" && state.threads.length > 0 && (
        <p className="thread-note">
          点开历史会话会从它的记忆继续。sidecar 重启后聊天窗不回显旧消息：CopilotKit
          的本地运行时没有历史读取接口，而图里的状态一直都在。
        </p>
      )}
    </aside>
  )
}

/** A clock for today, a date for anything older: a raw ISO stamp is unreadable here. */
function when(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""

  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })
}
