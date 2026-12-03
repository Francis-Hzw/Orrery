import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const desktop = join(root, "apps", "desktop")
export const native = join(desktop, "src-tauri")
export const release = join(native, "target", "release")
export const bundle = join(release, "bundle")
export const config = JSON.parse(readFileSync(join(native, "tauri.conf.json"), "utf8"))
export const version = config.version
export const portableName = "Orrery_" + version + "_windows_x64_portable_no-webview2.zip"
export const payload = ["orrery-desktop.exe", "harness/orrery-harness.exe", "harness/server.mjs"]
export const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

export function checkVersions() {
  for (const name of ["package.json", "apps/desktop/package.json", "packages/harness/package.json", "packages/shared/package.json"]) {
    const actual = JSON.parse(readFileSync(join(root, name), "utf8")).version
    if (actual !== version) throw new Error("Version mismatch in " + name + ": " + actual + " != " + version)
  }
  for (const name of ["Cargo.toml", "Cargo.lock"]) {
    const source = readFileSync(join(native, name), "utf8")
    if (!source.includes('name = "orrery-desktop"\nversion = "' + version + '"') &&
        !source.includes('name = "orrery-desktop"\r\nversion = "' + version + '"')) throw new Error("Version mismatch in " + name)
  }
}

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", windowsHide: true, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(command + " failed with exit code " + result.status)
  return result
}

export function checkPayload(directory) {
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (/webview.*(setup|installer)|install-webview/i.test(entry.name)) throw new Error("WebView2 installer found: " + file)
      if (entry.isDirectory()) visit(file)
    }
  }
  visit(directory)
  for (const name of payload) {
    const file = join(directory, name)
    if (!statSync(file).isFile() || statSync(file).size === 0) throw new Error("Missing or empty payload: " + file)
    if (name.endsWith(".exe") && readFileSync(file).subarray(0, 2).toString() !== "MZ") throw new Error("Invalid Windows executable: " + file)
  }
  // Catches the Windows shell quoting regression before an installer ships.
  run(process.execPath, ["--check", join(directory, "harness", "server.mjs")])
}

export function fileRecord(file) {
  return { path: relative(bundle, file).replaceAll("\\", "/"), bytes: statSync(file).size, sha256: sha256(file) }
}
