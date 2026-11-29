import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { stopProcessTree } from "./process-tree.mjs"

test("Windows dev cleanup awaits the whole tree and is idempotent", { skip: process.platform !== "win32", timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "orrery-dev-process-"))
  const script = path.join(root, "fixture.cjs")
  const ready = path.join(root, "ready.json")
  await writeFile(script, `
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
if (process.argv[2] === "leaf") {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[3], JSON.stringify({pid:process.pid,port:server.address().port})));
} else {
  spawn(process.execPath, [__filename, "leaf", process.argv[3]], {stdio:"ignore"});
}
setTimeout(() => process.exit(0), 10_000);
`)
  const child = spawn(process.execPath, [script, "parent", ready], { stdio: "ignore", windowsHide: true })
  const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", windowsHide: true })
  try {
    let leaf
    const deadline = Date.now() + 5_000
    while (!leaf) {
      try { leaf = JSON.parse(await readFile(ready, "utf8")) } catch (error) {
        if (Date.now() >= deadline) throw error
        await delay(20)
      }
    }
    assert.doesNotThrow(() => process.kill(leaf.pid, 0))
    await Promise.all([stopProcessTree(child), stopProcessTree(child)])
    await stopProcessTree(child)
    assert.throws(() => process.kill(leaf.pid, 0), { code: "ESRCH" })
    assert.doesNotThrow(() => process.kill(sibling.pid, 0))
    const listener = net.createServer()
    listener.listen(leaf.port, "127.0.0.1")
    await once(listener, "listening")
    await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()))
  } finally {
    await Promise.all([stopProcessTree(child), stopProcessTree(sibling)])
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test("dev cleanup accepts an already exited child", { timeout: 5_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true })
  await once(child, "close")
  await stopProcessTree(child)
  assert.equal(child.exitCode, 0)
})
