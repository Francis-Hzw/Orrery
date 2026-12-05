import { t, useLocale } from "../../lib/i18n"
import { useCallback, useEffect, useId, useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { ChevronRight, Search, X } from "lucide-react"
import type { ThreadSummary } from "@orrery/shared"
import { deleteThread, fetchThreads } from "../../lib/threads"
import { when } from "../../lib/format"
import { Disclosure } from "../shell/Disclosure"
import { CommandMenu } from "../shell/CommandMenu"
import { useWorkspaceCommands } from "../shell/commands"
import type { BootInfo } from "../../lib/boot"
import type { SettingsState } from "../../lib/useSettings"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; threads: ThreadSummary[]; durable: boolean }

/**
 * The stored conversations, two levels deep: workspaces first, the chosen
 * workspace's conversations under it.
 *
 * The flat grouped list this replaces put every workspace's conversations on
 * screen at once, which in a 220px column meant scrolling past other projects to
 * reach the one you are in, and made the section grow with the number of
 * folders rather than with the number of conversations you could act on.
 *
 * Two things the drill-down has to get right that the flat list did not:
 *
 * - **Where am I?** Collapsing everything would hide the active conversation, so
 *   the workspace holding it opens on its own, and the workspace being served
 *   carries the accent. The user collapsing it by hand is respected until the
 *   conversation actually changes.
 * - **A way back.** Opening a workspace is one click and closing it is the same
 *   click on the same row - no separate 返回 control to find.
 *
 * Choosing a conversation sets CopilotKit's active thread, and the transcript
 * that comes back is whatever `POST /agent/lead/connect` yields - the server's
 * runner falls back to the checkpoint when memory has nothing to replay. See
 * `packages/harness/src/server/runner.ts`.
 *
 * Deleting stays a two-step confirmation inside the row itself: the question
 * belongs next to the thing it is about, and 取消 one click away from the click
 * that opened it.
 */
export function ThreadList({ boot, runNonce, currentWorkspace, settings, onNavigate }: { boot: BootInfo; runNonce: number; currentWorkspace?: string; settings: SettingsState; onNavigate?: () => void }) {
  useLocale()
  const chat = useCopilotChatConfiguration()
  const commands = useWorkspaceCommands()
  const [menu, setMenu] = useState<{ thread: ThreadSummary; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const [state, setState] = useState<State>({ kind: "loading" })
  const [workspace, setWorkspace] = useState("")
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(() => new Set())
  const listId = useId()

  useEffect(() => {
    const controller = new AbortController()
    // Only the first load puts the list back through `loading`. A refresh that
    // did it every time would blank the column on every run - and unmount the
    // row that is asking whether to delete itself.
    setState((current) => (current.kind === "ready" ? current : { kind: "loading" }))

    fetchThreads(boot, controller.signal).then(
      (list) => {
        if (controller.signal.aborted) return
        setState({ kind: "ready", threads: list.threads, durable: list.durable })
        setWorkspace(list.workspace ?? "")
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, reload, runNonce, currentWorkspace])

  async function openThread(thread: ThreadSummary) {
    if (settings.busy) return
    if (settings.supported && thread.workspace && thread.workspace !== currentWorkspace) {
      if (!await settings.save({ workspace: thread.workspace })) return
    }
    chat?.setActiveThreadId(thread.threadId)
    onNavigate?.()
  }

  const threads = state.kind === "ready" ? state.threads : []
  const groups = groupByWorkspace(threads, workspace)
  const search = query.trim().toLocaleLowerCase()
  const visibleGroups = search.length === 0 ? groups : groupByWorkspace(threads.filter((thread) =>
    (thread.title + " " + (thread.workspace ?? "")).toLocaleLowerCase().includes(search)), workspace)
  const active = groups.find((group) => group.threads.some((thread) => thread.threadId === chat?.threadId))

  /*
   * Follow the conversation, not the click. When the active thread moves to
   * another workspace - chosen from this list, restored by CopilotKit, or
   * started fresh - its workspace opens so the section still answers "where am
   * I". It keys on the thread id rather than on the list, so a refresh that
   * changes nothing else cannot pop a workspace open the user just closed.
   *
   * And it only ever opens one: when the active thread goes away (新任务), the
   * list is left exactly as the user had it. Collapsing a workspace they had
   * just opened, because a button elsewhere was pressed, is the app taking the
   * wheel rather than following it.
   */
  useEffect(() => {
    if (active !== undefined) setOpenKey(active.key)
  }, [active?.key])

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
            ? t("已请求停止 {0} 个 run，未确认退出，会话可能回到列表。", result.runsAborted)
            : t("已停止 {0} 个 run。", result.runsAborted),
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

  const askDelete = (threadId: string) => {
    setConfirming(threadId)
    window.setTimeout(() => document.querySelector<HTMLButtonElement>('.thread-confirm button')?.focus({ preventScroll: true }), 0)
  }

  return (<>
    <Disclosure
      title={t("会话记录")}
      count={threads.length > 0 ? threads.length : null}
      onRefresh={() => setReload((value) => value + 1)}
      open
    >
      <div className="thread-list" onKeyDown={event => {
        if (!(event.target instanceof HTMLElement) || !event.target.matches(".thread-row, .workspace-row")) return
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
        event.preventDefault()
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".workspace-row, .thread-row")).filter(item => item.getClientRects().length > 0)
        const index = items.indexOf(event.target as HTMLButtonElement)
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
        items[next]?.focus()
      }}>
        <div className="thread-search"><Search size={14} aria-hidden="true" />
          <input type="search" aria-label={t("搜索会话")} placeholder={t("搜索会话或工作区")} value={query} onChange={(event) => { setQuery(event.target.value); setSearchCollapsed(new Set()) }} />
          {query ? <button type="button" className="search-clear" aria-label={t("清空会话搜索")} onClick={() => { setQuery(""); setSearchCollapsed(new Set()) }}><X size={13} /></button> : null}
        </div>
        {state.kind === "loading" ? <p className="empty">{t("读取中…")}</p> : null}

        {state.kind === "error" ? <p className="warn">{state.message}</p> : null}

        {state.kind === "ready" && !state.durable ? (
          <p className="warn">{t("历史记录暂不可用")}</p>
        ) : null}

        {state.kind === "ready" && state.threads.length === 0 && state.durable ? (
          <p className="empty history-empty">{t("暂无会话")}</p>
        ) : null}

        {failure ? <p className="warn">{t("删除失败：")}{failure}</p> : null}
        {notice ? <p className="note">{notice}</p> : null}

        {state.kind === "ready" && threads.length > 0 && visibleGroups.length === 0 ? <p className="empty history-empty" role="status">{t("没有匹配的会话")}</p> : null}
        {visibleGroups.map((group) => {
          const open = search.length > 0 ? !searchCollapsed.has(group.key) : group.key === openKey
          const groupId = listId + "-" + encodeURIComponent(group.key)

          return (
            <div className="workspace" key={group.key}>
              {/* A row and the conversations it opens are siblings, never nested:
                  a button inside a button is invalid and silently unclickable. */}
              <button
                type="button"
                className={group.current ? "workspace-row is-current" : "workspace-row"}
                aria-expanded={open}
                aria-controls={groupId}
                title={group.fullPath.length > 0 ? group.fullPath : undefined}
                onClick={() => {
                  if (search.length === 0) setOpenKey(open ? null : group.key)
                  else setSearchCollapsed((current) => {
                    const next = new Set(current)
                    if (open) next.add(group.key)
                    else next.delete(group.key)
                    return next
                  })
                }}
              >
                <span className="caret" aria-hidden="true">
                  <ChevronRight size={12} />
                </span>
                <span className="workspace-name">{group.label}</span>
                <span className="workspace-count">{group.threads.length}</span>
                {group.current ? <span className="workspace-here">{t("当前")}</span> : null}
              </button>

              {open ? (
                <div className="workspace-threads" id={groupId}>
                  {group.threads.map((thread) => (
                    <div className="thread" key={thread.threadId}>
                      {confirming === thread.threadId ? (
                        <div className="thread-confirm">
                          <span className="thread-confirm-text">{t("删除这个会话？")}</span>
                          <span className="note">{t("会清掉检查点与缓存正文，不可恢复。")}</span>
                          <div className="thread-confirm-actions">
                            <button
                              type="button"
                              className="btn btn-danger"
                              disabled={pending !== null}
                              onClick={() => void remove(thread.threadId)}
                            >
                              {pending === thread.threadId ? t("删除中…") : t("确认删除")}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              disabled={pending !== null}
                              onClick={() => { setConfirming(null); window.setTimeout(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.thread-row')).find(item => item.dataset.threadId === thread.threadId)?.focus({ preventScroll: true }), 0) }}
                            >{t("取消")}</button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={thread.threadId === chat?.threadId ? "thread-row thread-active" : "thread-row"}
                            aria-current={thread.threadId === chat?.threadId ? "page" : undefined}
                            disabled={settings.busy}
                            onClick={() => void openThread(thread)}
                            title={thread.threadId}
                            data-thread-id={thread.threadId}
                            onContextMenu={event => { event.preventDefault(); event.stopPropagation(); event.currentTarget.focus(); setMenu({ thread, x: event.clientX, y: event.clientY }) }}
                            onKeyDown={event => {
                              if (event.key === "Delete" && pending === null) { event.preventDefault(); event.stopPropagation(); askDelete(thread.threadId) }
                              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); setMenu({ thread, x: rect.left + 12, y: rect.bottom }) }
                            }}
                          >
                            <span className="thread-title">{thread.title || t("（无标题）")}</span>
                            <span className="thread-meta">
                              {when(thread.updatedAt)} · {thread.messages}{t(" 条")}</span>
                          </button>
                          <button
                            type="button"
                            className="thread-kill"
                            aria-label={t("删除会话：{0}", thread.title || thread.threadId)}
                            title={t("删除这个会话 (Delete)")}
                            onClick={() => askDelete(thread.threadId)}
                          >
                            <X size={14} aria-hidden="true" />
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </Disclosure>
    {menu ? <CommandMenu position={{ x: menu.x, y: menu.y }} onClose={closeMenu} onExecute={id => {
      if (id === "open-thread") void openThread(menu.thread)
      else if (id === "delete-thread") askDelete(menu.thread.threadId)
      else commands?.execute(id)
    }} commands={[
      { id: "open-thread", label: t("打开会话"), group: t("会话"), shortcut: "Enter", run: () => {} },
      { id: "delete-thread", label: t("删除会话…"), group: t("会话"), shortcut: "Delete", disabled: pending !== null, run: () => {} },
      ...(commands?.commands.filter(command => ["new", "search"].includes(command.id)) ?? []),
    ]} /> : null}
  </>)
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
        label: ws === null ? t("未分类") : tailOf(ws),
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

/** Paths share long prefixes, so the row shows the tail and hover shows all of it. */
function tailOf(path: string): string {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? path
}
