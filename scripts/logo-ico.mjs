/**
 * Das Logo als Windows-Symbol. Windows merkt sich Symbole nach ihrem Pfad: Steckt ein neues Logo in derselben
 * „Sondra AD.exe“, zeigen Desktop und Taskleiste nach einem Update weiter das alte. Darum liegt es als eigene Datei
 * neben der App, deren Name sich mit dem Bild ändert – die Verknüpfungen zeigen darauf (`desktop/shortcuts.mjs`,
 * `desktop/installer.nsh`).
 */
import crypto from 'node:crypto'
import { drawLogo, encodePng } from '../desktop/trayIcon.mjs'

/** Jede Größe, nach der Windows bei 100 bis 200 % Anzeigegröße fragt. */
export const SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256]

/** Das klassische Format, von unten nach oben und mit Maske; nur das große Bild liegt wie üblich als PNG darin. */
function bitmap({ width, height, pixels }) {
  const head = Buffer.alloc(40)
  head.writeUInt32LE(40, 0)
  head.writeInt32LE(width, 4)
  head.writeInt32LE(height * 2, 8)
  head.writeUInt16LE(1, 12)
  head.writeUInt16LE(32, 14)
  head.writeUInt32LE(width * height * 4, 20)
  const colours = Buffer.alloc(width * height * 4)
  const maskRow = Math.ceil(width / 32) * 4
  const mask = Buffer.alloc(maskRow * height)
  for (let y = 0; y < height; y += 1) {
    const row = height - 1 - y
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4
      const to = (row * width + x) * 4
      colours[to] = pixels[from + 2]
      colours[to + 1] = pixels[from + 1]
      colours[to + 2] = pixels[from]
      colours[to + 3] = pixels[from + 3]
      if (pixels[from + 3] === 0) mask[row * maskRow + (x >> 3)] |= 0x80 >> (x & 7)
    }
  }
  return Buffer.concat([head, colours, mask])
}

/** Das Symbol und sein Name, z. B. `sondra-ad-1a2b3c4d.ico`. */
export function makeLogo() {
  const images = SIZES.map((size) => ({ size, data: size < 256 ? bitmap(drawLogo(size)) : encodePng(drawLogo(size)) }))
  const head = Buffer.alloc(6 + images.length * 16)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = head.length
  images.forEach(({ size, data }, index) => {
    const at = 6 + index * 16
    head[at] = size % 256
    head[at + 1] = size % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(data.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += data.length
  })
  const bytes = Buffer.concat([head, ...images.map((image) => image.data)])
  return { name: `sondra-ad-${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.ico`, bytes }
}
