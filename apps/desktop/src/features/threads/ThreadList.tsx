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
 * Choosing one sets CopilotKit's active thread, and the transcript that comes
 * back is whatever `POST /agent/lead/connect` yields. That used to mean an empty
 * pane for any conversation older than the sidecar process - the graph resumed
 * from its checkpoint and answered correctly while showing nothing - so the
 * server's runner now falls back to the checkpoint when memory has nothing to
 * replay. See `packages/harness/src/server/runner.ts`.
 *
 * Deleting is a two-step confirmation on the row itself, not a dialog: the
 * question stays next to the thing it is about, and 取消 is one click away at
 * the moment the click was made.
 */
export function ThreadList({ boot, runNonce }: { boot: BootInfo; runNonce: number }) {
  const chat = useCopilotChatConfiguration()
  const [state, setState] = useState<State>({ kind: "loading" })
  const [workspace, setWorkspace] = useState("")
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
      (list) => {
        setState({ kind: "ready", threads: list.threads, durable: list.durable })
        setWorkspace(list.workspace ?? "")
      },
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
            ? `已请求停止 ${result.runsAborted} 个 run，未确认退出，会话可能回到列表。`
            : `已停止 ${result.runsAborted} 个 run。`,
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
  const groups = groupByWorkspace(threads, workspace)

  return (
    <Disclosure
      title="会话"
      count={threads.length > 0 ? threads.length : null}
      onRefresh={() => setReload((value) => value + 1)}
      open
    >
      <div className="thread-list">
        {state.kind === "loading" ? <p className="empty">读取中…</p> : null}

        {state.kind === "error" ? <p className="warn">{state.message}</p> : null}

        {state.kind === "ready" && !state.durable ? (
          <p className="warn">检查点数据库打不开，历史不可读。</p>
        ) : null}

        {state.kind === "ready" && state.threads.length === 0 && state.durable ? (
          <p className="empty">暂无会话</p>
        ) : null}

        {failure ? <p className="warn">删除失败：{failure}</p> : null}
        {notice ? <p className="note">{notice}</p> : null}

        {groups.map((group) => (
          <div className="thread-group" key={group.key}>
            {/* One heading per workspace, full path on hover. The one being
               served now leads the list and carries the accent, so the active
               project is findable without reading any path. */}
            <div
              className={group.current ? "thread-group-label is-current" : "thread-group-label"}
              title={group.fullPath.length > 0 ? group.fullPath : undefined}
            >
              {group.label}
            </div>
            {group.threads.map((thread) => (
              <div className="thread" key={thread.threadId}>
                {confirming === thread.threadId ? (
                  <div className="thread-confirm">
                    <span className="thread-confirm-text">删除这个会话？</span>
                    <span className="note">会清掉检查点与缓存正文，不可恢复。</span>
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
        ))}
      </div>
    </Disclosure>
  )
}

/** One workspace's conversations, in the order the harness reported them. */
interface ThreadGroup {
  key: string
  label: string
  fullPath: string
  current: boolean
  threads: ThreadSummary[]
}

/**
 * Conversations grouped by the workspace each was born in.
 *
 * The group being served now leads, and the rest keep their recency order from
 * the harness list. A thread with no recorded workspace - written before the
 * record existed - lands in its own group rather than under a folder it never
 * named: a guessed path would read as provenance this list does not have.
 */
function groupByWorkspace(threads: ThreadSummary[], current: string): ThreadGroup[] {
  const groups: ThreadGroup[] = []
  const byKey = new Map<string, ThreadGroup>()

  for (const thread of threads) {
    const ws = thread.workspace !== undefined && thread.workspace.length > 0 ? thread.workspace : null
    const key = ws ?? "\0unclassified"

    let group = byKey.get(key)
    if (group === undefined) {
      group = {
        key,
        label: ws === null ? "未分类" : tailOf(ws),
        fullPath: ws ?? "",
        current: ws !== null && ws === current,
        threads: [],
      }
      byKey.set(key, group)
      groups.push(group)
    }

    group.threads.push(thread)
  }

  return [...groups.filter((group) => group.current), ...groups.filter((group) => !group.current)]
}

/** Paths share long prefixes, so the heading shows the tail and hover shows all of it. */
function tailOf(path: string): string {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? path
}
