// Offline only: no bootstrap, dotenv, provider model or user conversation access.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { measureContext } from "../packages/harness/test/context-benchmark"

const report = measureContext(fileURLToPath(new URL("../", import.meta.url)))
const output = process.argv.indexOf("--output")
if (output !== -1) {
  const target = process.argv[output + 1]
  if (!target) throw new Error("--output needs a file path")
  fs.writeFileSync(path.resolve(fileURLToPath(new URL("../", import.meta.url)), target), JSON.stringify(report, null, 2) + "\n")
}
console.log(report.units)
console.table(report.corpus)
console.table(report.rows.map(({ scenario, policy, rawTotal, viewTotal, final, distillCandidates }) => ({
  scenario, policy, finalRaw: final.raw, finalView: final.view,
  cumulativeSaved: rawTotal - viewTotal, savedPercent: rawTotal === 0 ? 0 :
    Math.round((rawTotal - viewTotal) / rawTotal * 10_000) / 100,
  replaced: final.replaced, whole: final.whole, distillCandidates,
})))
