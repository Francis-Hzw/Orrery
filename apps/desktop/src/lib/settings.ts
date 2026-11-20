import { invoke } from "@tauri-apps/api/core"
import { open } from "@tauri-apps/plugin-dialog"
import { API_BASE_PATH, type ProviderListResponse, type ProviderSummary } from "@orrery/shared"
import { inTauri } from "./boot"
import type { BootInfo } from "./boot"

/**
 * What the shell reports about the operator's file.
 *
 * `envKeys` are variable *names*, never values - the shell does not hand a
 * stored credential to a page, and the page has no reason to want one. Which
 * name holds a provider's key is decided by that provider's own profile, in the
 * sidecar, and read from there below.
 */
export interface SettingsView {
  workspace: string
  envKeys: string[]
  configured: boolean
}

/** Outside the shell there is no IPC, and a form that cannot work should not appear. */
export function canConfigure(): boolean {
  return inTauri()
}

export async function getSettings(): Promise<SettingsView> {
  return await invoke<SettingsView>("get_settings")
}

/**
 * The registered vendors and the one the running sidecar selected.
 *
 * From the sidecar rather than a list in this file: a panel that ships its own
 * providers can offer one nobody registered, and can write the credential under
 * a name the harness will never read.
 */
export async function fetchProviders(boot: BootInfo, signal?: AbortSignal): Promise<ProviderListResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/providers`, {
    headers: { Authorization: `Bearer ${boot.token}` },
    ...(signal ? { signal } : {}),
  })

  if (!response.ok) throw new Error(`模型供应商列表读取失败：HTTP ${response.status}`)
  return (await response.json()) as ProviderListResponse
}

/**
 * Saves what changed.
 *
 * A variable omitted from both lists keeps its value, so pointing the agent at
 * another project never asks for the credential again. Sending an empty value is
 * how a variable is forgotten - deliberately different from not mentioning it.
 */
export async function saveSettings(input: {
  workspace?: string
  envSet?: Record<string, string>
  envClear?: string[]
}): Promise<SettingsView> {
  return await invoke<SettingsView>("set_settings", {
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.envSet === undefined ? {} : { envSet: input.envSet }),
    ...(input.envClear === undefined ? {} : { envClear: input.envClear }),
  })
}

/** The native folder picker. Null means the person cancelled, which is not an error. */
export async function pickFolder(startPath?: string): Promise<string | null> {
  const chosen = await open({
    directory: true,
    multiple: false,
    title: "选择代理要操作的项目文件夹",
    ...(startPath ? { defaultPath: startPath } : {}),
  })

  return typeof chosen === "string" ? chosen : null
}

export type { ProviderSummary }
