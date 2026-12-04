import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { evaluateContext } from "../packages/harness/test/context-evaluation"

const report = evaluateContext()
const output = process.argv.indexOf("--output")
if (output >= 0) {
  const target = process.argv[output + 1]
  if (!target) throw new Error("--output needs a file path")
  fs.writeFileSync(path.resolve(fileURLToPath(new URL("../", import.meta.url)), target), JSON.stringify(report, null, 2) + "\n")
}
console.log(JSON.stringify(report, null, 2))
