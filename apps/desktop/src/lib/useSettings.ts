import { t } from "./i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import type { ProviderListResponse } from "@orrery/shared"
import { canConfigure, fetchProviders, getSettings, removeWorkspace, saveSettings, selectWorkspace, type SettingsView } from "./settings"
import { resolveBoot, type BootInfo } from "./boot"
import { applyWorkspaceChange, recoverWorkspace, WorkspaceRecoveryError } from "./workspace-change"

export interface SettingsState {
  /** False outside the Tauri shell, where there is no IPC to read or write. */
  supported: boolean
  view: SettingsView | null
  providers: ProviderListResponse | null
  loading: boolean
  busy: boolean
  workspaceBlocked: boolean
  workspaceUnavailable: boolean
  failure: string | null
  reload: () => void
  recover: () => Promise<boolean>
  removeWorkspace: (path: string) => Promise<void>
  /**
   * Workspace changes apply live. Environment changes restart the sidecar.
   */
  save: (patch: { workspace?: string; envSet?: Record<string, string>; envClear?: string[] }) => Promise<boolean>
}

/**
 * The settings file and the running sidecar, read together, once.
 *
 * Both sections of the settings UI need the same two facts, and the pair has to
 * agree: the provider list comes from the process that is running, and the key
 * names come from the file that decides what the next one will be given.
 * Fetching them twice, in two components, is how the two halves of one form end
 * up disagreeing about which vendor is selected.
 */
export function useSettings(boot: BootInfo, onWorkspaceChanged?: () => void, onBootChanged?: (boot: BootInfo) => void): SettingsState {
  const [view, setView] = useState<SettingsView | null>(null)
  const [providers, setProviders] = useState<ProviderListResponse | null>(null)
  const [loading, setLoading] = useState(canConfigure())
  const [busy, setBusy] = useState(false)
  const [workspaceBlocked, setWorkspaceBlocked] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const saving = useRef(false)
  const revision = useRef(0)
  const workspaceChanged = useRef(onWorkspaceChanged)
  workspaceChanged.current = onWorkspaceChanged

  useEffect(() => {
    if (!canConfigure()) return

    const controller = new AbortController()
    const readingRevision = revision.current
    setLoading(true)

    Promise.all([getSettings(), fetchProviders(boot, controller.signal)]).then(
      ([loadedView, loadedProviders]) => {
        if (controller.signal.aborted || readingRevision !== revision.current) return
        setView(loadedView)
        setProviders(loadedProviders)
        setLoading(false)
      },
      (reason: unknown) => {
        if (controller.signal.aborted || readingRevision !== revision.current) return
        setFailure(reason instanceof Error ? reason.message : String(reason))
        setLoading(false)
      },
    )

    return () => controller.abort()
  }, [boot, tick])

  const save = useCallback(async (patch: { workspace?: string; envSet?: Record<string, string>; envClear?: string[] }) => {
    const workspaceOnly = patch.workspace !== undefined && !patch.envSet && !patch.envClear
    if (saving.current || (workspaceBlocked && !workspaceOnly)) return false
    saving.current = true
    revision.current += 1
    setBusy(true)
    setFailure(null)

    try {
      if (workspaceOnly) {
        const liveBoot = await resolveBoot()
        const result = await applyWorkspaceChange(patch.workspace!, {
          read: getSettings, select: path => selectWorkspace(liveBoot, path),
          persist: workspace => saveSettings({ workspace }),
        })
        setView(result.view)
        setWorkspaceBlocked(false)
        if ((liveBoot.url !== boot.url || liveBoot.token !== boot.token) && onBootChanged) onBootChanged(liveBoot)
        else if (result.changed || workspaceBlocked) workspaceChanged.current?.()
      } else {
        setView(await saveSettings(patch))
      }
      return true
    } catch (reason) {
      if (reason instanceof WorkspaceRecoveryError) setWorkspaceBlocked(true)
      setFailure(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      saving.current = false
      setLoading(false)
      setBusy(false)
    }
  }, [boot, workspaceBlocked, onBootChanged])

  const recover = async () => {
    if (saving.current) return false
    saving.current = true; revision.current += 1; setBusy(true); setFailure(null)
    // Remain blocked until both the live selection and saved settings agree.
    setWorkspaceBlocked(true)
    try {
      const nextBoot = await resolveBoot()
      const nextView = await recoverWorkspace({ read: getSettings,
        select: path => selectWorkspace(nextBoot, path), persist: workspace => saveSettings({ workspace }) })
      const nextProviders = await fetchProviders(nextBoot, AbortSignal.timeout(10_000))
      if (nextBoot.url !== boot.url || nextBoot.token !== boot.token) {
        if (!onBootChanged) throw new Error(t("服务地址已变化，请重新打开工作台以连接新服务"))
        onBootChanged(nextBoot)
      } else {
        setView(nextView); setProviders(nextProviders); setWorkspaceBlocked(false); workspaceChanged.current?.()
      }
      return true
    } catch (reason) { setFailure(reason instanceof Error ? reason.message : String(reason)); return false }
    finally { saving.current = false; setLoading(false); setBusy(false) }
  }

  const remove = async (path: string) => {
    if (saving.current) return
    saving.current = true; revision.current += 1; setBusy(true); setFailure(null)
    try { setView(await removeWorkspace(path)) }
    catch (reason) { setFailure(reason instanceof Error ? reason.message : String(reason)) }
    finally { saving.current = false; setLoading(false); setBusy(false) }
  }

  return {
    supported: canConfigure(),
    view,
    providers,
    loading,
    busy,
    workspaceBlocked,
    workspaceUnavailable: !!view?.unavailableWorkspaces?.includes(view.workspace),
    failure,
    reload: () => setTick((value) => value + 1),
    recover,
    removeWorkspace: remove,
    save,
  }
}
