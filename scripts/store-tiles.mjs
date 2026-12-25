/** Kacheln und Symbole der Fassung aus dem Microsoft Store, gezeichnet aus dem Zeichen in `desktop/trayIcon.mjs`. */
import fs from 'node:fs'
import path from 'node:path'
import { drawLogo, drawMark, encodePng } from '../desktop/trayIcon.mjs'
import { SIZES } from './logo-ico.mjs'

export function makeStoreTiles(folder) {
  fs.rmSync(folder, { recursive: true, force: true })
  fs.mkdirSync(folder, { recursive: true })
  const write = (name, image) => fs.writeFileSync(path.join(folder, `${name}.png`), encodePng(image))
  write('StoreLogo', drawMark(50, 50, 0.7))
  write('Square44x44Logo', drawMark(44, 44, 0.72))
  write('Square150x150Logo', drawMark(150, 150, 0.5))
  write('Wide310x150Logo', drawMark(310, 150, 0.5))
  for (const size of SIZES) {
    write(`Square44x44Logo.targetsize-${size}`, drawMark(size, size, 0.72))
    write(`Square44x44Logo.targetsize-${size}_altform-unplated`, drawLogo(size))
    write(`Square44x44Logo.targetsize-${size}_altform-lightunplated`, drawLogo(size))
  }
}
