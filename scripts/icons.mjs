// App-Symbole aus dem Zeichen in desktop/trayIcon.mjs. Aufruf im Repo-Ordner: node scripts/icons.mjs
import fs from 'node:fs'
import { drawMark, encodePng } from '../desktop/trayIcon.mjs'

for (const [file, size, share, corner] of [
  ['public/icon-192.png', 192, 0.78, 7],
  ['public/icon-512.png', 512, 0.78, 7],
  // Android schneidet dieses Symbol selbst zu: randvoll, das Zeichen in der sicheren Mitte.
  ['public/icon-maskable.png', 512, 0.6, 0],
]) {
  fs.writeFileSync(file, encodePng(drawMark(size, size, share, { corner })))
  console.log('ok', file)
}
