import { createHash, timingSafeEqual } from "node:crypto"
import { CopilotRuntime } from "@copilotkit/runtime/v2"
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono"
import { Hono } from "hono"
import { cors } from "hono/cors"
import type { Next } from "hono"
import type { Context } from "hono"
import { EchoAgent } from "../agents/echo"
import { LeadAgent } from "../agents/lead-agent"
import { tryCreateHarness } from "../graph/bootstrap"
import { API_BASE_PATH, COPILOT_BASE_PATH, ERROR_CODES, PROTOCOL_VERSION, SERVICE_NAME } from "@orrery/shared"
import type { AbstractAgent } from "@ag-ui/client"
import type { HarnessConfig } from "../config"

export function createApp(config: HarnessConfig): Hono {
  const agents: Record<string, AbstractAgent> = {
    // `default` is the transport probe. It stays registered even once the lead
    // agent works, so a transport regression can always be told apart from an
    // agent regression.
    default: new EchoAgent(),
  }

  const { lead: leadRuntime, listThreads, durable } = tryCreateHarness(config)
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

  /*
   * The sidebar's own endpoint, kept outside the CopilotKit mount on purpose:
   * the runtime's thread endpoints need a custom AgentRunner, and taking that
   * over would mean re-implementing run/connect/stop to list my own database.
   *
   * CORS is configured here as well as in the CopilotKit handler, which only
   * covers its own basePath. Without it the webview's preflight gets no answer
   * and the failure looks like the sidecar being down rather than like a
   * misconfigured header.
   */
  const allowed = (origin: string | undefined): string | null =>
    origin && config.allowedOrigins.includes(origin) ? origin : null

  app.use(
    `${API_BASE_PATH}/*`,
    cors({ origin: allowed, credentials: false, allowHeaders: ["Authorization", "Content-Type"] }),
  )
  app.use(`${API_BASE_PATH}/*`, bearerGuard(config.token))

  // `durable` is in the body, not inferred from an empty list: "you have no
  // conversations yet" and "the history could not be read" look identical in an
  // array and mean very different things to someone watching for lost work.
  app.get(`${API_BASE_PATH}/threads`, async (c) => c.json({ threads: await listThreads(), durable }))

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
