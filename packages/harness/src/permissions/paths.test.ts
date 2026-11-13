import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { checkContainment, realpathNearest } from "./paths"

const IS_WINDOWS = process.platform === "win32"

let tmpRoot: string
let workspace: string

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-contain-")))
  workspace = path.join(tmpRoot, "proj")
  fs.mkdirSync(workspace, { recursive: true })
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("checkContainment", () => {
  it("accepts a file that does not exist yet, which is the normal write case", () => {
    const result = checkContainment(path.join(workspace, "src/new-file.ts"), [workspace])
    expect(result.inside).toBe(true)
  })

  it("accepts the root itself", () => {
    expect(checkContainment(workspace, [workspace]).inside).toBe(true)
  })

  it("does not treat a sibling with the root as its name prefix as a child", () => {
    // The classic bug: naive startsWith() calls /proj-evil a child of /proj.
    const evil = path.join(tmpRoot, "proj-evil", "secret.txt")
    expect(checkContainment(evil, [workspace]).inside).toBe(false)
  })

  it("rejects traversal that escapes the root", () => {
    const escaped = path.join(workspace, "..", "..", "outside.txt")
    expect(checkContainment(escaped, [workspace]).inside).toBe(false)
  })

  it("is unaffected by a trailing separator on the root", () => {
    expect(checkContainment(path.join(workspace, "a.txt"), [workspace + path.sep]).inside).toBe(true)
  })

  it("matches case-insensitively on Windows", () => {
    const mixedCase = path.join(tmpRoot, "PROJ", "a.txt")
    expect(checkContainment(mixedCase, [workspace]).inside).toBe(IS_WINDOWS)
  })

  it("resolves a relative candidate against the current directory", () => {
    expect(checkContainment(".", [process.cwd()]).inside).toBe(true)
  })

  it("matches any one of several roots", () => {
    const other = path.join(tmpRoot, "other")
    fs.mkdirSync(other, { recursive: true })
    expect(checkContainment(path.join(other, "x.txt"), [workspace, other]).inside).toBe(true)
  })

  it("reports the resolved path it decided on", () => {
    const result = checkContainment(path.join(workspace, "sub", "..", "a.txt"), [workspace])
    expect(result.resolved).toBe(path.join(workspace, "a.txt"))
  })
})

describe("realpathNearest", () => {
  it("returns the target unchanged when nothing on it exists", () => {
    const nowhere = path.join(tmpRoot, "no", "such", "dir", "f.txt")
    expect(realpathNearest(nowhere)).toBe(nowhere)
  })

  it("keeps the missing tail while resolving the existing ancestor", () => {
    const existing = fs.realpathSync(workspace)
    expect(realpathNearest(path.join(workspace, "deep", "file.txt"))).toBe(
      path.join(existing, "deep", "file.txt"),
    )
  })
})
