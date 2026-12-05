import { t } from "./i18n"
import { useEffect, useRef, useState } from "react"
import type { RunningTask } from "@orrery/shared"
import type { BootInfo } from "./boot"
import { fetchRunningTasks, stopRunningTask } from "./threads"

/** One poller in the shell; changing the active conversation does not hide other runs. */
export function useRunningTasks(boot: BootInfo) {
  const [tasks, setTasks] = useState<RunningTask[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)
  const [stopFailure, setStopFailure] = useState<string | null>(null)
  const [pending, setPending] = useState<string[]>([])
  const stopping = useRef(new Set<string>())
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      try {
        const result = await fetchRunningTasks(boot, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
        if (!controller.signal.aborted) { setTasks(result.tasks); setFailure(null) }
      } catch (reason) {
        if (!controller.signal.aborted) setFailure(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (!controller.signal.aborted) { setLoading(false); timer = setTimeout(poll, 3_000) }
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [boot, tick])
  const refresh = () => setTick(value => value + 1)
  async function stop(threadId: string) {
    if (stopping.current.has(threadId)) return
    stopping.current.add(threadId); setPending([...stopping.current]); setStopFailure(null)
    try {
      const result = await stopRunningTask(boot, threadId)
      if (result.unsettled) setStopFailure(t("已请求停止，任务尚未确认退出；请等待后刷新。"))
    } catch (reason) { setStopFailure(reason instanceof Error ? reason.message : String(reason)) }
    finally { stopping.current.delete(threadId); setPending([...stopping.current]); refresh() }
  }
  return { tasks, loading, failure, stopFailure, pending, refresh, stop }
}
