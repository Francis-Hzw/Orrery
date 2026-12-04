import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AGENT_CAPABILITIES, TEAM_CONFIG_VERSION, defaultTeam, writesToDisk, type TeamConfig } from "@orrery/shared"
import { ContextStore } from "../context/store"
import { defaultToolRegistry } from "../tools"
import { FindingsLedger } from "../tools/findings"
import { loadTeam, saveTeam, teamFilePath, validateTeam } from "./config"

let tmpRoot: string
let file: string

function withTeam(change: (team: TeamConfig) => void): TeamConfig {
  const team = defaultTeam()
  change(team)
  return team
}

/** Drop a file into its own directory under the fixture root. */
function writeRaw(dir: string, text: string): string {
  const target = path.join(tmpRoot, dir, "team.json")
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, "utf8")
  return target
}

/** An enabled config that should pass, built from the shipped defaults. */
function enabledTeam(): TeamConfig {
  return withTeam((team) => {
    team.enabled = true
    for (const expert of team.experts) expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
  })
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-team-")))
  file = teamFilePath(tmpRoot)
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("the shipped defaults", () => {
  it("is a disabled team of one lead and three named experts", () => {
    const team = defaultTeam()

    expect(team.version).toBe(TEAM_CONFIG_VERSION)
    expect(team.enabled).toBe(false)
    expect(team.lead.id).toBe("helios")
    expect(team.experts.map((expert) => expert.id)).toEqual(["mercury", "terra", "saturn"])
    // No model is invented for someone else's quota: enabling is when the models
    // get chosen, and `null` says so instead of shipping a guess.
    expect(team.lead.model).toBeNull()
    expect(team.experts.every((expert) => expert.model === null)).toBe(true)
    expect(validateTeam(team)).toEqual([])
  })

  it("splits the team into one writer and two read-only scouts", () => {
    // The concurrency classes are derived from capabilities, never stored: a
    // stored flag is one more thing that can disagree with the tool list.
    const byName = new Map(defaultTeam().experts.map((expert) => [expert.id, writesToDisk(expert)]))

    expect(byName.get("terra")).toBe(true)
    expect(byName.get("mercury")).toBe(false)
    expect(byName.get("saturn")).toBe(false)
    expect(defaultTeam().experts.filter((expert) => expert.triggers.beforeDelivery).map((e) => e.id)).toEqual(["saturn"])
  })

  it("offers exactly the tools the registry can actually hand out", () => {
    // A capability name that matches no tool is a typo that reads as configured,
    // and a tool that exists but cannot be named here is a silent gap in the
    // feature. Both fail this test rather than surfacing at runtime.
    const store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
    const registered = defaultToolRegistry({ store, findings: new FindingsLedger(), search: { provider: "tavily", apiKey: "fixture-key", endpoint: "https://api.tavily.com/search" } })
      .list()
      .map((tool) => tool.name)

    for (const capability of AGENT_CAPABILITIES) {
      expect(registered, `capability ${capability} names no registered tool`).toContain(capability)
    }

    // The other direction, which is the one this file's own comment promised and did
    // not do: without it, adding a tool and never deciding whether an expert may hold
    // it passes every test and shows up as a capability the panel cannot offer.
    //
    // `respond_findings` is the deliberate exception, beside `consult_panel`: it is the
    // author's channel, not a capability. An expert grading a review it never received
    // would turn the delivery gate into a second opinion with no artifact behind it.
    const UNGRANTABLE = ["consult_panel", "respond_findings"]
    for (const name of registered) {
      if (UNGRANTABLE.includes(name)) continue
      expect(AGENT_CAPABILITIES, `tool ${name} is registered but grantable by nobody`).toContain(name)
    }
    expect(AGENT_CAPABILITIES).not.toContain("respond_findings")

    // `consult_panel` stays out on purpose: the panel is what the team replaces,
    // and an expert delegating to a second opinion system is a loop waiting to
    // happen. If it becomes citable, that decision should show up here first. It is
    // also the only tool left out of the list above, so it is named rather than
    // absorbed into the loop by a future "just make it grantable" edit.
    expect(AGENT_CAPABILITIES).not.toContain("consult_panel")
    expect(defaultToolRegistry({ store }).list().map((tool) => tool.name)).not.toContain("report_findings")
    store.close()
  })
})

describe("validateTeam", () => {
  it("refuses to switch collaboration on without naming the models", () => {
    const errors = validateTeam({ ...defaultTeam(), enabled: true })

    expect(errors.length).toBeGreaterThan(0)
    // Named by expert id, because the panel has rows to mark red rather than a
    // single field to blame.
    for (const id of ["mercury", "terra", "saturn"]) {
      expect(errors.join("\n")).toContain(id)
    }
    expect(errors.join("\n")).toMatch(/模型未指定/)
  })

  it("accepts an enabled team once every active expert has a model", () => {
    expect(validateTeam(enabledTeam())).toEqual([])
  })

  it("insists on someone to review before delivery", () => {
    const team = enabledTeam()
    team.experts = team.experts.map((expert) => ({ ...expert, triggers: { ...expert.triggers, beforeDelivery: false } }))

    expect(validateTeam(team).join("\n")).toMatch(/交付前审查/)
  })

  it("refuses a second reviewer, because two opinions in a row have no merge order", () => {
    const team = enabledTeam()
    team.experts[1] = { ...team.experts[1]!, triggers: { onDemand: true, beforeDelivery: true } }

    expect(validateTeam(team).join("\n")).toMatch(/只能有一个/)
  })

  it("refuses an enabled expert that can never be reached", () => {
    const team = enabledTeam()
    team.experts[0] = { ...team.experts[0]!, triggers: { onDemand: false, beforeDelivery: false } }

    expect(validateTeam(team).join("\n")).toMatch(/等于没启用/)
  })

  it("refuses an expert whose persona is blank", () => {
    const team = enabledTeam()
    team.experts[0] = { ...team.experts[0]!, persona: "   " }

    expect(validateTeam(team).join("\n")).toMatch(/职责提示词为空/)
  })

  it("keeps ids unique across the lead and the experts", () => {
    const team = enabledTeam()
    team.experts[0] = { ...team.experts[0]!, id: "helios" }

    expect(validateTeam(team).join("\n")).toMatch(/重复/)
  })

  it("refuses a provider that is not registered, and lists what is", () => {
    const team = enabledTeam()
    team.experts[0] = { ...team.experts[0]!, model: { provider: "gruick-ai", model: "x-1" } }

    const errors = validateTeam(team).join("\n")
    expect(errors).toMatch(/gruick-ai/)
    expect(errors).toMatch(/deepseek/)
  })

  it("holds an expert model to the same two rules as the lead's", () => {
    const selector = enabledTeam()
    selector.experts[0] = { ...selector.experts[0]!, model: { provider: "deepseek", model: "openai/gpt-x" } }
    // A `/` in a model id is a provider selector, and accepting it would let the
    // team choose a destination - the one thing the delegation risk floor assumes
    // it cannot do.
    expect(validateTeam(selector).join("\n")).toMatch(/provider selector|供应商选择器/)

    const retired = enabledTeam()
    retired.experts[1] = { ...retired.experts[1]!, model: { provider: "deepseek", model: "deepseek-chat" } }
    expect(validateTeam(retired).join("\n")).toMatch(/retired/)
  })

  it("rejects a capability the harness does not know", () => {
    const team = enabledTeam()
    // Not reachable through the type, which is the point: the JSON from a POST
    // or a hand-edited file has no compiler in front of it.
    ;(team.experts[0]!.capabilities as string[]).push("rm_rf")

    expect(validateTeam(team).join("\n")).toMatch(/capabilities/)
  })
})

describe("saveTeam and loadTeam", () => {
  it("returns the shipped defaults when nothing has been saved", () => {
    const fresh = loadTeam(path.join(tmpRoot, "nothing-here", "team.json"))

    expect(fresh).toMatchObject({ configured: false })
    expect(fresh.team).toEqual(defaultTeam())
    expect(fresh.error).toBeUndefined()
  })

  it("writes only what it would accept, and reads back the same document", () => {
    const target = path.join(tmpRoot, "round-trip", "team.json")
    const team = enabledTeam()

    expect(saveTeam(target, team)).toMatchObject({ ok: true })
    expect(fs.existsSync(`${target}.tmp`)).toBe(false)
    expect(loadTeam(target)).toMatchObject({ configured: true, team })

    const refused = saveTeam(target, { ...team, enabled: true, experts: [] })
    expect(refused).toMatchObject({ ok: false })
    // The refused save left the accepted one standing.
    expect(loadTeam(target).team.experts.length).toBe(3)
  })

  it("keeps the bytes it cannot read, and says so", () => {
    const raw = "{ this is not json, and it is somebody's config\n"
    const target = writeRaw("corrupt", raw)

    const loaded = loadTeam(target)

    expect(loaded.configured).toBe(false)
    expect(loaded.error).toMatch(/不是合法 JSON/)
    expect(fs.readFileSync(target, "utf8")).toBe(raw)
  })

  it("refuses a newer version rather than guessing at it", () => {
    const target = writeRaw("future", JSON.stringify({ ...defaultTeam(), version: TEAM_CONFIG_VERSION + 1 }))

    const loaded = loadTeam(target)

    expect(loaded.configured).toBe(false)
    expect(loaded.error).toMatch(/version/)
    // Unchanged: a version this build does not understand must not be rewritten
    // in the shape it guessed.
    expect(JSON.parse(fs.readFileSync(target, "utf8")).version).toBe(TEAM_CONFIG_VERSION + 1)
  })

  it("loads a saved team that has since become wrong, and reports it as editable", () => {
    // A provider can stop being registered after the file was written. Discarding
    // the document then would delete the row the operator needs in order to fix
    // it, so the file is shown *and* the complaint is stated.
    const team = enabledTeam()
    team.experts[2] = { ...team.experts[2]!, model: { provider: "removed-vendor", model: "x" } }
    const target = writeRaw("stale", JSON.stringify(team))

    const loaded = loadTeam(target)

    expect(loaded.configured).toBe(true)
    expect(loaded.error).toMatch(/removed-vendor/)
    expect(loaded.team.experts[2]?.model?.provider).toBe("removed-vendor")
  })
})
