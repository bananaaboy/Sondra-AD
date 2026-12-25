/**
 * Das Zeichen von Sondra AD als Pixelbild: dieselben fünf Balken wie bei Sondra auf demselben Grün, die beiden
 * unteren aber in Bernstein. Daran erkennt man in Taskleiste, Infobereich und Startmenü sofort, welche der beiden
 * Apps es ist. Tray-Symbol, App-Symbole (`scripts/icons.mjs`) und Store-Kacheln (`scripts/store-tiles.mjs`) kommen
 * alle von hier.
 */
import zlib from 'node:zlib'

export const TILE = [0x0f, 0x3e, 0x1c]
export const AMBER = [0xf0, 0xa1, 0x3c]
const WHITE = [0xff, 0xff, 0xff]
const PAUSED_TILE = [0x5b, 0x6a, 0x60]
const PAUSED_BAR = [0xe6, 0xec, 0xe8]

/** x, y, Breite in einem Feld von 32 × 32; alle 3,3 hoch und ganz rund. Die letzten beiden tragen Bernstein. */
export const BARS = [
  [9, 5.35, 13.99],
  [7.73, 9.85, 20.95],
  [4.6, 14.35, 22.8],
  [3.33, 18.85, 20.95],
  [9, 23.35, 13.99],
]
export const AMBER_FROM = 3
const BAR = 3.3
const PITCH = 4.5
const SAMPLES = 4

/**
 * Die Balken in Pixeln. In kleinen Bildern liegen sie auf ganzen Pixeln, mit mindestens einem Pixel Luft: Sonst wird
 * aus fünf Balken im Infobereich und auf der Taskleiste ein grauer Fleck.
 */
function barsIn(width, height, unit) {
  const left = (width - 32 * unit) / 2
  if (Math.min(width, height) > 48) {
    const top = (height - 32 * unit) / 2
    return BARS.map(([x, y, w]) => ({ left: left + x * unit, right: left + (x + w) * unit, top: top + y * unit, radius: (BAR * unit) / 2 }))
  }
  const thick = Math.max(1, Math.round(BAR * unit))
  const pitch = Math.max(thick + 1, Math.round(PITCH * unit))
  const top = Math.round((height - (BARS.length - 1) * pitch - thick) / 2)
  return BARS.map(([x, , w], index) => ({
    left: Math.round(left + x * unit),
    right: Math.round(left + (x + w) * unit),
    top: top + index * pitch,
    radius: thick / 2,
  }))
}

/**
 * Zeichnet das Zeichen auf eine Fläche. `share` ist der Anteil der kürzeren Seite, `corner` die Rundung der Kachel im
 * 32er-Feld (0 = randvoll). Rückgabe: RGBA-Pixel.
 */
export function drawMark(width, height, share, { corner = 0, active = true } = {}) {
  const tile = active ? TILE : PAUSED_TILE
  const pixels = Buffer.alloc(width * height * 4)
  const bars = barsIn(width, height, (Math.min(width, height) * share) / 32)
  const cornerPx = (corner / 32) * Math.min(width, height)
  const inTile = (x, y) => {
    if (!cornerPx) return true
    const cx = Math.max(cornerPx, Math.min(width - cornerPx, x))
    const cy = Math.max(cornerPx, Math.min(height - cornerPx, y))
    return (x - cx) ** 2 + (y - cy) ** 2 <= cornerPx * cornerPx
  }
  const barAt = (x, y) =>
    bars.findIndex(({ left, right, top, radius }) => {
      const cx = Math.max(left + radius, Math.min(right - radius, x))
      return (x - cx) ** 2 + (y - (top + radius)) ** 2 <= radius * radius
    })
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      const sum = [0, 0, 0]
      let covered = 0
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const x = px + (sx + 0.5) / SAMPLES
          const y = py + (sy + 0.5) / SAMPLES
          if (!inTile(x, y)) continue
          covered += 1
          const bar = barAt(x, y)
          const colour = bar < 0 ? tile : !active ? PAUSED_BAR : bar >= AMBER_FROM ? AMBER : WHITE
          for (let c = 0; c < 3; c += 1) sum[c] += colour[c]
        }
      }
      if (!covered) continue
      const at = (py * width + px) * 4
      for (let c = 0; c < 3; c += 1) pixels[at + c] = Math.round(sum[c] / covered)
      pixels[at + 3] = Math.round((255 * covered) / (SAMPLES * SAMPLES))
    }
  }
  return { width, height, pixels }
}

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

/** RGBA-Pixel als PNG-Datei im Speicher. */
export function encodePng({ width, height, pixels }) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    pixels.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const trayIcons = new Map()

/** Das App-Symbol in einer Größe. Klein braucht das Zeichen mehr von der Kachel. */
export const drawLogo = (size, active = true) => drawMark(size, size, size <= 32 ? 0.88 : 0.78, { corner: 7, active })

/** Das Symbol im Infobereich; pausiert ist es grau und ohne Bernstein. */
export function buildTrayIconPng(size = 32, active = true) {
  const key = `${size}:${active}`
  if (!trayIcons.has(key)) trayIcons.set(key, encodePng(drawLogo(size, active)))
  return trayIcons.get(key)
}
