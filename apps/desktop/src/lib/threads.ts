import { API_BASE_PATH } from "@orrery/shared"
import type { ThreadListResponse } from "@orrery/shared"
import type { BootInfo } from "./boot"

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
    throw new Error("harness 拒绝了请求（401）：它可能已经重启，刷新窗口会重新拿到新的 token")
  }

  if (!response.ok) throw new Error(`线程列表读取失败：HTTP ${response.status}`)

  return (await response.json()) as ThreadListResponse
}
