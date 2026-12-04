import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { desktop, native, run } from "./release.mjs"

// The SVG is the source of truth. Render through the installed Tauri CLI so
// regenerating icons requires no extra graphics packages or network access.
const icons = join(native, "icons")
const target = join(native, "target")
mkdirSync(target, { recursive: true })
const temporary = mkdtempSync(join(target, ".icons-"))
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
try {
  run(process.execPath, [
    join(desktop, "node_modules/@tauri-apps/cli/tauri.js"), "icon",
    join(icons, "icon.svg"), "--output", temporary,
    ...[...sizes, 1024].flatMap((size) => ["--png", String(size)]),
  ], { cwd: desktop })
  const images = sizes.map((size) => readFileSync(join(temporary, size + "x" + size + ".png")))
  // Windows Vista+ supports PNG-compressed images inside an ICO. Include each
  // native size rather than stretching a single 32px image on high-DPI desktops.
  const header = Buffer.alloc(6 + sizes.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16
    header[entry] = size === 256 ? 0 : size
    header[entry + 1] = size === 256 ? 0 : size
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(images[index].length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += images[index].length
  })
  writeFileSync(join(icons, "icon.ico"), Buffer.concat([header, ...images]))
  copyFileSync(join(temporary, "1024x1024.png"), join(icons, "icon.png"))
  copyFileSync(join(icons, "icon.svg"), join(desktop, "public/favicon.svg"))
  console.log("Generated Orrery icon: " + sizes.join(", ") + "px ICO, 1024px PNG, SVG favicon")
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
