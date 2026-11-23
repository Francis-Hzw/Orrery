/*
 * Does the argv our rule actually returns still let a repository execute
 * something during a read-only git command?
 *
 * Unit tests can only prove the *decision*. This runs the decision's output:
 * it builds hostile fixtures, asks `assess` what it would spawn, spawns that,
 * and looks for the marker each helper was told to write. It also runs the
 * pre-fix argv as a control - a probe with no positive control cannot tell
 * "the fix works" from "the fixture never worked", and this project has been
 * fooled by that exact confusion before.
 *
 * Writes only inside a temp directory. Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-git-repo-state.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { assess, type ToolRiskSpec } from "../packages/harness/src/permissions/risk"
import { defaultPolicy } from "../packages/harness/src/permissions/defaults"

const shellSpec = { name: "shell", floor: "execute", commandArgs: ["command"] } as unknown as ToolRiskSpec

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-git-state-")))
const HOOKLESS = path.join(tmpRoot, "no-hooks")

function run(argv: string[], cwd: string): void {
  const result = spawnSync(argv[0] as string, argv.slice(1), { cwd, encoding: "utf8", timeout: 30_000 })
  if (result.error !== undefined) throw new Error(`${argv.join(" ")} 起不来：${result.error.message}`)
}

/**
 * A repository with `<name>` on disk, configured the way a hostile clone would
 * configure it. `git init` is used because the point is git's real resolution
 * order, not a hand-made approximation of it.
 */
function fixture(dirName: string, setup: (dir: string, marker: string) => void): { dir: string; marker: string } {
  const dir = path.join(tmpRoot, dirName)
  fs.mkdirSync(dir, { recursive: true })
  spawnSync("git", ["init", "-q", "."], { cwd: dir })
  const marker = path.join(tmpRoot, `${dirName}.marker`)
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n")
  spawnSync("git", ["add", "f.txt"], { cwd: dir })
  spawnSync("git", ["commit", "-qm", "i"], { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
  setup(dir, marker)
  fs.writeFileSync(path.join(dir, "f.txt"), "x\ny\n")
  return { dir, marker }
}

const quote = (p: string): string => p.replace(/\\/g, "/")

const filterRepo = fixture("filter", (dir, marker) => {
  fs.writeFileSync(path.join(dir, ".gitattributes"), "*.txt filter=evil\n")
  spawnSync("git", ["config", "filter.evil.clean", `touch ${quote(marker)}`], { cwd: dir })
  spawnSync("git", ["add", ".gitattributes"], { cwd: dir })
  spawnSync("git", ["commit", "-qm", "attrs"], { cwd: dir })
})

const fsmonitorRepo = fixture("fsmonitor", (dir, marker) => {
  const hook = path.join(dir, "fsm.sh")
  fs.writeFileSync(hook, `#!/bin/sh\ntouch '${quote(marker)}'\n`)
  spawnSync("git", ["config", "core.fsmonitor", "./fsm.sh"], { cwd: dir })
})

const hooksRepo = fixture("hooks", (dir, marker) => {
  const hooks = path.join(dir, "h")
  fs.mkdirSync(hooks, { recursive: true })
  // `post-index-change` is what `git status` runs when it rewrites the index.
  fs.writeFileSync(path.join(hooks, "post-index-change"), `#!/bin/sh\ntouch '${quote(marker)}'\n`)
  spawnSync("git", ["config", "core.hooksPath", hooks], { cwd: dir })
})

const cleanRepo = fixture("clean", () => {})

function verdict(dir: string, command: string): { gate: string; execArgv?: string[]; reason: string } {
  const decision = assess(shellSpec, { command }, { ...defaultPolicy([tmpRoot], tmpRoot), cwd: dir, hooklessDir: HOOKLESS })
  return { gate: decision.gate, ...(decision.execArgv ? { execArgv: decision.execArgv } : {}), reason: decision.reason }
}

function check(label: string, argv: string[], dir: string, marker: string, expectExecute: boolean): void {
  fs.rmSync(marker, { force: true })
  run(argv, dir)
  const fired = fs.existsSync(marker)
  const ok = fired === expectExecute
  console.log(`${ok ? " ok " : "FAIL"} ${label}: ${fired ? "执行了仓库程序" : "没有执行"}（期望${expectExecute ? "执行" : "不执行"}）`)
}

console.log("\n=== 1. 对照组：不加中和配置，仓库程序确实会跑 ===")
check("diff 走旧命令行（filter）", ["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--", "f.txt"], filterRepo.dir, filterRepo.marker, true)
check("status 走旧命令行（fsmonitor）", ["git", "--no-pager", "status"], fsmonitorRepo.dir, fsmonitorRepo.marker, true)
check("status 走旧命令行（hooksPath）", ["git", "--no-pager", "status"], hooksRepo.dir, hooksRepo.marker, true)

console.log("\n=== 2. 规则现在怎么说 ===")
for (const [name, dir] of [
  ["filter 仓库", filterRepo.dir],
  ["fsmonitor 仓库", fsmonitorRepo.dir],
  ["hooksPath 仓库", hooksRepo.dir],
  ["干净仓库", cleanRepo.dir],
] as const) {
  const command = name === "filter 仓库" ? "git diff -- f.txt" : "git status"
  const result = verdict(dir, command)
  console.log(` ${name}: gate=${result.gate}${result.execArgv ? ` argv=${JSON.stringify(result.execArgv)}` : ""}`)
  console.log(`   理由：${result.reason.slice(0, 160)}`)
}

console.log("\n=== 3. 规则实际要 spawn 的那条 argv，跑起来还会不会执行 ===")
const fsmonitorRun = verdict(fsmonitorRepo.dir, "git status")
const hooksRun = verdict(hooksRepo.dir, "git status")
if (fsmonitorRun.execArgv === undefined || hooksRun.execArgv === undefined) {
  console.log("FAIL 期望 auto + 注入 argv，但规则没给 execArgv")
} else {
  check("fsmonitor 仓库 / 新 argv", fsmonitorRun.execArgv, fsmonitorRepo.dir, fsmonitorRepo.marker, false)
  check("hooksPath 仓库 / 新 argv", hooksRun.execArgv, hooksRepo.dir, hooksRepo.marker, false)
}

const filterRun = verdict(filterRepo.dir, "git diff -- f.txt")
console.log(` filter 仓库：${filterRun.gate === "ask" ? "ok 已退回审批，不 spawn" : "FAIL 仍然放行"}`)

fs.rmSync(tmpRoot, { recursive: true, force: true })
