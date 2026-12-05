import { t } from "./i18n"
import { API_BASE_PATH } from "@orrery/shared"
import type {
  CheckpointListResponse,
  CheckpointState,
  CheckpointStateResponse,
  ContextStatsResponse,
  ResumePointResponse,
  ThreadDeleteResponse,
  ThreadListResponse,
  RunningTasksResponse,
} from "@orrery/shared"
import type { BootInfo } from "./boot"

export async function fetchRunningTasks(boot: BootInfo, signal: AbortSignal): Promise<RunningTasksResponse> {
  return request<RunningTasksResponse>(boot, API_BASE_PATH + "/runs", { signal })
}

export async function stopRunningTask(boot: BootInfo, threadId: string): Promise<{ aborted: number; unsettled: number }> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/stop`, {
    method: "POST", headers: { Authorization: `Bearer ${boot.token}` }, signal: AbortSignal.timeout(15_000),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error ?? t("停止失败：HTTP {0}", response.status))
  return body
}

/**
 * Reads the stored conversations from the harness, not from CopilotKit.
 *
 * The runtime's own thread endpoints would need a custom AgentRunner - and with
 * it, re-implementing run/connect/stop and taking over the SSE plumbing - just
 * to list a table the sidecar already owns. So the sidebar reads the source of
 * truth directly and hands CopilotKit a thread id it is happy to adopt.
 */
export async function fetchThreads(boot: BootInfo, signal?: AbortSignal): Promise<ThreadListResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/threads`, {
    headers: { Authorization: `Bearer ${boot.token}` },
    ...(signal ? { signal } : {}),
  })

  if (response.status === 401) {
    // The token is minted per sidecar process when Tauri supervises it, so 401
    // here almost always means the harness restarted and this webview is holding
    // a dead token - which is not something the user can infer from "未授权".
    throw new Error(t("harness 拒绝了请求（401）：它可能已经重启，刷新窗口会重新拿到新的 token"))
  }

  if (!response.ok) throw new Error(t("线程列表读取失败：HTTP {0}", response.status))

  return (await response.json()) as ThreadListResponse
}

/**
 * Deletes one conversation, which the harness carries out in both of its
 * databases.
 *
 * The server's own reason is what gets thrown: "nothing was stored under that
 * id" and "a database could not be opened" want different answers from the user,
 * and a bare HTTP status would make a stale row in the sidebar look like a broken
 * button.
 */
export async function deleteThread(boot: BootInfo, threadId: string): Promise<ThreadDeleteResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${boot.token}` },
  })

  const body = (await response.json().catch(() => undefined)) as (ThreadDeleteResponse & { error?: string }) | undefined

  if (!response.ok) throw new Error(body?.error ?? t("删除失败：HTTP {0}", response.status))
  if (body === undefined) throw new Error(t("删除请求没有返回内容：HTTP {0}", response.status))

  return body
}

/**
 * What the context manager did for one conversation.
 *
 * The server's reason is surfaced rather than a bare status because a store
 * that would not open and a conversation that wasted nothing both look like
 * empty numbers, and only one of them is news.
 */
export async function fetchContextStats(
  boot: BootInfo,
  threadId: string,
  signal?: AbortSignal,
): Promise<ContextStatsResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/context`, {
    headers: { Authorization: `Bearer ${boot.token}` },
    ...(signal ? { signal } : {}),
  })

  const body = (await response.json().catch(() => undefined)) as (ContextStatsResponse & { error?: string }) | undefined

  if (!response.ok) throw new Error(body?.error ?? t("上下文统计读取失败：HTTP {0}", response.status))
  if (body === undefined) throw new Error(t("上下文统计没有返回内容：HTTP {0}", response.status))

  return body
}

/** The steps of one thread. Cheap on the side: metadata only, no message blobs. */
export async function fetchCheckpoints(
  boot: BootInfo,
  threadId: string,
  signal?: AbortSignal,
): Promise<CheckpointListResponse> {
  return request<CheckpointListResponse>(
    boot,
    `${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/checkpoints`,
    { signal },
  )
}

export async function fetchCheckpointState(
  boot: BootInfo,
  threadId: string,
  checkpointId: string,
  signal?: AbortSignal,
): Promise<CheckpointState | undefined> {
  const path = `${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/checkpoints/${encodeURIComponent(checkpointId)}`
  const body = await request<CheckpointStateResponse>(boot, path, { signal })
  return body.state
}

/**
 * Arms or clears the fork point. A refusal is returned rather than swallowed:
 * the caller has to be able to tell "that step belongs to another conversation"
 * apart from a network failure, because only one of them is the user's mistake.
 */
export async function setResumePoint(
  boot: BootInfo,
  threadId: string,
  checkpointId: string | null,
): Promise<ResumePointResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/resume-point`, {
    method: "POST",
    headers: { Authorization: `Bearer ${boot.token}`, "content-type": "application/json" },
    body: JSON.stringify({ checkpointId }),
  })

  const body = (await response.json().catch(() => undefined)) as (ResumePointResponse & { error?: string }) | undefined

  if (body === undefined) throw new Error(t("回溯请求没有返回内容：HTTP {0}", response.status))
  if (!response.ok && body.accepted !== false) throw new Error(body.error ?? `HTTP ${response.status}`)

  return body
}

/**
 * What the server currently holds as this thread's fork point. Asked rather
 * than remembered, because the run consumes it: a remembered value would leave
 * the banner claiming the thread is anchored after it already continued on.
 */
export async function fetchResumePoint(
  boot: BootInfo,
  threadId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const body = await request<{ checkpointId: string | null }>(
    boot,
    `${API_BASE_PATH}/threads/${encodeURIComponent(threadId)}/resume-point`,
    { signal },
  )
  return body.checkpointId
}

async function request<T>(boot: BootInfo, path: string, init: { signal?: AbortSignal }): Promise<T> {  const response = await fetch(`${boot.url}${path}`, {
    headers: { Authorization: `Bearer ${boot.token}` },
    ...(init.signal ? { signal: init.signal } : {}),
  })

  if (!response.ok) throw new Error(t("读取失败：HTTP {0}", response.status))
  return (await response.json()) as T
}
