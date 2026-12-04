import { configureProxy } from "./network"
import process from "node:process"
import { serve } from "@hono/node-server"
import { COPILOT_BASE_PATH } from "@orrery/shared"
import { loadDotEnv, readConfig } from "./config"
import { log } from "./logger"
import { HANDSHAKE_PREFIX } from "./server/handshake"

loadDotEnv()
try { configureProxy() } catch { log.warn("代理配置无效，已停止模型和搜索联网；请在设置中修正。"); globalThis.fetch = async () => { throw new Error("代理配置无效") } }
const config = readConfig()

// Set before @copilotkit/runtime is evaluated: a local-first desktop app must
// not phone home on every launch.
process.env.COPILOTKIT_TELEMETRY_DISABLED ??= "1"

const { createApp } = await import("./server/app")

const app = createApp(config)

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  // Ephemeral binds (port 0, which packaged builds use) only report the real
  // port once the listener is up.
  const port = info.port

  if (config.supervised) {
    // Rust reads exactly one of these lines to learn where the sidecar landed.
    // Port may differ from the requested one when the parent asks for an
    // ephemeral port (0), which is what packaged builds do.
    process.stdout.write(`${HANDSHAKE_PREFIX} ${JSON.stringify({ port, token: config.token })}\n`)
  } else {
    log.info("harness listening", {
      url: `http://${config.host}:${port}`,
      basePath: COPILOT_BASE_PATH,
      origins: config.allowedOrigins,
    })
    if (config.tokenEphemeral) {
      log.warn("using the built-in dev token; set ORRERY_TOKEN before anything else can connect")
    }
  }
})

let stopping = false
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    const cleanup = app.dispose().catch((error) => log.warn("摘要任务清理失败", { detail: String(error) }))
    server.close(() => { void cleanup.finally(() => process.exit(0)) })
    // A held-open SSE stream keeps close() from draining; exit anyway.
    setTimeout(() => process.exit(0), 200).unref()
  })
}
