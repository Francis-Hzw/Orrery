import { useEffect, useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import type { ThreadSummary } from "@orrery/shared"
import { deleteThread, fetchThreads } from "../../lib/threads"
import { when } from "../../lib/format"
import { Disclosure } from "../shell/Disclosure"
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
 * in-process message store is gone.
 *
 * Deleting is a two-step confirmation on the row itself, not a dialog: the
 * question stays next to the thing it is about, and 取消 is one click away at
 * the moment the click was made.
 */
export function ThreadList({ boot, runNonce }: { boot: BootInfo; runNonce: number }) {
  const chat = useCopilotChatConfiguration()
  const [state, setState] = useState<State>({ kind: "loading" })
  const [reload, setReload] = useState(0)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // Only the first load puts the list back through `loading`. A refresh that
    // did it every time would blank the column on every run - and unmount the
    // row that is asking whether to delete itself.
    setState((current) => (current.kind === "ready" ? current : { kind: "loading" }))

    fetchThreads(boot, controller.signal).then(
      (list) => setState({ kind: "ready", threads: list.threads, durable: list.durable }),
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, reload, runNonce])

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

  const threads = state.kind === "ready" ? state.threads : []

  return (
    <Disclosure
      title="会话"
      count={threads.length > 0 ? threads.length : null}
      onRefresh={() => setReload((value) => value + 1)}
      open
    >
      <div className="thread-list">
        {state.kind === "loading" ? <p className="empty">正在读取本地会话…</p> : null}
        {state.kind === "error" ? <p className="warn">{state.message}</p> : null}

        {state.kind === "ready" && !state.durable ? (
          <p className="warn">检查点数据库没能打开，历史无法读取。当前对话仍可继续，但关掉进程就不会留下记录。</p>
        ) : null}

        {state.kind === "ready" && state.threads.length === 0 && state.durable ? (
          <p className="empty">还没有留下记录的会话。</p>
        ) : null}

        {failure ? <p className="warn">删除失败：{failure}</p> : null}
        {notice ? <p className="note">{notice}</p> : null}

        {threads.map((thread) => (
          <div className="thread" key={thread.threadId}>
            {confirming === thread.threadId ? (
              <div className="thread-confirm">
                <span className="thread-confirm-text">删除这个会话？</span>
                <span className="note">会一并清掉它的检查点与外置上下文里缓存的文件正文，关掉进程也找不回来。</span>
                <div className="thread-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={pending !== null}
                    onClick={() => void remove(thread.threadId)}
                  >
                    {pending === thread.threadId ? "删除中…" : "确认删除"}
                  </button>
                  <button type="button" className="btn" disabled={pending !== null} onClick={() => setConfirming(null)}>
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className={thread.threadId === chat?.threadId ? "thread-row thread-active" : "thread-row"}
                  onClick={() => chat?.setActiveThreadId(thread.threadId)}
                  title={thread.threadId}
                >
                  <span className="thread-title">{thread.title || "（无标题）"}</span>
                  <span className="thread-meta">
                    {when(thread.updatedAt)} · {thread.messages} 条
                  </span>
                </button>
                <button
                  type="button"
                  className="thread-kill"
                  aria-label={`删除会话：${thread.title || thread.threadId}`}
                  title="删除这个会话"
                  onClick={() => setConfirming(thread.threadId)}
                >
                  ×
                </button>
              </>
            )}
          </div>
        ))}
      </div>
    </Disclosure>
  )
}
