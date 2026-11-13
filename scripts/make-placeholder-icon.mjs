import { deflateSync } from "node:zlib"
import { mkdirSync, writeFileSync } from "node:fs"

const SIZE = 32
const RADIUS = 11
const RING_HALFWIDTH = 1.4
const PLANET_RADIUS = 3.2
const BG = [13, 17, 23, 255]
const RING = [122, 162, 247, 255]
const PLANET = [255, 214, 102, 255]

const cx = (SIZE - 1) / 2
const cy = (SIZE - 1) / 2

// One ring with a planet sitting on it at -45 degrees: reads clearly at 32px
// and is unmistakably a placeholder until real art lands.
const planetX = cx + RADIUS * Math.cos(-Math.PI / 4)
const planetY = cy + RADIUS * Math.sin(-Math.PI / 4)

function px(x, y) {
  const d = Math.hypot(x - cx, y - cy)
  if (Math.hypot(x - planetX, y - planetY) <= PLANET_RADIUS) return PLANET
  if (Math.abs(d - RADIUS) <= RING_HALFWIDTH) return RING
  return BG
}

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
for (let y = 0; y < SIZE; y += 1) {
  const row = y * (SIZE * 4 + 1)
  raw[row] = 0
  for (let x = 0; x < SIZE; x += 1) {
    const [r, g, b, a] = px(x, y)
    const o = row + 1 + x * 4
    raw[o] = r
    raw[o + 1] = g
    raw[o + 2] = b
    raw[o + 3] = a
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // RGBA
ihdr[10] = 0 // deflate
ihdr[11] = 0 // adaptive filtering
ihdr[12] = 0 // non-interlaced

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw)),
  chunk("IEND", Buffer.alloc(0)),
])

// ICONDIR + one ICONDIRENTRY, then the PNG payload (supported since Vista).
const ico = Buffer.alloc(6 + 16 + png.length)
ico.writeUInt16LE(0, 0)
ico.writeUInt16LE(1, 2) // type: icon
ico.writeUInt16LE(1, 4) // count
ico[6] = SIZE
ico[7] = SIZE
ico[8] = 0 // palette entries
ico[9] = 0 // reserved
ico.writeUInt16LE(1, 10) // planes
ico.writeUInt16LE(32, 12) // bpp
ico.writeUInt32LE(png.length, 14)
ico.writeUInt32LE(22, 18)
png.copy(ico, 22)

const out = process.argv[2]
if (!out) throw new Error("usage: make-placeholder-icon.mjs <path.ico>")
mkdirSync(dirnameOf(out), { recursive: true })
writeFileSync(out, ico)
console.log(`wrote ${out} (${ico.length} bytes, ${png.length} byte PNG entry)`)

function dirnameOf(file) {
  const i = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))
  return i === -1 ? "." : file.slice(0, i)
}
