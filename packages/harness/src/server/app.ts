import { createHash, timingSafeEqual } from "node:crypto"
import { CopilotRuntime } from "@copilotkit/runtime/v2"
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono"
import { Hono } from "hono"
import type { Next } from "hono"
import type { Context } from "hono"
import { EchoAgent } from "../agents/echo"
import { LeadAgent } from "../agents/lead-agent"
import { tryCreateLeadRuntime } from "../graph/bootstrap"
import { COPILOT_BASE_PATH, ERROR_CODES, PROTOCOL_VERSION, SERVICE_NAME } from "@orrery/shared"
import type { AbstractAgent } from "@ag-ui/client"
import type { HarnessConfig } from "../config"

export function createApp(config: HarnessConfig): Hono {
  const agents: Record<string, AbstractAgent> = {
    // `default` is the transport probe. It stays registered even once the lead
    // agent works, so a transport regression can always be told apart from an
    // agent regression.
    default: new EchoAgent(),
  }

  const leadRuntime = tryCreateLeadRuntime(config)
  if (leadRuntime) agents.lead = new LeadAgent(leadRuntime)

  const runtime = new CopilotRuntime({
    agents,
    // One local user, one machine, and every route already behind a bearer
    // token on a loopback-only socket. Without this the runtime refuses to
    // list or clear threads and warns on every boot.
    threads: { access: "open" },
  })

  const copilot = createCopilotHonoHandler({
    runtime,
    basePath: COPILOT_BASE_PATH,
    // Authorization header carries the token, so no cookies and no credentials.
    cors: { origin: config.allowedOrigins, credentials: false },
  })

  const app = new Hono()

  // Unauthenticated on purpose: the Rust shell polls this before it shows the
  // window, and it does not hold the token until the handshake lands.
  app.get("/health", (c) =>
    c.json({
      status: "ok",
      service: SERVICE_NAME,
      version: "0.0.0",
      protocol: PROTOCOL_VERSION,
    }),
  )

  app.use(`${COPILOT_BASE_PATH}/*`, bearerGuard(config.token))
  app.route("/", copilot)

  return app
}

function bearerGuard(token: string) {
  const expected = digest(token)
  return async (c: Context, next: Next): Promise<Response | void> => {
    // Preflight never carries Authorization.
    if (c.req.method === "OPTIONS") return next()

    const header = c.req.header("authorization")
    const supplied = header?.startsWith("Bearer ") ? header.slice(7) : undefined
    if (!supplied || !digestEquals(supplied, expected)) {
      return c.json(
        { code: ERROR_CODES.SIDECAR_UNAUTHORIZED, message: "missing or invalid bearer token" },
        401,
      )
    }
    return next()
  }
}

/** Hashing first keeps the comparison from leaking the token's length. */
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest()
}

function digestEquals(value: string, expected: Buffer): boolean {
  const actual = digest(value)
  return timingSafeEqual(actual, expected)
}
