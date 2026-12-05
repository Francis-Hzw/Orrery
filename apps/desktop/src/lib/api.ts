import { t } from "./i18n"
import { API_BASE_PATH } from "@orrery/shared"
import type { BootInfo } from "./boot"
export async function api<T>(boot: BootInfo, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}${path}`, {
    method: body === undefined ? "GET" : "POST", signal,
    headers: { Authorization: `Bearer ${boot.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : t("请求失败：HTTP {0}", response.status))
  return result as T
}
