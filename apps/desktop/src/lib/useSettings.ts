import { useCallback, useEffect, useState } from "react"
import type { ProviderListResponse } from "@orrery/shared"
import { canConfigure, fetchProviders, getSettings, saveSettings, type SettingsView } from "./settings"
import type { BootInfo } from "./boot"

export interface SettingsState {
  /** False outside the Tauri shell, where there is no IPC to read or write. */
  supported: boolean
  view: SettingsView | null
  providers: ProviderListResponse | null
  loading: boolean
  busy: boolean
  failure: string | null
  reload: () => void
  /**
   * Resolves true when the write landed. It also means the page is about to
   * reload, because applying a setting means restarting the sidecar - so
   * callers should not try to show a success message that will be destroyed.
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
export function useSettings(boot: BootInfo): SettingsState {
  const [view, setView] = useState<SettingsView | null>(null)
  const [providers, setProviders] = useState<ProviderListResponse | null>(null)
  const [loading, setLoading] = useState(canConfigure())
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!canConfigure()) return

    const controller = new AbortController()
    setLoading(true)

    Promise.all([getSettings(), fetchProviders(boot, controller.signal)]).then(
      ([loadedView, loadedProviders]) => {
        setView(loadedView)
        setProviders(loadedProviders)
        setLoading(false)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setFailure(reason instanceof Error ? reason.message : String(reason))
        setLoading(false)
      },
    )

    return () => controller.abort()
  }, [boot, tick])

  const save = useCallback(async (patch: { workspace?: string; envSet?: Record<string, string>; envClear?: string[] }) => {
    setBusy(true)
    setFailure(null)

    try {
      setView(await saveSettings(patch))
      return true
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  return {
    supported: canConfigure(),
    view,
    providers,
    loading,
    busy,
    failure,
    reload: () => setTick((value) => value + 1),
    save,
  }
}
