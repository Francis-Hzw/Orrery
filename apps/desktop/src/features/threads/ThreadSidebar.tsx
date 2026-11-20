import { useEffect, useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import type { ThreadSummary } from "@orrery/shared"
import { fetchThreads, deleteThread } from "../../lib/threads"
import { useRunNonce } from "../../lib/useRunNonce"
import { when } from "../../lib/format"
import { ContextStatsPanel } from "../context/ContextStatsPanel"
import { SettingsPanel } from "../settings/SettingsPanel"
import { CheckpointTimeline } from "./CheckpointTimeline"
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
  // Bumped when a run ends. A conversation's message count, its first checkpoint
  // and its place at the top of the list are all things the run changed, so a
  // list that only updates when asked shows a conversation that is not there.
  const runNonce = useRunNonce()
  const [state, setState] = useState<State>({ kind: "loading" })
  const [reload, setReload] = useState(0)
  // Which row is asking to be confirmed, and which delete is in flight. Kept as
  // thread ids rather than booleans: the list is open, and a delete that started
  // from a row the user has since scrolled past must still be attributable.
  const [confirming, setConfirming] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  // What the delete did beyond removing a row. Kept separate from `failure`:
  // stopping someone's running turn is a fact to read, not something that broke.
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // Only the first load puts the panel back through `loading`. A refresh that
    // did it every time would blank the list on every run - and unmount the row
    // that is asking whether to delete itself, which is exactly the coupling that
    // made an automatic refresh feel like it had to stay manual.
    setState((current) => (current.kind === "ready" ? current : { kind: "loading" }))

    fetchThreads(boot, controller.signal).then(
      (list) => setState({ kind: "ready", threads: list.threads, durable: list.durable }),
      (reason: unknown) => {
        // An aborted fetch is the component going away, not a failure to report.
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, reload, runNonce])

  /**
   * Deleting the conversation on screen also has to leave a blank one behind.
   * Without that, the active thread id outlives its checkpoints and the next
   * message quietly re-creates the conversation that was just asked to be gone -
   * which would look exactly like the delete having failed.
   */
  async function remove(threadId: string) {
    setPending(threadId)
    setFailure(null)
    setNotice(null)

    try {
      const result = await deleteThread(boot, threadId)

      // Owned by the click that opened it, not by the fetch: a refresh that
      // cleared this would close the question because something else happened.
      setConfirming(null)

      if (result.runsAborted > 0) {
        setNotice(
          result.runsUnsettled > 0
            ? `已请求停下 ${result.runsAborted} 个正在运行的 turn，但它没有在规定时间内确认退出，可能还会把这个会话写回列表。`
            : `同时停下了 ${result.runsAborted} 个正在运行的 turn。`,
        )
      }

      if (threadId === chat?.threadId) chat?.startNewThread()
      setReload((value) => value + 1)
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPending(null)
    }
  }

  return (
    <aside className="thread-panel">
      {/* Above the conversation list, not below it: on a fresh install this is
          the only part of the app that works, and a setup step at the bottom of
          a scrolling column is a setup step nobody finds. */}
      <SettingsPanel boot={boot} />

      <div className="thread-panel-head">
        <span className="thread-panel-title">会话</span>
        <div className="thread-panel-actions">
          <button
            type="button"
            onClick={() => {
              setNotice(null)
              setReload((value) => value + 1)
            }}
          >
            刷新
          </button>
          <button type="button" onClick={() => chat?.startNewThread()}>
            新建
          </button>
        </div>
      </div>

      {state.kind === "loading" && <p className="thread-note">正在读取本地会话…</p>}

      {state.kind === "error" && <p className="thread-error">{state.message}</p>}

      {failure && <p className="thread-error">删除失败：{failure}</p>}

      {notice && <p className="thread-notice">{notice}</p>}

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
              {/* A button cannot contain a button, so the row is a shell with the
                  open action and the delete action side by side. */}
              <div className="thread-row-shell">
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

                {confirming === thread.threadId ? (
                  <span className="thread-delete-confirm">
                    <button
                      type="button"
                      className="thread-delete-yes"
                      disabled={pending !== null}
                      onClick={() => void remove(thread.threadId)}
                    >
                      {pending === thread.threadId ? "删除中…" : "确认删除"}
                    </button>
                    <button type="button" disabled={pending !== null} onClick={() => setConfirming(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="thread-delete"
                    onClick={() => setConfirming(thread.threadId)}
                    title="删除这个会话"
                  >
                    删除
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {confirming !== null && (
        <p className="thread-note">
          删除会先停下这个会话正在运行的 turn，再清掉它的检查点与外置上下文里缓存的文件正文，关掉进程也找不回来。
        </p>
      )}

      {state.kind === "ready" && state.threads.length > 0 && (
        <p className="thread-note">
          点开历史会话会从它的记忆继续。sidecar 重启后聊天窗不回显旧消息：CopilotKit
          的本地运行时没有历史读取接口，而图里的状态一直都在。
        </p>
      )}
      {chat?.threadId !== undefined && (
        <ContextStatsPanel boot={boot} threadId={chat.threadId} runNonce={runNonce} />
      )}
      {chat?.threadId !== undefined && (
        <CheckpointTimeline boot={boot} threadId={chat.threadId} runNonce={runNonce} />
      )}
    </aside>
  )
}
