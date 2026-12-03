import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkPayload } from "./release.mjs"

function fixture(run, wrongLayout = false) {
  const dir = mkdtempSync(join(tmpdir(), "orrery-release-"))
  const harness = join(dir, wrongLayout ? "resources/harness" : "harness")
  mkdirSync(harness, { recursive: true })
  writeFileSync(join(dir, "orrery-desktop.exe"), "MZ-fixture")
  writeFileSync(join(harness, "orrery-harness.exe"), "MZ-fixture")
  writeFileSync(join(harness, "server.mjs"), 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);')
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test("release gate rejects the resources/harness layout that caused silent startup failure", () => {
  fixture((dir) => assert.doesNotThrow(() => checkPayload(dir)))
  fixture((dir) => assert.throws(() => checkPayload(dir), /ENOENT/), true)
})
test("release gate catches the missing banner quotes regression", () => fixture((dir) => {
  writeFileSync(join(dir, "harness/server.mjs"), 'import {createRequire} from node:module;')
  assert.throws(() => checkPayload(dir), /failed with exit code/)
}))
test("release gate rejects an embedded WebView2 installer", () => fixture((dir) => {
  writeFileSync(join(dir, "harness/MicrosoftEdgeWebView2RuntimeInstallerX64.exe"), "MZ")
  assert.throws(() => checkPayload(dir), /WebView2 installer found/)
}))
