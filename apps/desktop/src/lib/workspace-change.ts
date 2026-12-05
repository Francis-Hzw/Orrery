import { t } from "./i18n"
import type { SettingsView } from "./settings"

export class WorkspaceRecoveryError extends Error {}

/** Persist only a live, validated selection; restore live state if either step fails. */
export async function applyWorkspaceChange(
  path: string,
  io: {
    read: () => Promise<SettingsView>
    select: (path: string) => Promise<string>
    persist: (path: string) => Promise<SettingsView>
  },
): Promise<{ view: SettingsView; changed: boolean }> {
  const previous = await io.read()
  let writing = false
  try {
    const applied = await io.select(path)
    writing = true
    const view = await io.persist(applied)
    return { view, changed: applied !== previous.workspace }
  } catch (reason) {
    // A lost response can still have applied the selection. Always restore it.
    const restored = await Promise.allSettled([io.select(previous.workspace), ...(writing ? [io.persist(previous.workspace)] : [])])
    if (restored.some(result => result.status === "rejected")) throw new WorkspaceRecoveryError(t("工作区状态尚未确认。请重新连接并核对工作区，或选择一个有效目录后继续。"))
    throw reason
  }
}

/** Recovery succeeds only after the saved selection is validated on the live service. */
export async function recoverWorkspace(io: Parameters<typeof applyWorkspaceChange>[1]): Promise<SettingsView> {
  const saved = await io.read()
  return (await applyWorkspaceChange(saved.workspace, io)).view
}
