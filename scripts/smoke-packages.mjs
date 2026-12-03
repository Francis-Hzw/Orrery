import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import net from "node:net"
import { bundle, checkPayload, fileRecord, native, portableName, root, run, sha256, version } from "./release.mjs"

if (process.platform !== "win32") throw new Error("Windows desktop package smoke tests require Windows")
const sevenZip = process.env.ORRERY_7ZIP || join(process.env.ProgramFiles || "C:/Program Files", "7-Zip", "7z.exe")
if (!existsSync(sevenZip)) throw new Error("Install 7-Zip or set ORRERY_7ZIP to 7z.exe")
const work = mkdtempSync(join(bundle, ".smoke-"))
run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts/extract-installers.ps1"), "-NativeDirectory", native, "-Destination", work, "-SevenZip", sevenZip])
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { if (error.code === "ESRCH") return false; throw error } }
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")) } catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined; throw error } }
async function until(test, timeout = 45_000) {
  const start = Date.now()
  while (Date.now() - start < timeout) { const result = await test(); if (result) return result; await delay(100) }
  throw new Error("Timed out waiting for packaged application; diagnostics retained at " + work)
}
async function portReleased(url) {
  const listener = net.createServer()
  try {
    listener.listen(Number(new URL(url).port), "127.0.0.1")
    await once(listener, "listening")
    return true
  } catch (error) { if (error.code === "EADDRINUSE") return false; throw error }
  finally { await new Promise((resolve) => listener.close(resolve)) }
}
async function smoke(kind, directory, mode = "normal") {
  const data = join(work, kind + "-data-" + mode)
  mkdirSync(data)
  const started = Date.now()
  const child = spawn(join(directory, "orrery-desktop.exe"), ["--smoke-test", data], { cwd: directory, windowsHide: true, stdio: "ignore" })
  const closed = once(child, "close")
  let sidecarPid
  let ready
  try {
    ready = await until(() => {
      const error = readJson(join(data, "smoke-error.json"))
      if (error) throw new Error(error.error)
      if (child.exitCode !== null) throw new Error("Desktop exited before ready: " + child.exitCode)
      return existsSync(join(data, "smoke-page-loaded")) && readJson(join(data, "smoke-ready.json"))
    })
    assert.equal(ready.version, version)
    assert.equal(ready.windowCreated, true)
    assert.match(ready.webview2, /^\d+\./)
    const health = await fetch(ready.url + "/health", { signal: AbortSignal.timeout(5000) }).then((r) => { assert.equal(r.status, 200); return r.json() })
    assert.equal(health.status, "ok")
    assert.equal(health.version, version)
    const log = readFileSync(join(data, "logs/sidecar.log"), "utf8")
    assert.match(log, /handshake received, not written here/)
    assert.doesNotMatch(log, /ORRERY_HANDSHAKE|"token"\s*:/)
    sidecarPid = Number(log.match(/sidecar pid=(\d+)/)?.[1])
    assert.ok(sidecarPid > 0 && alive(sidecarPid))
    if (mode === "forced") child.kill()
    else writeFileSync(join(data, "smoke-stop"), "stop")
    const [code] = await Promise.race([closed, delay(10_000).then(() => { throw new Error("Desktop did not exit") })])
    if (mode !== "forced") assert.equal(code, 0)
    await until(() => !alive(sidecarPid), 5000)
    await until(() => portReleased(ready.url), 5000)
    console.log(kind + " " + mode + ": window loaded, handshake/health passed, desktop and sidecar exited, port released")
    return { kind, mode, passed: true, milliseconds: Date.now() - started, desktopExitCode: code, webview2: ready.webview2, windowLoaded: true, handshake: true, health: true, sidecarExited: true, portReleased: true }
  } finally {
    if (child.exitCode === null && child.signalCode === null) { writeFileSync(join(data, "smoke-stop"), "stop"); await Promise.race([closed, delay(3000)]); if (child.exitCode === null && child.signalCode === null) child.kill() }
  }
}
const results = []
for (const kind of ["msi", "nsis", "zip"]) {
  const directory = join(work, kind)
  checkPayload(directory)
  // Tauri stamps the desktop EXE with its bundle type, so MSI and NSIS differ.
  // The sidecar resources must remain byte-for-byte identical in all formats.
  for (const name of ["harness/orrery-harness.exe", "harness/server.mjs"]) assert.equal(sha256(join(directory, name)), sha256(join(work, "zip", name)))
  results.push(await smoke(kind, directory))
}
results.push(await smoke("zip", join(work, "zip"), "forced"))
// Exercise the real GUI executable's early-error path without removing the system runtime.
const broken = join(work, "missing-harness")
mkdirSync(broken)
const { copyFileSync } = await import("node:fs")
copyFileSync(join(work, "zip/orrery-desktop.exe"), join(broken, "orrery-desktop.exe"))
const data = join(work, "missing-data")
mkdirSync(data)
const child = spawn(join(broken, "orrery-desktop.exe"), ["--smoke-test", data], { cwd: broken, stdio: "ignore", windowsHide: true })
const ended = once(child, "close")
const error = await until(() => readJson(join(data, "smoke-error.json")))
assert.match(error.error, /缺少运行文件/)
assert.match(error.error, /startup\.log/)
const [code] = await Promise.race([ended, delay(10_000).then(() => { child.kill(); throw new Error("Startup failure did not exit") })])
assert.equal(code, 1)
results.push({ kind: "missing-harness", passed: true, desktopExitCode: code, errorReported: true })
const files = [join(bundle, "msi", "Orrery_" + version + "_x64_en-US.msi"), join(bundle, "nsis", "Orrery_" + version + "_x64-setup.exe"), join(bundle, portableName)]
writeFileSync(join(bundle, "smoke-results.json"), JSON.stringify({ version, generatedAt: new Date().toISOString(), scope: "extracted-payload-launch; not installation/uninstallation", diagnostics: work, files: files.map(fileRecord), results }, null, 2) + "\n")
console.log("Package smoke tests passed; smoke-results.json written. Isolated diagnostics retained: " + work)
