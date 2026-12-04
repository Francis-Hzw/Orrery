import { createHash, timingSafeEqual } from "node:crypto"
import { CopilotRuntime } from "@copilotkit/runtime/v2"
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono"
import { Hono } from "hono"
import packageInfo from "../../package.json" with { type: "json" }
import { cors } from "hono/cors"
import type { Next } from "hono"
import type { Context } from "hono"
import { EchoAgent } from "../agents/echo"
import { LeadAgent } from "../agents/lead-agent"
import { resolveDataDir } from "../config"
import { tryCreateHarness } from "../graph/bootstrap"
import { providerList } from "../models/registry"
import { loadTeam, saveTeam, teamFilePath } from "../team/config"
import type { LeadUnavailability } from "../graph/bootstrap"
import type { LeadRuntime } from "../graph/lead"
import { ResumePoints } from "./resume-points"
import { LiveRuns } from "./live-runs"
import { historyMessages } from "./history"
import { CheckpointBackedRunner } from "./runner"
import { API_BASE_PATH, COPILOT_BASE_PATH, ERROR_CODES, PROTOCOL_VERSION, SERVICE_NAME } from "@orrery/shared"
import type { ThreadDeleteResponse } from "@orrery/shared"
import type { AbstractAgent } from "@ag-ui/client"
import type { HarnessConfig } from "../config"

/**
 * What the user reads when the harness has no agent to answer with.
 *
 * Kept as one map from the cause code rather than prose at the throw site, so a
 * missing key, an unwritable data directory and a failed startup are not
 * collapsed into one unhelpful "agent unavailable".
 *
 * The section names here are the ones the left rail actually shows. They used to
 * send someone to 「配置」, which the redesign renamed - and a message pointing at
 * a control that is not there is worse than no message, because it teaches the
 * user that the app lies.
 */
const SETUP_MESSAGES: Record<LeadUnavailability, string> = {
  "no-provider-key":
    "还没有配置模型 key，所以我无法回答。请在「工作台设置」里填上该供应商的 API key 并保存，保存后 harness 会自动重启。",
  "unknown-provider":
    "ORRERY_PROVIDER 指向了一个没有注册的模型供应商，所以我无法回答。请在「工作台设置」里改回可用的一个；名单也写在 logs/sidecar.log 里。",
  "provider-needs-configuration":
    "这个供应商没有可以兜底的默认值，必填项还空着，所以我无法回答。请在「工作台设置」里补上接口地址和模型 id（选 Anthropic 协议时，地址写到 /anthropic 那一层、结尾不要带 /v1）；到底缺哪一项，变量名写在 logs/sidecar.log 里。保存后 harness 会自动重启。",
  "model-cannot-drive-tools":
    "当前选的模型不能驱动工具（或它的 endpoint 没有公开能力信息），所以我无法回答。请在「工作台设置」里勾上「该接口支持工具调用」（ORRERY_MODEL_TOOL_CALLING=1），或换一个模型。",
  "no-context-store":
    "外置上下文存储没能打开，所以我无法回答。这通常是应用数据目录不可写或被其它进程占用，请检查后重启应用。",
  "startup-failed":
    "harness 没能完成启动，所以我无法回答。原因写在应用数据目录下的 logs/sidecar.log 里。",
}

/**
 * A lead agent that cannot answer anything, but still answers.
 *
 * The alternative is an unregistered agent name, and that is a blank window:
 * the failure is invisible, the sidebar never mounts, and the one screen that
 * could fix it is unreachable. Streaming a sentence that names the missing part
 * keeps every other feature of the app - history, checkpoints, the settings
 * panel - on screen while it is being fixed.
 */
function unavailableRuntime(reason: LeadUnavailability): LeadRuntime {
  const message = SETUP_MESSAGES[reason]

  return async function* () {
    yield { kind: "text", delta: message }
  }
}

export function createApp(config: HarnessConfig): Hono & { dispose: () => Promise<void> } {
  const agents: Record<string, AbstractAgent> = {
    // `default` is the transport probe. It stays registered even once the lead
    // agent works, so a transport regression can always be told apart from an
    // agent regression.
    default: new EchoAgent(),
  }

  const {
    lead: leadRuntime,
    leadUnavailable,
    listThreads,
    messageLog,
    pendingInterrupts,
    removeThread,
    contextStats,
    modelUsage,
    durable,
    checkpoints,
    dispose,
  } = tryCreateHarness(config)
  const resumePoints = new ResumePoints()
  const liveRuns = new LiveRuns()
  // Registered even when the harness could not build an agent. The webview binds
  // to `lead` by name, and CopilotKit throws during mount when that name is
  // missing - which a fresh install hit as a blank window, because the panel for
  // entering the missing key lives inside the page that could not render.
  agents.lead = new LeadAgent(
    leadRuntime ?? unavailableRuntime(leadUnavailable ?? "startup-failed"),
    resumePoints,
    liveRuns,
  )

  const runtime = new CopilotRuntime({
    agents,
    // Chosen conversations are replayed from the checkpoint when the shipped
    // runner has nothing in memory - see `CheckpointBackedRunner`. Only `connect`
    // is ours; run/stop/isRunning still come from `InMemoryAgentRunner`.
    runner: new CheckpointBackedRunner(async (threadId) => {
      const [log, interrupts] = await Promise.all([messageLog(threadId), pendingInterrupts(threadId)])

      return { messages: historyMessages(log), interrupts }
    }),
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

  const app = Object.assign(new Hono(), { dispose: async () => { await dispose?.() } })

  // Unauthenticated on purpose: the Rust shell polls this before it shows the
  // window, and it does not hold the token until the handshake lands.
  app.get("/health", (c) =>
    c.json({
      status: "ok",
      service: SERVICE_NAME,
      version: packageInfo.version,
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
  // `workspace` is the root being served now; each thread also carries the one
  // it was born in, so the sidebar can group them without guessing.
  app.get(`${API_BASE_PATH}/threads`, async (c) =>
    c.json({ threads: await listThreads(), durable, workspace: config.workspaceRoots[0] ?? "" }),
  )

  /*
   * Deleting a conversation stops its in-flight turn first and only then sweeps
   * both databases - the checkpoints, and the bodies the context manager cached
   * off them. The order is the point: a run that is still writing would
   * checkpoint the conversation straight back, and the user would watch a row
   * they had just deleted reappear on its own.
   *
   * Whether anything was there decides the status. Reporting success for an id
   * that never existed would let a sidebar bug pointed at the wrong thread pass
   * for a working delete.
   */
  app.delete(`${API_BASE_PATH}/threads/:threadId`, async (c) => {
    const threadId = c.req.param("threadId")
    if (!isIdentifier(threadId)) return c.json({ error: "thread id is not well formed" }, 400)

    // No half deletes. With either handle missing the sweep cannot be completed,
    // and removing one side would clear the list while leaving the content the
    // user just asked to have gone.
    if (!removeThread) {
      return c.json({ error: "a conversation database is unavailable, so nothing was deleted" }, 503)
    }

    const stopped = await liveRuns.abortThread(threadId)
    const deleted = await removeThread(threadId)
    const report: ThreadDeleteResponse = {
      ...deleted,
      runsAborted: stopped.aborted,
      runsUnsettled: stopped.unsettled,
    }

    // A turn that was in flight counts as something being here: the user is
    // watching it stream, and "no stored conversation" would read as the button
    // failing when it just stopped their run.
    if (!deleted.removed && stopped.aborted === 0) {
      return c.json({ error: "no stored conversation with that id", ...report }, 404)
    }

    return c.json(report)
  })

  /*
   * The vendor list, for the settings panel. Read-only and no secrets in it, but
   * guarded like everything else: which providers a machine has registered, and
   * which one it is pointed at, describes what someone configured.
   *
   * The panel reads this instead of shipping its own list, so a provider can
   * only ever be selected if the harness actually knows how to build it.
   */
  app.get(`${API_BASE_PATH}/providers`, (c) => c.json(providerList()))

  /*
   * The collaboration team, as one JSON document in the data directory.
   *
   * `GET` cannot fail: no file means the shipped defaults with
   * `configured: false`, and a file this build cannot understand comes back as
   * the defaults plus an `error` naming why - with its bytes left alone. A
   * settings screen that errors is a screen the operator cannot fix anything
   * from, and a screen that "helpfully" resets is one that deletes a team the
   * moment it is opened.
   *
   * `POST` is where the refusing happens, before anything is written: every
   * problem comes back as a line naming its field, because a window with five
   * expert rows has to know which row to turn red.
   */
  app.get(`${API_BASE_PATH}/team`, (c) => c.json(loadTeam(teamFilePath(resolveDataDir(config)))))

  app.post(`${API_BASE_PATH}/team`, async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    if (body === null) return c.json({ ok: false, errors: ["请求体不是一段 JSON"] }, 400)

    const result = saveTeam(teamFilePath(resolveDataDir(config)), body)
    return c.json(result, result.ok ? 200 : 400)
  })

  /*
   * The context manager's own books, per conversation. Per thread on purpose:
   * every number in here is a claim about one conversation, and a global total
   * would let a long session hide what the one on screen cost.
   */
  app.get(`${API_BASE_PATH}/threads/:threadId/context`, async (c) => {
    const threadId = c.req.param("threadId")
    if (!isIdentifier(threadId)) return c.json({ error: "thread id is not well formed" }, 400)

    if (!contextStats) {
      return c.json({ error: "the context store is unavailable, so there is nothing to report" }, 503)
    }

    return c.json({
      stats: contextStats(threadId),
      modelUsage: modelUsage === null ? null : await modelUsage(threadId),
    })
  })

  /*
   * Time travel. Listing steps reads only the metadata column, and the state of
   * one step is deserialised on request: a long session has a checkpoint per
   * superstep, and each blob holds the whole message list up to that point, so
   * building a timeline out of full states would be quadratic in bytes read.
   */
  app.get(`${API_BASE_PATH}/threads/:threadId/checkpoints`, async (c) => {
    const threadId = c.req.param("threadId")
    if (!isIdentifier(threadId)) return c.json({ error: "thread id is not well formed" }, 400)

    return c.json({ checkpoints: await checkpoints.list(threadId) })
  })

  app.get(`${API_BASE_PATH}/threads/:threadId/checkpoints/:checkpointId`, async (c) => {
    const threadId = c.req.param("threadId")
    const checkpointId = c.req.param("checkpointId")
    if (!isIdentifier(threadId) || !isIdentifier(checkpointId)) {
      return c.json({ error: "thread or checkpoint id is not well formed" }, 400)
    }

    const state = await checkpoints.read(threadId, checkpointId)
    if (!state) return c.json({ error: "no such checkpoint for this thread" }, 404)

    return c.json({ state })
  })

  /*
   * Read rather than remembered by the client: a fork point is consumed by the
   * next run, so a banner that only knew what the user last clicked would go on
   * claiming the thread is anchored after it already continued from the tip.
   */
  app.get(`${API_BASE_PATH}/threads/:threadId/resume-point`, (c) => {
    const threadId = c.req.param("threadId")
    if (!isIdentifier(threadId)) return c.json({ error: "thread id is not well formed" }, 400)

    return c.json({ threadId, checkpointId: resumePoints.peek(threadId) ?? null, accepted: true })
  })

  /*
   * Arming a fork is refused when the checkpoint does not belong to the thread
   * named. Without that check, pointing thread A at thread B's step would run A
   * with B's conversation state loaded - a silent import of someone else's
   * context, which is the same class of mistake the context store guards against.
   */
  app.post(`${API_BASE_PATH}/threads/:threadId/resume-point`, async (c) => {
    const threadId = c.req.param("threadId")
    if (!isIdentifier(threadId)) return c.json({ error: "thread id is not well formed" }, 400)

    const body = (await c.req.json().catch(() => undefined)) as { checkpointId?: unknown } | undefined
    if (body === undefined) return c.json({ error: "expected a JSON body with checkpointId" }, 400)

    // null clears the point, so a mis-click can be undone without forking.
    if (body.checkpointId === null) {
      resumePoints.set(threadId, null)
      return c.json({ threadId, checkpointId: null, accepted: true })
    }

    if (typeof body.checkpointId !== "string" || !isIdentifier(body.checkpointId)) {
      return c.json({ error: "checkpointId must be a string" }, 400)
    }

    if (!checkpoints.owns(threadId, body.checkpointId)) {
      return c.json(
        {
          threadId,
          checkpointId: null,
          accepted: false,
          reason: "that checkpoint does not belong to this thread",
        },
        403,
      )
    }

    resumePoints.set(threadId, body.checkpointId)
    return c.json({ threadId, checkpointId: body.checkpointId, accepted: true })
  })

  app.route("/", copilot)

  return app
}

/**
 * Ids in these routes are client-supplied and go into SQL, so they are
 * parameterised rather than interpolated - which is why this is a shape check
 * for sanity and not the actual injection defence. Bounding the length keeps a
 * 1 MB "thread id" from becoming a 1 MB query on a hot path.
 */
function isIdentifier(value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value)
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
