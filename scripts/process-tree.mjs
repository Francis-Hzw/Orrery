import { spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"

const stopping = new WeakMap()

/** Stop only the child we launched. Await Windows taskkill before the caller exits. */
export function stopProcessTree(child) {
  if (stopping.has(child)) return stopping.get(child)
  const pending = stop(child)
  stopping.set(child, pending)
  return pending
}

async function stop(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== "win32") {
    const closed = once(child, "close")
    child.kill("SIGTERM")
    const escalation = setTimeout(() => child.kill("SIGKILL"), 2_000)
    try { await closed } finally { clearTimeout(escalation) }
    return
  }

  const executable = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "taskkill.exe")
  await new Promise((resolve, reject) => {
    let detail = ""
    const killer = spawn(executable, ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true, stdio: ["ignore", "ignore", "pipe"], timeout: 5_000,
    })
    killer.stderr.setEncoding("utf8")
    killer.stderr.on("data", (chunk) => { detail = (detail + chunk).slice(-4_000) })
    killer.once("error", reject)
    killer.once("close", (code) => {
      // Ctrl+C may already have ended the root by the time taskkill inspects it.
      if (code === 0 || child.exitCode !== null || child.signalCode !== null) resolve()
      else reject(new Error(`taskkill failed for owned process ${child.pid} (exit ${code}): ${detail.trim()}`))
    })
  })
  if (child.exitCode === null && child.signalCode === null) await once(child, "close")
}
