import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
const outfile = join(here, "dist", "server.mjs")

await mkdir(dirname(outfile), { recursive: true })
await build({
  entryPoints: [join(here, "src", "index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  banner: {
    // Keep this as JS source instead of a CLI argument. The shell used by
    // Windows package scripts strips the quotes around node:module otherwise,
    // producing a bundle that fails before the sidecar can start.
    js: 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);',
  },
})
