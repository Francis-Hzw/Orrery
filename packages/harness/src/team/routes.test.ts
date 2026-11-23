import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultTeam, ERROR_CODES, TEAM_CONFIG_VERSION } from "@orrery/shared"
import { createApp } from "../server/app"
import { teamFilePath } from "./config"
import type { HarnessConfig } from "../config"

/**
 * The HTTP surface of the team config - the part that decides whether the
 * settings window can tell an operator what is wrong.
 *
 * Each case asserts on the response body rather than the status alone, because a
 * 400 that says `invalid` is useless to a form with five expert rows on it.
 */
const TOKEN = "team-route-token"

function config(dataDir: string): HarnessConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    tokenEphemeral: false,
    allowedOrigins: ["http://localhost:1420"],
    dataDir,
    workspaceRoots: [process.cwd()],
    supervised: false,
  }
}

let dataDir: string
let app: ReturnType<typeof createApp>
const auth = { authorization: `Bearer ${TOKEN}` }

function enabledTeam() {
  const team = defaultTeam()
  team.enabled = true
  for (const expert of team.experts) expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
  return team
}

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "orrery-team-routes-"))
  app = createApp(config(dataDir))
})

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // Windows intermittently refuses a just-written temp directory (EPERM) while
    // something still holds a handle to it. app.test.ts documents the same
    // behaviour and sweeps leftovers on the next run; here the directory is a
    // temp one, and failing the suite over it would hide a real result.
  }
})

describe("/api/team", () => {
  it("is behind the same bearer token as the rest of /api", async () => {
    const response = await app.request("/api/team")

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toMatchObject({ code: ERROR_CODES.SIDECAR_UNAUTHORIZED })
  })

  it("answers with the shipped defaults when nothing has been saved", async () => {
    const response = await app.request("/api/team", { headers: auth })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      configured: false,
      team: { version: TEAM_CONFIG_VERSION, enabled: false, lead: { id: "helios" } },
    })
  })

  it("refuses an incomplete save and names the rows to fix", async () => {
    const response = await app.request("/api/team", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ ...defaultTeam(), enabled: true }),
    })

    expect(response.status).toBe(400)
    const body = (await response.json()) as { ok: boolean; errors: string[] }
    expect(body.ok).toBe(false)
    expect(body.errors.join("\n")).toMatch(/模型未指定/)
    for (const id of ["mercury", "terra", "saturn"]) expect(body.errors.join("\n")).toContain(id)
  })

  it("rejects a body that is not JSON rather than treating it as empty", async () => {
    const response = await app.request("/api/team", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "<html>nope</html>",
    })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ ok: false })
  })

  it("stores an accepted save and reads it back identically", async () => {
    const team = enabledTeam()

    const saved = await app.request("/api/team", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(team),
    })
    expect(saved.status).toBe(200)
    await expect(saved.json()).resolves.toMatchObject({ ok: true })

    const read = (await (await app.request("/api/team", { headers: auth })).json()) as { configured: boolean; team: unknown; error?: string }
    expect(read.configured).toBe(true)
    expect(read.team).toEqual(team)
    // Absent, not merely falsy: a clean read must not carry a complaint the UI
    // would then have to explain away.
    expect(read.error).toBeUndefined()

    // The file the next process start will read, at the path the helper claims.
    const stored = JSON.parse(readFileSync(teamFilePath(dataDir), "utf8")) as { lead: { id: string }; version: number }
    expect(stored.lead.id).toBe("helios")
    expect(stored.version).toBe(TEAM_CONFIG_VERSION)
  })
})
