/**
 * Assembles the sidecar payload the bundle ships: the harness's single esbuild
 * file, plus a Node runtime to run it, into `src-tauri/harness/`.
 *
 * The runtime is copied from the Node doing the building rather than committed -
 * an 80 MB binary has no place in a repository - and the version is asserted
 * here instead of discovered at runtime, because the bundle depends on
 * `node:sqlite`, a builtin that simply does not exist in older runtimes. A
 * packaged app that starts and then dies on its first checkpoint is the worst
 * shape of that mistake, and it is the one this check exists to prevent.
 *
 * Windows only, on purpose: this is the target the harness has ever been run on,
 * and pretending to support three platforms with one tested path is how the
 * other two get a broken release.
 */
import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outDir = join(root, "apps", "desktop", "src-tauri", "harness")

const MINIMUM = { major: 22, minor: 12 }

function assertRuntime() {
  if (process.platform !== "win32") {
    throw new Error(`packaging is wired for win32, and this is ${process.platform}`)
  }

  const [major, minor] = process.versions.node.split(".").map(Number)
  if (major < MINIMUM.major || (major === MINIMUM.major && minor < MINIMUM.minor)) {
    throw new Error(
      `node ${MINIMUM.major}.${MINIMUM.minor} or newer is required (node:sqlite), and this build ran on ${process.versions.node}`,
    )
  }
}

function copy(from, to, label) {
  const stats = statSync(from)
  copyFileSync(from, to)
  console.log(`  ${label}: ${to.replace(root + "/", "")} (${(stats.size / 1024 / 1024).toFixed(1)} MB)`)
}

assertRuntime()

const bundle = join(root, "packages", "harness", "dist", "server.mjs")
try {
  statSync(bundle)
} catch {
  throw new Error(`${bundle} is missing - run \`pnpm --filter @orrery/harness build\` first`)
}

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// Renamed so the running process is identifiable in the task list, and so an
// unsigned copy of node.exe is not sitting in the install directory looking like
// a stray system binary.
copy(process.execPath, join(outDir, "orrery-harness.exe"), "runtime")
copy(bundle, join(outDir, "server.mjs"), "bundle")

console.log(`sidecar staged for node ${process.versions.node}`)
