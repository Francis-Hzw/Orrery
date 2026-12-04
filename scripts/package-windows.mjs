import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bundle, checkVersions, config, desktop, fileRecord, native, portableName, root, run, version } from "./release.mjs"

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("This release pipeline targets Windows x64")
if (config.bundle.windows.webviewInstallMode.type !== "skip") throw new Error("Release must skip WebView2 installation")
checkVersions()
mkdirSync(bundle, { recursive: true })
// Reports from a previous build must never look like verification of new packages.
for (const name of ["release-manifest.json", "smoke-results.json"]) rmSync(join(bundle, name), { force: true })
const node = (args, cwd = root) => run(process.execPath, args, { cwd })
node(["scripts/generate-icons.mjs"])
// Resolve installed CLIs directly so packaging never asks Corepack to download pnpm.
for (const packageDir of ["packages/shared", "packages/harness", "apps/desktop"]) {
  const cwd = join(root, packageDir)
  node([join(cwd, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], cwd)
}
node(["packages/harness/build.mjs"])
node(["--check", "packages/harness/dist/server.mjs"])
node([join(desktop, "node_modules/vite/bin/vite.js"), "build", "--logLevel", "warn"], desktop)
node(["scripts/stage-harness.mjs"])
mkdirSync(bundle, { recursive: true })
const temporary = mkdtempSync(join(bundle, ".config-"))
try {
  const override = join(temporary, "tauri.conf.json")
  // Frontend was built above; skip only the pnpm hook, not the actual build.
  writeFileSync(override, JSON.stringify({ build: { beforeBuildCommand: "" } }))
  node([join(desktop, "node_modules/@tauri-apps/cli/tauri.js"), "build", "--bundles", "msi", "nsis", "--config", override], desktop)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
node(["scripts/package-portable.mjs"])
run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts/verify-installers.ps1"), "-NativeDirectory", native])
const files = [join(bundle, "msi", "Orrery_" + version + "_x64_en-US.msi"), join(bundle, "nsis", "Orrery_" + version + "_x64-setup.exe"), join(bundle, portableName)]
writeFileSync(join(bundle, "release-manifest.json"), JSON.stringify({
  version, generatedAt: new Date().toISOString(), webview2RuntimeIncluded: false,
  commit: run("git", ["rev-parse", "HEAD"], { stdio: "pipe", encoding: "utf8" }).stdout.trim(),
  workingTreeDirty: Boolean(run("git", ["status", "--porcelain"], { stdio: "pipe", encoding: "utf8" }).stdout.trim()),
  trackedFilesDirty: Boolean(run("git", ["status", "--porcelain", "--untracked-files=no"], { stdio: "pipe", encoding: "utf8" }).stdout.trim()),
  files: files.map(fileRecord),
}, null, 2) + "\n")
console.log("All three packages verified. Manifest: " + join(bundle, "release-manifest.json"))
