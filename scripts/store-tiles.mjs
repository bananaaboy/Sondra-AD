import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { drawMark, encodePng } from '../desktop/trayIcon.mjs'

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export function readPng(file) {
  const data = fs.readFileSync(file)
  if (!data.subarray(0, 8).equals(SIGNATURE)) throw new Error(`${file} ist kein PNG.`)
  let offset = 8
  let width = 0
  let height = 0
  const chunks = []
  while (offset < data.length) {
    const length = data.readUInt32BE(offset)
    const type = data.toString('latin1', offset + 4, offset + 8)
    const body = data.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      const [depth, colour, , , interlace] = body.subarray(8, 13)
      if (depth !== 8 || colour !== 6 || interlace !== 0) {
        throw new Error(`${file}: nur 8-Bit-RGBA ohne Interlacing wird verarbeitet.`)
      }
    } else if (type === 'IDAT') chunks.push(body)
    offset += 12 + length
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks))
  const stride = width * 4
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0
      const corner = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4] : 0
      let value = line[x]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += (left + up) >> 1
      else if (filter === 4) {
        const estimate = left + up - corner
        const a = Math.abs(estimate - left)
        const b = Math.abs(estimate - up)
        const c = Math.abs(estimate - corner)
        value += a <= b && a <= c ? left : b <= c ? up : corner
      }
      pixels[y * stride + x] = value & 0xff
    }
  }
  return { width, height, pixels }
}

export function writePng(file, image) {
  fs.writeFileSync(file, encodePng(image))
}

export function scale(source, size) {
  const out = Buffer.alloc(size * size * 4)
  const ratio = source.width / size
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let n = 0
      for (let sy = Math.floor(y * ratio); sy < Math.floor((y + 1) * ratio); sy += 1) {
        for (let sx = Math.floor(x * ratio); sx < Math.floor((x + 1) * ratio); sx += 1) {
          const at = (sy * source.width + sx) * 4
          const alpha = source.pixels[at + 3]
          r += source.pixels[at] * alpha
          g += source.pixels[at + 1] * alpha
          b += source.pixels[at + 2] * alpha
          a += alpha
          n += 1
        }
      }
      const at = (y * size + x) * 4
      if (a > 0) {
        out[at] = Math.round(r / a)
        out[at + 1] = Math.round(g / a)
        out[at + 2] = Math.round(b / a)
      }
      out[at + 3] = Math.round(a / n)
    }
  }
  return { width: size, height: size, pixels: out }
}

const TARGET_SIZES = [16, 24, 32, 44, 48, 256]

export function makeStoreTiles(icon, folder) {
  const source = readPng(icon)
  fs.rmSync(folder, { recursive: true, force: true })
  fs.mkdirSync(folder, { recursive: true })
  writePng(path.join(folder, 'StoreLogo.png'), drawMark(50, 50, 0.7))
  writePng(path.join(folder, 'Square44x44Logo.png'), drawMark(44, 44, 0.72))
  writePng(path.join(folder, 'Square150x150Logo.png'), drawMark(150, 150, 0.5))
  writePng(path.join(folder, 'Wide310x150Logo.png'), drawMark(310, 150, 0.5))
  for (const size of TARGET_SIZES) {
    writePng(path.join(folder, `Square44x44Logo.targetsize-${size}.png`), drawMark(size, size, 0.72))
    const unplated = scale(source, size)
    writePng(path.join(folder, `Square44x44Logo.targetsize-${size}_altform-unplated.png`), unplated)
    writePng(path.join(folder, `Square44x44Logo.targetsize-${size}_altform-lightunplated.png`), unplated)
  }
}
