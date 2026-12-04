import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultTeam, type ExpertAgent } from "@orrery/shared"
import { z } from "zod"
import { ContextStore } from "../context/store"
import { defaultToolRegistry } from "../tools"
import { ToolRegistry, type ToolDefinition } from "../tools/registry"
import { expertRegistry, expertSystemPrompt, expertUserMessage } from "./experts"

/** A stand-in with the panel's name, so the refusal is tested rather than assumed. */
const panelTool = {
  name: "consult_panel",
  description: "test stand-in",
  parameters: z.object({ question: z.string() }),
  risk: { name: "consult_panel", floor: "read", pathArgs: [] },
  execute: async () => ({ answer: "" }),
} as unknown as ToolDefinition

let tmpRoot: string
let store: ContextStore

const terra = () => defaultTeam().experts.find((expert) => expert.id === "terra") as ExpertAgent

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-experts-")))
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("expertRegistry", () => {
  it("keeps other expert tools usable when optional search is disabled", () => {
    expect(expertRegistry(defaultToolRegistry({ store }), ["read_file", "web_search"]).list().map((tool) => tool.name)).toEqual(["read_file"])
    const base = defaultToolRegistry({ store, search: { provider: "tavily", apiKey: "fixture", endpoint: "https://api.tavily.com/search" } })
    expect(expertRegistry(base, ["web_search"]).get("web_search")).toBeDefined()
    expect(expertRegistry(base, ["read_file"]).get("web_search")).toBeUndefined()
  })
  it("hands over exactly the capabilities named, in the order given", () => {
    const granted = expertRegistry(defaultToolRegistry({ store }), ["read_file", "edit_file"])

    expect(granted.list().map((tool) => tool.name)).toEqual(["read_file", "edit_file"])
  })

  it("refuses a capability with no tool, and names what does exist", () => {
    expect(() => expertRegistry(defaultToolRegistry({ store }), ["read_file", "telekinesis"])).toThrow(/telekinesis/)
    expect(() => expertRegistry(defaultToolRegistry({ store }), ["telekinesis"])).toThrow(/read_file/)
  })

  it("will not hand over the panel, even to a registry that has one", () => {
    // The schema rejects it first; this is the layer that also protects a
    // hand-built registry in a test or a caller that skips validation, because an
    // expert delegating to a second-opinion system is the loop this whole feature
    // is meant to replace.
    const withPanel = new ToolRegistry([...defaultToolRegistry({ store }).list(), panelTool])

    expect(() => expertRegistry(withPanel, ["consult_panel"])).toThrow(/consult_panel/)
  })

  it("allows an expert with no tools at all", () => {
    // A pure reasoner is a legitimate row - a reviewer that is meant to work from
    // the text it was handed - so an empty capability list is not an error.
    expect(expertRegistry(defaultToolRegistry({ store }), []).list()).toEqual([])
  })
})

describe("the instructions an expert is built from", () => {
  it("keeps the persona first and the invariants after it", () => {
    const prompt = expertSystemPrompt(terra())

    expect(prompt.startsWith(terra().persona.trim())).toBe(true)
    // The rules that matter are not inside the editable text: rewriting the role
    // must not be able to delete the guard.
    expect(prompt).toContain("你只看到这段简报")
    expect(prompt).toContain("不要凭别人的转述下结论")
  })

  it("refuses to build an expert with a blank role", () => {
    expect(() => expertSystemPrompt({ ...terra(), persona: "   " })).toThrow(/terra/)
  })

  it("sends the brief plus handles, never excerpts standing in for the original", () => {
    const message = expertUserMessage({
      brief: "把 src/a.ts 的第 12 行改掉",
      handles: ["conclusion:8f2a", "conclusion:1c4d"],
    })

    expect(message).toContain("把 src/a.ts 的第 12 行改掉")
    expect(message).toContain("conclusion:8f2a")
    expect(message).toContain("conclusion:1c4d")
  })

  it("says plainly when no handle came along", () => {
    // Silently omitting the line would read as "nothing needed", which is how an
    // expert ends up answering from the summary alone.
    const message = expertUserMessage({ brief: "核对这段结论", handles: ["", "   "] })

    expect(message).toMatch(/没有随附把手/)
    expect(message).not.toMatch(/^\s*$/)
  })
})
