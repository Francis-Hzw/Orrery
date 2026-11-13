import { spawn } from "node:child_process"
import process from "node:process"

const processes = [
  { name: "harness", color: "\x1b[36m", cmd: "pnpm", args: ["--filter", "@orrery/harness", "dev"] },
  { name: "desktop", color: "\x1b[35m", cmd: "pnpm", args: ["--filter", "@orrery/desktop", "dev"] },
]

const children = processes.map((p) => {
  // pnpm resolves to pnpm.cmd on Windows, which CreateProcess will not exec
  // directly, so the shell is required. The command is one pre-built literal
  // string with no caller-supplied input in it.
  const child = spawn(`${p.cmd} ${p.args.join(" ")}`, { stdio: ["inherit", "pipe", "pipe"], shell: true })
  const prefix = `${p.color}[${p.name}]\x1b[0m `
  const pipe = (stream, out) => {
    stream.setEncoding("utf8")
    let buffered = ""
    stream.on("data", (chunk) => {
      buffered += chunk
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const line of lines) out.write(`${prefix}${line}\n`)
    })
  }
  pipe(child.stdout, process.stdout)
  pipe(child.stderr, process.stderr)
  child.on("exit", (code) => {
    // A shutdown we asked for is not a failure worth reporting or propagating.
    if (stopping) return
    process.stdout.write(`${prefix}exited with code ${code}\n`)
    shutdown()
    process.exitCode = code ?? 1
  })
  return child
})

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill("SIGTERM")
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    shutdown()
    process.exit(0)
  })
}
