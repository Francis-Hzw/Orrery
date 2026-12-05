import assert from "node:assert/strict"
import { test } from "node:test"
import { build } from "../packages/harness/node_modules/esbuild/lib/main.js"

const compiled = await build({ entryPoints: ["apps/desktop/src/lib/workspace-change.ts"], bundle: true, platform: "node", format: "esm", write: false })
const { applyWorkspaceChange, recoverWorkspace, WorkspaceRecoveryError } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"))
const view = workspace => ({ workspace, workspaces: [workspace, "A"], envKeys: ["FIXTURE_KEY"], configured: true })

test("workspace changes validate live state before persisting and keep settings metadata", async () => {
  const calls = []
  const result = await applyWorkspaceChange("B-alias", {
    read: async () => view("A"),
    select: async path => { calls.push(["select", path]); return "B" },
    persist: async path => { calls.push(["persist", path]); return view(path) },
  })
  assert.deepEqual(calls, [["select", "B-alias"], ["persist", "B"]])
  assert.deepEqual(result, { view: view("B"), changed: true })
})
test("choosing the active workspace does not request a new conversation", async () => {
  const result = await applyWorkspaceChange("A", { read: async () => view("A"), select: async path => path, persist: async path => view(path) })
  assert.equal(result.changed, false)
})
test("a failed or lost selection response restores the previous live root without changing saved settings", async () => {
  const calls = []
  await assert.rejects(applyWorkspaceChange("B", {
    read: async () => view("A"),
    select: async path => { calls.push(path); if (path === "B") throw new Error("response lost"); return path },
    persist: async () => assert.fail("invalid workspace must never persist"),
  }), /response lost/)
  assert.deepEqual(calls, ["B", "A"])
})
test("a failed persistence restores both disk and live selection, including a lost native response", async () => {
  let disk = "A", live = "A"
  await assert.rejects(applyWorkspaceChange("B", {
    read: async () => view(disk),
    select: async path => { live = path; return path },
    persist: async path => { disk = path; if (path === "B") throw new Error("native response lost"); return view(path) },
  }), /native response lost/)
  assert.equal(disk, "A"); assert.equal(live, "A")
})
test("an unrecoverable selection is distinguished so the UI blocks further submissions", async () => {
  await assert.rejects(applyWorkspaceChange("B", {
    read: async () => view("A"), select: async () => { throw new Error("sidecar offline") }, persist: async path => view(path),
  }), WorkspaceRecoveryError)
})

test("reconnecting validates the saved workspace against the live service before unblocking", async () => {
  let live = "B"
  const calls = []
  const recovered = await recoverWorkspace({
    read: async () => view("A"),
    select: async path => { calls.push(["select", path]); live = path; return path },
    persist: async path => { calls.push(["persist", path]); return view(path) },
  })
  assert.equal(live, "A"); assert.equal(recovered.workspace, "A")
  assert.deepEqual(calls, [["select", "A"], ["persist", "A"]])
})

test("a reachable service with an invalid saved directory cannot be considered recovered", async () => {
  let persisted = false
  await assert.rejects(recoverWorkspace({ read: async () => view("missing"),
    select: async () => { throw new Error("directory missing") },
    persist: async path => { persisted = true; return view(path) },
  }), WorkspaceRecoveryError)
  assert.equal(persisted, false)
})
