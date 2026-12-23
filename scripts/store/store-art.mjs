// Superheldengrafik für Sondra Studio AD aus Logo, Markenfarben und echten Screenshots.
// Poster, Verpackung und Kacheln kommen aus Canva; ohne --alle bleiben sie, wie sie sind.
// Aufruf im Repo-Ordner: node scripts/store/store-art.mjs store/screenshots store/grafiken
import fs from 'node:fs'
import path from 'node:path'

const REPO = process.cwd()
const SHOTS = process.argv[2]
const OUT = process.argv[3]
fs.mkdirSync(OUT, { recursive: true })
const { chromium } = await import(path.join(REPO, 'node_modules/playwright-core/index.mjs'))

const font = (f) => `data:font/woff2;base64,${fs.readFileSync(path.join(REPO, 'public/fonts', f)).toString('base64')}`
const shot = (f) => `data:image/png;base64,${fs.readFileSync(path.join(SHOTS, f)).toString('base64')}`
const BARS = `
  <rect x="9.0" y="5.35" width="13.99" height="3.3" rx="1.65" />
  <rect x="7.73" y="9.85" width="20.95" height="3.3" rx="1.65" />
  <rect x="4.6" y="14.35" width="22.8" height="3.3" rx="1.65" />
  <rect x="3.33" y="18.85" width="20.95" height="3.3" rx="1.65" fill="#f0a13c" />
  <rect x="9.0" y="23.35" width="13.99" height="3.3" rx="1.65" fill="#f0a13c" />`
const icon = (size, { rounded = true } = {}) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}">
  <rect width="32" height="32" rx="${rounded ? 7 : 0}" fill="#0f3e1c" />
  <g fill="#ffffff" transform="translate(16 16) scale(0.78) translate(-16 -16)">${BARS}</g>
</svg>`
const mark = (size, color = '#a6ecb9') => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}">
  <g fill="${color}">${BARS}</g>
</svg>`

const base = (w, h, body, extraCss = '') => `<!doctype html><html><head><style>
@font-face { font-family: 'Public Sans'; src: url('${font('public-sans-latin.woff2')}') format('woff2'); font-weight: 100 900; }
@font-face { font-family: 'Public Sans'; src: url('${font('public-sans-latin-ext.woff2')}') format('woff2'); font-weight: 100 900; }
@font-face { font-family: 'Cormorant'; src: url('${font('cormorant-garamond-latin.woff2')}') format('woff2'); font-weight: 300 700; }
html, body { margin: 0; width: ${w}px; height: ${h}px; overflow: hidden; }
body { font-family: 'Public Sans', sans-serif; color: #e4ede6; }
.bg { position: absolute; inset: 0; background:
  radial-gradient(ellipse at 20% 10%, rgba(166, 236, 185, 0.16), transparent 55%),
  radial-gradient(ellipse at 85% 90%, rgba(38, 120, 66, 0.35), transparent 60%),
  linear-gradient(160deg, #0f3e1c 0%, #0a1a10 55%, #0a110d 100%); }
.word { font-family: 'Cormorant', serif; font-weight: 500; letter-spacing: -0.01em; color: #ffffff; }
.ad { font-family: 'Public Sans'; font-weight: 700; background: #f0b35e; color: #221300; border-radius: 999px; }
${extraCss}
</style></head><body><div class="bg"></div>${body}</body></html>`

const jobs = []

for (const size of [300, 150, 71]) {
  jobs.push({
    file: `Kachel-${size}x${size}.png`,
    w: size,
    h: size,
    transparent: true,
    html: `<!doctype html><html><body style="margin:0;background:transparent">${icon(size)}</body></html>`,
  })
}

// Postergrafik 9:16 – Hauptlogo im Store (Titel erlaubt)
jobs.push({
  file: 'Poster-1440x2160.png',
  w: 1440,
  h: 2160,
  html: base(
    1440,
    2160,
    `<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:90px;text-align:center">
      <div style="filter:drop-shadow(0 40px 80px rgba(0,0,0,.45))">${icon(520)}</div>
      <div style="display:flex;flex-direction:column;align-items:center;gap:36px">
        <div class="word" style="font-size:176px;line-height:.95">Sondra Studio</div>
        <span class="ad" style="font-size:74px;padding:10px 44px 14px">AD</span>
      </div>
      <div style="font-size:52px;line-height:1.35;color:#c9dccf;max-width:1040px">Neue Folgen automatisch&nbsp;laden – fertig sortiert in Google&nbsp;Drive</div>
    </div>`,
  ),
})

// Verpackungsgrafik 1:1
jobs.push({
  file: 'Verpackung-2160x2160.png',
  w: 2160,
  h: 2160,
  html: base(
    2160,
    2160,
    `<div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:110px">
      <div style="filter:drop-shadow(0 50px 100px rgba(0,0,0,.45))">${icon(760)}</div>
      <div style="display:flex;align-items:center;gap:48px">
        <div class="word" style="font-size:220px;line-height:1">Sondra Studio</div>
        <span class="ad" style="font-size:96px;padding:14px 56px 20px">AD</span>
      </div>
    </div>`,
  ),
})

// Superheldengrafik 16:9 – ohne Produkttitel: nur die Oberfläche, ohne Kopfzeile mit Namen
const panel = (file, { x, y, w, rot, cropTop = 250, ratio = 0.5, z = 1 }) => `
  <div style="position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${Math.round(w * ratio)}px;transform:rotate(${rot}deg);z-index:${z};
    border-radius:36px;overflow:hidden;box-shadow:0 60px 140px rgba(0,0,0,.6),0 0 0 3px rgba(166,236,185,.25)">
    <img src="${shot(file)}" style="display:block;width:100%;margin-top:-${Math.round((cropTop / 3840) * w)}px" />
  </div>`
jobs.push({
  file: 'Hero-3840x2160.png',
  w: 3840,
  h: 2160,
  html: base(
    3840,
    2160,
    `${panel('2-merkliste.png', { x: 240, y: 260, w: 2300, rot: -4, ratio: 0.41, z: 1 })}
     ${panel('1-uebersicht.png', { x: 1320, y: 1000, w: 2300, rot: 3, ratio: 0.34, z: 2 })}
     <div style="position:absolute;right:200px;top:220px;opacity:.9">${mark(420)}</div>`,
  ),
})

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) })
for (const job of jobs.filter((job) => process.argv.includes('--alle') || job.file.startsWith('Hero-'))) {
  const page = await browser.newPage({ viewport: { width: job.w, height: job.h }, deviceScaleFactor: 1 })
  await page.setContent(job.html, { waitUntil: 'load' })
  await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map((i) => i.decode().catch(() => {}))) })
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(OUT, job.file), omitBackground: Boolean(job.transparent) })
  await page.close()
  console.log('ok', job.file)
}
await browser.close()
