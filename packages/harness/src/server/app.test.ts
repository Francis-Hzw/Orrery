import { describe, expect, it } from "vitest"
import { createApp } from "./app"
import { ERROR_CODES } from "@orrery/shared"
import type { HarnessConfig } from "../config"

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

describe("health", () => {
  it("answers without a token so the Rust shell can poll before handoff", async () => {
    const response = await app.request("/health")

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      service: "orrery-harness",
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
