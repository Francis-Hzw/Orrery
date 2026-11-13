import { useEffect, useState } from "react"
import { ChatShell } from "./features/chat/ChatShell"
import { resolveBoot } from "./lib/boot"
import type { BootInfo } from "./lib/boot"

export default function App() {
  const [boot, setBoot] = useState<BootInfo | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    resolveBoot().then(
      (value) => {
        if (current) setBoot(value)
      },
      (reason: unknown) => {
        if (current) setFailure(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => {
      current = false
    }
  }, [])

  // Naming the failure beats a blank window: a dead sidecar and a dead React
  // tree look identical otherwise.
  if (failure) return <div className="boot-status">无法连接本地 harness：{failure}</div>
  if (!boot) return <div className="boot-status">正在启动本地 harness…</div>

  return <ChatShell boot={boot} />
}
