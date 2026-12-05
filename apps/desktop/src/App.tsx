import { useEffect, useState } from "react"
import { ChatShell } from "./features/chat/ChatShell"
import { resolveBoot } from "./lib/boot"
import type { BootInfo } from "./lib/boot"
import { Orbit, RefreshCw } from "lucide-react"
import { AppHeader } from "./features/shell/AppHeader"

export default function App() {
  const [boot, setBoot] = useState<BootInfo | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let current = true
    setFailure(null)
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
  }, [attempt])

  // Naming the failure beats a blank window: a dead sidecar and a dead React
  // tree look identical otherwise.
  if (!boot) return <div className="app-shell dark">
    <AppHeader />
    <div className="boot-status" role={failure ? "alert" : "status"}>
    <Orbit size={36} strokeWidth={1.2} aria-hidden="true" />
    <h1>{failure ? "暂时无法打开工作台" : "正在打开工作台"}</h1>
    <p>{failure || "正在连接本地服务…"}</p>
    {failure ? <button type="button" className="btn btn-ghost" onClick={() => setAttempt((value) => value + 1)}><RefreshCw size={14} aria-hidden="true" />重新连接</button> : null}
    </div>
  </div>

  return <ChatShell key={boot.url + boot.token} boot={boot} onBootChanged={setBoot} />
}
