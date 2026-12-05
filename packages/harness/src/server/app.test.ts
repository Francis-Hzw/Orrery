import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { emptyCheckpoint } from "@langchain/langgraph"
import { createApp } from "./app"
import { ContextStore } from "../context/store"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import { ERROR_CODES } from "@orrery/shared"
import packageInfo from "../../package.json" with { type: "json" }
import type { HarnessConfig } from "../config"

/**
 * The sweep below cannot clean up after itself: the app it creates still holds
 * both databases open, and Windows refuses to delete a file with an open handle.
 * Rather than pretend, the leftovers are handed to the next run - and only the
 * ones older than an hour, so a second `pnpm test` running in parallel never
 * deletes a fixture the first is still using.
 */
function sweepStaleFixtures(): void {
  const cutoff = Date.now() - 60 * 60 * 1000

  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith("orrery-delete-")) continue
    const path = join(tmpdir(), name)
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true })
    } catch {
      // A directory that will not delete is somebody else's in-flight fixture.
    }
  }
}

const TOKEN = "test-token-abcdef"
const RUN_PATH = "/copilotkit/agent/default/run"

function config(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    tokenEphemeral: false,
    allowedOrigins: ["http://localhost:1420", "tauri://localhost"],
    dataDir: ".orrery",
    workspaceRoots: [process.cwd()],
    supervised: false,
    ...overrides,
  }
}

function runBody(text: string): string {
  return JSON.stringify({
    threadId: "t-app",
    runId: "r-app",
    state: {},
    messages: [{ id: "m1", role: "user", content: text }],
    tools: [],
    context: [],
    forwardedProps: {},
  })
}

const app = createApp(config())

describe("workspace API", () => {
  it("switches the running service without changing health or accepting invalid/unauthenticated requests", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orrery-workspace-api-")))
    const a = join(root, "A"), b = join(root, "B")
    mkdirSync(a); mkdirSync(b)
    const service = createApp(config({ dataDir: join(root, "data"), workspaceRoots: [a] }))
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
    const select = (workspace: unknown, authenticated = true) => service.request("/api/workspace", { method: "POST", headers: authenticated ? headers : { "content-type": "application/json" }, body: JSON.stringify({ workspace }) })
    const current = async () => (await (await service.request("/api/threads", { headers })).json() as { workspace: string }).workspace
    try {
      const health = await (await service.request("/health")).json()
      expect((await select(b, false)).status).toBe(401)
      expect(await current()).toBe(a)
      expect((await select(b)).status).toBe(200)
      expect(await current()).toBe(b)
      for (const invalid of [null, "", "relative", join(root, "absent")]) expect((await select(invalid)).status).toBe(400)
      expect(await current()).toBe(b)
      await service.request("/api/maintenance", { method: "POST", headers, body: JSON.stringify({ enabled: true }) })
      expect((await select(a)).status).toBe(409)
      expect(await current()).toBe(b)
      expect(await (await service.request("/health")).json()).toEqual(health)
    } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }) }
  })
})

describe("search settings status", () => {
  it("requires authentication", async () => {
    expect((await app.request("/api/search-config")).status).toBe(401)
  })
  it("reports safe status without credentials or custom addresses", async () => {
    vi.stubEnv("ORRERY_SEARCH_ENABLED", "1")
    vi.stubEnv("ORRERY_SEARCH_PROVIDER", "tavily")
    vi.stubEnv("TAVILY_API_KEY", "fixture-private-search-key")
    vi.stubEnv("TAVILY_SEARCH_URL", "https://private-search.test/search")
    try {
      const response = await app.request("/api/search-config", { headers: { authorization: `Bearer ${TOKEN}` } })
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toEqual({ provider: "tavily", enabled: true, configured: true, customEndpoint: true, error: null })
      expect(JSON.stringify(body)).not.toMatch(/fixture-private|private-search.test/)
    } finally { vi.unstubAllEnvs() }
  })
})

describe("health", () => {
  it("answers without a token so the Rust shell can poll before handoff", async () => {
    const response = await app.request("/health")

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      service: "orrery-harness",
      version: packageInfo.version,
      protocol: 1,
    })
  })
})

describe("bearer guard", () => {
  it("rejects a missing Authorization header", async () => {
    const response = await app.request(RUN_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: runBody("hi"),
    })

    expect(response.status).toBe(401)
    const body = (await response.json()) as { code: string }
    expect(body.code).toBe(ERROR_CODES.SIDECAR_UNAUTHORIZED)
  })

  it("rejects a wrong token", async () => {
    const response = await app.request(RUN_PATH, {
      method: "POST",
      headers: { authorization: "Bearer not-the-token", "content-type": "application/json" },
      body: runBody("hi"),
    })

    expect(response.status).toBe(401)
  })

  it("rejects a raw token sent without the Bearer scheme", async () => {
    const response = await app.request(RUN_PATH, {
      method: "POST",
      headers: { authorization: TOKEN, "content-type": "application/json" },
      body: runBody("hi"),
    })

    expect(response.status).toBe(401)
  })
})

describe("AG-UI run over the mounted runtime", () => {
  it("streams the event sequence end to end with a valid token", async () => {
    const response = await app.request(RUN_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: runBody("hello orrery"),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")

    const stream = await response.text()
    const events = stream
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; delta?: string })

    expect(events[0]?.type).toBe("RUN_STARTED")
    expect(events.at(-1)?.type).toBe("RUN_FINISHED")

    const deltas = events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
    expect(deltas.length).toBeGreaterThan(1)
    expect(deltas.map((event) => event.delta).join("")).toBe("hello orrery")
  })
})

describe("CORS allowlist", () => {
  it("echoes an allowlisted dev origin", async () => {
    const response = await app.request(RUN_PATH, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:1420", "access-control-request-method": "POST" },
    })

    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:1420")
  })

  it("echoes the Tauri webview origin that only exists in the packaged app", async () => {
    const response = await app.request(RUN_PATH, {
      method: "OPTIONS",
      headers: { origin: "tauri://localhost", "access-control-request-method": "POST" },
    })

    expect(response.headers.get("access-control-allow-origin")).toBe("tauri://localhost")
  })

  it("does not echo an origin that was never allowlisted", async () => {
    const response = await app.request(RUN_PATH, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    })

    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })
})

describe("checkpoint timeline", () => {
  const auth = { authorization: `Bearer ${TOKEN}` }

  it("is guarded, because a step preview is the user's own conversation", async () => {
    const list = await app.request("/api/threads/t-x/checkpoints")
    expect(list.status).toBe(401)

    const detail = await app.request("/api/threads/t-x/checkpoints/1")
    expect(detail.status).toBe(401)

    const arm = await app.request("/api/threads/t-x/resume-point", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: "1" }),
    })
    expect(arm.status).not.toBe(200)
  })

  it("refuses an id that is not an id, rather than passing it to SQL", async () => {
    const response = await app.request("/api/threads/%20%2F..%2F..%2Fetc/checkpoints", { headers: auth })
    expect(response.status).toBe(400)

    const long = "a".repeat(300)
    expect((await app.request(`/api/threads/${long}/checkpoints`, { headers: auth })).status).toBe(400)
  })

  it("answers 404 for a checkpoint this thread does not have", async () => {
    const response = await app.request("/api/threads/t-none/checkpoints/nope", { headers: auth })
    expect(response.status).toBe(404)
  })

  it("lists empty rather than failing when nothing is durable", async () => {
    // The sidebar must still open when the checkpoint database would not.
    const blocker = createApp(config({ dataDir: process.execPath }))
    const list = await blocker.request("/api/threads/t-x/checkpoints", { headers: auth })

    expect(list.status).toBe(200)
    await expect(list.json()).resolves.toMatchObject({ checkpoints: [] })
  })

  it("will not arm a fork from another thread's checkpoint", async () => {
    // Pointing A at B's step would run A with B's conversation state loaded:
    // a silent import of someone else's context, so it is refused, not ignored.
    const response = await app.request("/api/threads/t-a/resume-point", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: "019e-not-real" }),
    })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ accepted: false })
  })

  it("rejects a body that is not the shape it needs", async () => {
    const notJson = await app.request("/api/threads/t-a/resume-point", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "checkpointId=1",
    })
    expect(notJson.status).toBe(400)

    const wrongType = await app.request("/api/threads/t-a/resume-point", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: 42 }),
    })
    expect(wrongType.status).toBe(400)
  })
})

describe("the provider list the settings panel reads", () => {
  const auth = { authorization: `Bearer ${TOKEN}` }

  it("is guarded", async () => {
    expect((await app.request("/api/providers")).status).toBe(401)
  })

  it("offers only vendors that are registered, each with its own key name", async () => {
    const response = await app.request("/api/providers", { headers: auth })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      active: string
      model: string
      toolCallingDeclared: boolean
      protocol: string | null
      providers: Array<{
        id: string
        label: string
        keyEnv: string
        baseUrlEnv: string | null
        defaultModel: string
        protocolEnv: string | null
        protocols: string[]
        endpointRequired: boolean
      }>
    }

    expect(body.providers.length).toBeGreaterThan(0)
    // The panel writes the credential under whatever name it reads here, so a
    // missing keyEnv would leave it guessing - which is how a UI ends up
    // storing a key under a variable the harness never looks at.
    for (const provider of body.providers) {
      expect(provider.id).toBeTruthy()
      expect(provider.label).toBeTruthy()
      expect(provider.keyEnv).toMatch(/^[A-Z0-9_]+$/)
      // Either a default to fall back on, or the profile says out loud that it
      // has none. An empty `defaultModel` that is not marked required is the
      // shape a silent SDK default gets shipped as.
      expect(provider.defaultModel.length > 0 || provider.endpointRequired).toBe(true)
      // A dialect list is only meaningful if the panel is told which variable
      // holds the choice; offering the list without a name would write nowhere.
      expect(provider.protocols.length === 0 || provider.protocolEnv !== null).toBe(true)
    }
    const custom = body.providers.find((provider) => provider.id === "custom")
    expect(custom).toMatchObject({
      protocolEnv: "ORRERY_CUSTOM_PROTOCOL",
      protocols: ["openai", "anthropic"],
      endpointRequired: true,
      defaultModel: "",
    })
    expect(body.providers.map((provider) => provider.id)).toContain(body.active)
    // Each vendor names its own endpoint variable, so configuring a gateway
    // never writes into another vendor's variable - and a vendor with no
    // override at all would report null rather than a field that does nothing.
    expect(body.providers.find((provider) => provider.id === "deepseek")?.baseUrlEnv).toBe("DEEPSEEK_BASE_URL")
    expect(body.providers.find((provider) => provider.id === "openai")?.baseUrlEnv).toBe("OPENAI_BASE_URL")
    expect(body.model).toBe("deepseek-v4-flash")
    expect(body.toolCallingDeclared).toBe(false)
    // A vendor that speaks one dialect reports no dialect, so the form cannot
    // render a switch that writes a variable nothing reads.
    expect(body.protocol).toBeNull()
  })

  it("reports the requested name, not the installed one, when they differ", async () => {
    // The point of the endpoint is that the panel can show an unregistered
    // vendor as the problem it is instead of quietly selecting another.
    vi.stubEnv("ORRERY_PROVIDER", "not-installed-vendor")

    try {
      const typed = createApp(config())
      const response = await typed.request("/api/providers", { headers: auth })
      const body = (await response.json()) as {
        active: string
        providers: Array<{ id: string }>
      }

      // Resolved per request, so the stub has to still be in place here: an app
      // that froze its provider at construction would answer this with the
      // installed vendor and the panel would have nothing to warn about.
      expect(body.active).toBe("not-installed-vendor")
      expect(body.providers.map((provider) => provider.id)).not.toContain(body.active)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("context stats endpoint", () => {
  const auth = { authorization: `Bearer ${TOKEN}` }

  it("is guarded: the numbers describe what this machine read", async () => {
    expect((await app.request("/api/threads/t-x/context")).status).toBe(401)
  })

  it("refuses an id that is not an id", async () => {
    expect((await app.request("/api/threads/%20../context", { headers: auth })).status).toBe(400)
  })

  it("answers with every field, including the cost side", async () => {
    const response = await app.request("/api/threads/t-stats/context", { headers: auth })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      stats: {
        threadId: "t-stats",
        offloaded: expect.any(Number),
        tokensSaved: expect.any(Number),
        duplicateObservations: expect.any(Number),
        dereferences: expect.any(Number),
        blindWrites: expect.any(Number),
        stored: expect.any(Number),
        distilled: expect.any(Number),
        // The distiller's bill. Asserted here as part of the wire shape because the panel
        // reads these by name: a renamed field is the failure a packaged build shows as
        // `undefined` in a sentence, not as a build error.
        distillCalls: expect.any(Number),
        distillInputTokens: expect.any(Number),
        distillOutputTokens: expect.any(Number),
        distillUnreported: expect.any(Number),
        distillBy: expect.any(Array),
        distillPending: expect.any(Number),
        distillFailed: expect.any(Number),
        distillEstimatedInputTokens: expect.any(Number),
        latestViews: expect.any(Array),
      },
      modelUsage: {
        calls: expect.any(Number),
        inputTokens: expect.any(Number),
        outputTokens: expect.any(Number),
        unreported: expect.any(Number),
        byProducer: expect.any(Array),
      },
    })
  })

  it("says it has nothing to report rather than reporting zeroes", async () => {
    // A store that would not open and a conversation that wasted nothing are
    // different facts, and an all-zero body would let the first pass for the
    // second - which is exactly the claim this panel is built to make.
    const blocker = createApp(config({ dataDir: process.execPath }))
    const response = await blocker.request("/api/threads/t-x/context", { headers: auth })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("unavailable") })
  })
})

describe("thread listing endpoint", () => {
  // These titles are the user's own first messages, so this response is
  // content-bearing and must never be treated like /health.
  it("is guarded: no token, no thread titles", async () => {
    const missing = await app.request("/api/threads")
    expect(missing.status).toBe(401)

    const wrong = await app.request("/api/threads", { headers: { authorization: "Bearer nope" } })
    expect(wrong.status).toBe(401)
    const body = (await wrong.json()) as { code: string }
    expect(body.code).toBe(ERROR_CODES.SIDECAR_UNAUTHORIZED)
  })

  it("answers an authenticated request with a list and whether it is trustworthy", async () => {
    const response = await app.request("/api/threads", { headers: { authorization: `Bearer ${TOKEN}` } })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { threads: unknown[]; durable: boolean }
    expect(Array.isArray(body.threads)).toBe(true)
    // The flag has to be present even when the list is empty: an empty array
    // cannot tell "no conversations yet" from "history could not be read".
    expect(typeof body.durable).toBe("boolean")
  })

  it("answers preflight for its own origin, since the CopilotKit handler does not cover it", async () => {
    const allowed = await app.request("/api/threads", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:1420", "access-control-request-method": "GET" },
    })
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:1420")

    const rejected = await app.request("/api/threads", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
    })
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("says it is not durable when the checkpoint database could not be opened", async () => {
    // A path inside a file, so the open really fails rather than being mocked.
    const blocker = createApp(config({ dataDir: process.execPath }))
    const response = await blocker.request("/api/threads", { headers: { authorization: `Bearer ${TOKEN}` } })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ threads: [], durable: false })
  })
})

describe("the lead agent when the harness cannot answer", () => {
  it("names what is missing instead of leaving the page blank", async () => {
    // Stubbed rather than assumed: a machine with DEEPSEEK_API_KEY exported
    // would otherwise take the configured path, and the failure this guards -
    // an unregistered agent name, a React mount that throws, a white window -
    // is exactly what a fresh install hits.
    vi.stubEnv("DEEPSEEK_API_KEY", "")
    const noKey = createApp(config())
    vi.unstubAllEnvs()

    const response = await noKey.request("/copilotkit/agent/lead/run", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: runBody("你好"),
    })

    expect(response.status).toBe(200)
    const stream = await response.text()
    expect(stream).toContain("TEXT_MESSAGE_CONTENT")
    expect(stream).toContain("还没有配置模型 key")
  })

  it("says which knob to turn when the model cannot drive tools", async () => {
    // A gateway hosting a model the SDK has no profile for. What the user needs
    // is the one line that declares it, not "the harness failed to start" -
    // which would send them looking for a stack trace of a bug that does not
    // exist.
    vi.stubEnv("ORRERY_PROVIDER", "openai")
    vi.stubEnv("OPENAI_API_KEY", "test-key")
    vi.stubEnv("ORRERY_MODEL", "qwen3-coder")
    vi.stubEnv("ORRERY_MODEL_TOOL_CALLING", "")

    try {
      const gateway = createApp(config())
      const response = await gateway.request("/copilotkit/agent/lead/run", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: runBody("你好"),
      })

      const stream = await response.text()
      expect(stream).toContain("ORRERY_MODEL_TOOL_CALLING=1")
      expect(stream).not.toContain("没能完成启动")
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("deleting a conversation", () => {
  const auth = { authorization: `Bearer ${TOKEN}` }
  const ckptConfig = (threadId: string, checkpointId?: string) => ({
    configurable: {
      thread_id: threadId,
      checkpoint_ns: "",
      ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
    },
  })

  it("is guarded, since it is the one call here that cannot be undone", async () => {
    const response = await app.request("/api/threads/t-x", { method: "DELETE" })

    expect(response.status).toBe(401)
    const body = (await response.json()) as { code: string }
    expect(body.code).toBe(ERROR_CODES.SIDECAR_UNAUTHORIZED)
  })

  it("refuses an id that is not an id", async () => {
    const response = await app.request("/api/threads/%20..", { method: "DELETE", headers: auth })
    expect(response.status).toBe(400)
  })

  it("answers 404 when nothing was ever stored under that id", async () => {
    const response = await app.request("/api/threads/t-nothing-here", { method: "DELETE", headers: auth })

    // Not a silent 200: a sidebar bug that deletes the wrong id would otherwise
    // report success for a conversation that is still on disk.
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({ removed: false, conclusions: 0, runsAborted: 0 })
  })

  it("refuses rather than half-deleting when a database would not open", async () => {
    const blocker = createApp(config({ dataDir: process.execPath }))
    const response = await blocker.request("/api/threads/t-x", { method: "DELETE", headers: auth })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("unavailable") })
  })

  it("sweeps the checkpoints and the offloaded bodies together", async () => {
    sweepStaleFixtures()
    const dir = mkdtempSync(join(tmpdir(), "orrery-delete-"))
    const thread = "t-delete-me"

    const saver = NodeSqliteSaver.fromFilePath(join(dir, "checkpoints.sqlite"))
    const checkpoint = { ...emptyCheckpoint(), id: "0100" }
    await saver.put(ckptConfig(thread), checkpoint, { step: 3, source: "loop", parents: {} }, {})
    await saver.putWrites(ckptConfig(thread, "0100"), [["marker", "bye"]], "task-1")
    saver.close()

    const store = ContextStore.fromFilePath(join(dir, "context.sqlite"))
    store.upsert({
      threadId: thread,
      kind: "tool-result",
      producer: "lead",
      title: "read_file src/a.ts",
      summary: "240 行",
      body: "the file contents kept out of the window",
      tokensBody: 12,
    })
    store.record({ threadId: thread, runId: "r", kind: "offload", detail: { tokens: 12 } })
    store.close()

    const target = createApp(config({ dataDir: dir }))
    const response = await target.request(`/api/threads/${thread}`, { method: "DELETE", headers: auth })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      threadId: thread,
      removed: true,
      conclusions: 1,
      // Nothing was in flight: the abort path has its own tests, and reaching
      // it from here would need a provider key in the harness's own process.
      runsAborted: 0,
      runsUnsettled: 0,
    })

    // Verified through new connections rather than the ones that did the
    // deleting: a sweep only visible to the current handle is still on disk
    // when the sidecar restarts, which is the only restart that matters here.
    const reopenedSaver = NodeSqliteSaver.fromFilePath(join(dir, "checkpoints.sqlite"))
    expect(reopenedSaver.listThreadIds()).not.toContain(thread)
    reopenedSaver.close()

    const reopenedStore = ContextStore.fromFilePath(join(dir, "context.sqlite"))
    expect(reopenedStore.count(thread)).toBe(0)
    expect(reopenedStore.stats(thread)).toMatchObject({ offloaded: 0, stored: 0 })
    reopenedStore.close()

    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // `target` never closes its handles, so Windows can keep the directory
      // alive. Temp garbage is a cheaper outcome than a flaky suite, and the
      // next run sweeps it once it is old enough to be certainly abandoned.
    }
  })

  it("sweeps only fixtures that are certainly abandoned", () => {
    const young = mkdtempSync(join(tmpdir(), "orrery-delete-"))
    const old = mkdtempSync(join(tmpdir(), "orrery-delete-"))
    writeFileSync(join(young, "keep.txt"), "still in use")
    writeFileSync(join(old, "gone.txt"), "abandoned")

    const when = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(old, when, when)

    sweepStaleFixtures()

    // A second `pnpm test` in parallel is the case that has to survive: deleting
    // its fresh fixture would fail a run that did nothing wrong.
    expect(existsSync(join(young, "keep.txt"))).toBe(true)
    expect(existsSync(join(old, "gone.txt"))).toBe(false)

    rmSync(young, { recursive: true, force: true })
    rmSync(old, { recursive: true, force: true })
  })
})
