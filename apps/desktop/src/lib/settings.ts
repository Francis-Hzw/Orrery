import { invoke } from "@tauri-apps/api/core"
import { open } from "@tauri-apps/plugin-dialog"
import { inTauri } from "./boot"

/**
 * What the shell reports about the operator's settings.
 *
 * Mirrors `SettingsView` in `src-tauri/src/settings.rs`. There is no key field
 * here, and that is the point: the panel can set a credential and forget one,
 * but it cannot read the stored one back into a form field where it would end up
 * in the DOM and in the next screenshot.
 */
export interface SettingsView {
  workspace: string
  hasKey: boolean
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
 * Saves what changed.
 *
 * `undefined` means "leave that alone" and an empty string for the key means
 * "forget it", so pointing the agent at another project does not require
 * retyping the credential. Both halves are applied by restarting the sidecar -
 * the key and the workspace enter its environment at spawn, and the graph keeps
 * the model it was built with for the life of the process.
 */
export async function saveSettings(input: { workspace?: string; apiKey?: string }): Promise<SettingsView> {
  return await invoke<SettingsView>("set_settings", {
    workspace: input.workspace ?? null,
    apiKey: input.apiKey ?? null,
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
