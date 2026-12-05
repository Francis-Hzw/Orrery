import { t } from "./i18n"
import { invoke } from "@tauri-apps/api/core"
import { open } from "@tauri-apps/plugin-dialog"
import { API_BASE_PATH, type ProviderListResponse, type ProviderSummary, type TeamConfig } from "@orrery/shared"
import { inTauri } from "./boot"
import type { BootInfo } from "./boot"
import type { SearchSettingsStatus } from "@orrery/shared"

export async function fetchSearchSettings(boot: BootInfo, signal?: AbortSignal): Promise<SearchSettingsStatus> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/search-config`, {
    headers: { Authorization: `Bearer ${boot.token}` }, ...(signal ? { signal } : {}),
  })
  if (!response.ok) throw new Error(t("搜索配置读取失败：HTTP {0}", response.status))
  return await response.json() as SearchSettingsStatus
}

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
  workspaces: string[]
  unavailableWorkspaces: string[]
  envKeys: string[]
  configured: boolean
}

export async function selectWorkspace(boot: BootInfo, workspace: string): Promise<string> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/workspace`, {
    method: "POST",
    headers: { Authorization: `Bearer ${boot.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ workspace }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json() as { workspace?: string; error?: string }
  if (!response.ok || !body.workspace) throw new Error(body.error ?? t("工作区切换失败：HTTP {0}", response.status))
  return body.workspace
}

/** Outside the shell there is no IPC, and a form that cannot work should not appear. */
export function canConfigure(): boolean {
  return inTauri()
}

export async function getSettings(): Promise<SettingsView> {
  return await invoke<SettingsView>("get_settings")
}

export async function removeWorkspace(path: string): Promise<SettingsView> {
  return await invoke<SettingsView>("remove_workspace", { path })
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

  if (!response.ok) throw new Error(t("模型供应商列表读取失败：HTTP {0}", response.status))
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

/**
 * The team document, read from the running sidecar.
 *
 * Never from a copy shipped in the frontend: the file the harness reads is the one
 * that must be shown, and a divergence between the two is exactly the "the screen
 * says configured, the agent says nothing" failure this app keeps having to fix.
 */
export interface TeamLoadResponse {
  team: TeamConfig
  configured: boolean
  error?: string
}

export async function fetchTeam(boot: BootInfo, signal?: AbortSignal): Promise<TeamLoadResponse> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/team`, {
    headers: { Authorization: `Bearer ${boot.token}` },
    ...(signal ? { signal } : {}),
  })

  if (!response.ok) throw new Error(t("团队配置读取失败：HTTP {0}", response.status))
  return (await response.json()) as TeamLoadResponse
}

/**
 * Saves the team. The sidecar validates first and answers with one line per problem,
 * naming the row - so a rejected save leaves the previous file standing and the form
 * can point at the row to fix instead of guessing which of five fields was wrong.
 */
export async function saveTeam(
  boot: BootInfo,
  team: TeamConfig,
): Promise<{ ok: true; team: TeamConfig } | { ok: false; errors: string[] }> {
  const response = await fetch(`${boot.url}${API_BASE_PATH}/team`, {
    method: "POST",
    headers: { Authorization: `Bearer ${boot.token}`, "content-type": "application/json" },
    body: JSON.stringify(team),
  })

  return (await response.json()) as { ok: true; team: TeamConfig } | { ok: false; errors: string[] }
}

/**
 * Restarts the sidecar after a saved team, because `team.json` is read once at
 * startup. Separate from `set_settings` so saving a team does not have to write an
 * unrelated environment variable just to get the restart.
 */
export async function restartHarness(): Promise<void> {
  await invoke("restart_harness")
}

/** The native folder picker. Null means the person cancelled, which is not an error. */
export async function pickFolder(startPath?: string): Promise<string | null> {
  const chosen = await open({
    directory: true,
    multiple: false,
    title: t("选择代理要操作的项目文件夹"),
    ...(startPath ? { defaultPath: startPath } : {}),
  })

  return typeof chosen === "string" ? chosen : null
}

export type { ProviderSummary }
